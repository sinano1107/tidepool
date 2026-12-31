/** pickup の workspace の fetch が remote から答えを得られない間の待ち(ADR 0553 決定2〜4)。その場所を開く task を候補から外し、remote を確かめ直し、通れば pickup に
 *  撃たせる。計測と question は `RemoteFailures` が持つ。memory だけで、再起動で消える(同 決定10)。 */
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import type { RemoteStop } from "./events.js";
import { type GitHubAuth, probeRemote, recordedForm } from "./github-auth.js";
import { causeMessage, FAILURE_QUESTION_AFTER, type RemoteFailures, type RemoteRecheck } from "./lasting-failures.js";
import { repositoryLabel } from "./repo-access.js";
import { openedPlaceNames, pickupCandidateIds, type TaskStop } from "./tasks.js";
import { loggedAs, settleFailure } from "./unattended-failure.js";
import type { WaitedRemote } from "./wire-contract.js";
import { onProtectedCopyFetched, resolveUnlessDrifted, type WorkspaceConfig, type WorkspaceResolver } from "./workspace.js";

export interface WorkspaceFetchWaits {
  /** pickup の本物の fetch が落ちた: 1回数えて、`place` を開く task を外す。 */
  failed(place: WorkspaceConfig, cause: unknown): RemoteStop;
  /** pickup が外す停止を、待つ行に載せる理由つきで。 */
  stops(): TaskStop<WaitedRemote>[];
  /** 待っている場所の remote を1回ずつ確かめ、通った場所があれば pickup を1回撃つ。走っていれば、重ねずにその終わりを待つ。 */
  recheckAll(): Promise<void>;
  /** remote の側の失敗の question(ADR 0553 決定9)の確かめ直しのうち、workspace の fetch。書き込まない到達確認だけで、待ちは解かない。 */
  recheck: RemoteRecheck;
  /** 人間が question に答えた: `repo` を待つ場所は、次の本番を待たずに撃ってよく、続いた時間を数え直す。 */
  humanAnswered(repo: string): void;
}

/** 落ちている fetch の宛先を、question の値の形で。remote を持たなければ undefined。 */
const remoteOf = (place: WorkspaceConfig): string | undefined => {
  const repo = recordedForm(place);
  return repo === null ? undefined : repositoryLabel(repo);
};

export function createWorkspaceFetchWaits({ db, clock, githubAuth, remoteFailures, resolve, defaultWorkspaceName, polling, poll, pollNow, stopped }: {
  db: Db;
  clock: Clock;
  githubAuth?: GitHubAuth;
  remoteFailures: RemoteFailures;
  resolve: () => WorkspaceResolver | undefined;
  defaultWorkspaceName?: string;
  /** poll が走っているか。 */
  polling: () => boolean;
  /** pickup を1回撃ち、終わりを待つ。 */
  poll: () => Promise<unknown>;
  pollNow: () => void;
  stopped: () => boolean;
}): WorkspaceFetchWaits {
  /** `cleared` は、最後の到達確認が通って本番を撃ってよいこと —— 無い間は、どの契機でも pickup はその場所を開かない。`heldUntil` までは、到達確認が
   *  通っても撃たない。 */
  type Wait = { repo: string; cleared?: true; heldUntil?: number };
  const waits = new Map<string, Wait>();

  const count = (name: string, wait: Wait, cause: unknown) => {
    waits.set(name, wait);
    remoteFailures.failed("workspaceFetch", name, wait.repo, `The board's tries to fetch workspace ${name} from ${wait.repo} have failed`, cause);
  };
  const over = (name: string) => {
    waits.delete(name);
    remoteFailures.over("workspaceFetch", name);
  };
  onProtectedCopyFetched(db, (name) => {
    if (!waits.has(name)) return;
    try {
      over(name);
    } catch (error) {
      settleFailure("loggedHand", error, loggedAs(`[remote] could not end the wait for the remote of workspace ${name}`));
    }
    pollNow();
  });
  const openedByWaitingTasks = () => new Set([...pickupCandidateIds(db)].flatMap((id) => openedPlaceNames(db, id, defaultWorkspaceName)));
  const placeOn = (name: string, repo: string): WorkspaceConfig | undefined => {
    const resolver = resolve();
    const place = resolver && resolveUnlessDrifted(resolver, name);
    // registry の無い盤面は、どの名前にも同じ workspace を返す
    return place?.name === name && remoteOf(place) === repo ? place : undefined;
  };
  /** 到達確認1回。落ちれば、その原因。 */
  const unanswered = async (place: WorkspaceConfig): Promise<unknown> => {
    try {
      await probeRemote(githubAuth, place, "origin");
      return undefined;
    } catch (error) {
      return settleFailure<"workspaceFetchRecheck", unknown>("workspaceFetchRecheck", error, { countFailure: ({ cause }) => cause, pickUpAgain: () => undefined });
    }
  };
  /** 待ち1つを確かめ直す。pickup を撃つ理由ができれば true。 */
  const recheckWait = async (name: string, wait: Wait, opened: ReadonlySet<string> | undefined): Promise<boolean> => {
    // ADR 0553 決定10: 待つ task が無くなった
    if (opened && !opened.has(name)) {
      over(name);
      return false;
    }
    const place = placeOn(name, wait.repo);
    // ADR 0553 決定10: workspace が消えたか、宣言の repo が変わった
    if (!place) {
      over(name);
      return true;
    }
    const cause = await unanswered(place);
    // 確かめる間に本番が落ちたか通れば、その結果が新しい
    if (stopped() || waits.get(name) !== wait) return false;
    if (cause !== undefined) {
      count(name, { repo: wait.repo, heldUntil: wait.heldUntil }, cause);
      return false;
    }
    if (wait.cleared) return false;
    if (clock.now().getTime() < (wait.heldUntil ?? 0)) {
      remoteFailures.stillFailing("workspaceFetch", name);
      return false;
    }
    wait.cleared = true;
    return true;
  };

  const recheckWaits = async () => {
    if (waits.size === 0) return;
    // 走っている pickup の task は候補の外にいるので、その間は待つ task の有無を判じない
    const opened = polling() ? undefined : openedByWaitingTasks();
    const ready = await Promise.all([...waits].map(async ([name, wait]) => {
      try {
        return await recheckWait(name, wait, opened);
      } catch (error) {
        settleFailure("loggedHand", error, loggedAs(`[remote] could not check the remote of workspace ${name} again`));
        return false;
      }
    }));
    if (stopped() || !ready.includes(true)) return;
    const cleared = [...waits].filter(([, wait]) => wait.cleared);
    await poll();
    // ADR 0553 決定4: 撃てるのに撃たなかった場所は、盤面の都合で待っている —— 続いた時間に数えない
    for (const [name, wait] of cleared) if (waits.get(name) === wait) remoteFailures.reset("workspaceFetch", name);
  };
  let rechecking: Promise<void> | undefined;

  return {
    failed(place, cause) {
      const known = waits.get(place.name);
      const repo = remoteOf(place) ?? place.path;
      // ADR 0553 決定4: 到達確認の直後の本番も落ちた —— remote は答えるのに通らない
      count(place.name, { repo, heldUntil: known?.cleared ? clock.now().getTime() + FAILURE_QUESTION_AFTER : known?.heldUntil }, cause);
      return { waits_for: "remote", workspace: place.name, repo, reason: causeMessage(cause) };
    },
    stops: () =>
      [...waits].flatMap(([name, { cleared }]) => {
        const by = cleared ? undefined : remoteFailures.workspaceFetchWait(name);
        return by ? [{ scope: "place" as const, name, by }] : [];
      }),
    recheckAll: () =>
      (rechecking ??= recheckWaits().finally(() => {
        rechecking = undefined;
      })),
    async recheck(repo, fell) {
      const known = [...waits].filter(([, wait]) => wait.repo === repo).map(([name]) => name);
      const opened = openedByWaitingTasks();
      // ADR 0553 決定10: 起動し直した盤面は、どの workspace の fetch が落ちていたかを知らない
      for (const name of known.length > 0 ? known : opened) {
        const wait = waits.get(name);
        const place = opened.has(name) || polling() ? placeOn(name, repo) : undefined;
        if (!place) {
          if (wait) over(name);
          continue;
        }
        const cause = await unanswered(place);
        // 黙って返れば、呼び手は通ったと読む
        if (stopped()) throw new Error("the board is stopping");
        if (cause === undefined) continue;
        if (waits.get(name) === wait) count(name, { repo, heldUntil: wait?.heldUntil }, cause);
        fell(new Error(`the board still cannot reach the remote of workspace ${name}: ${causeMessage(cause)}`));
      }
    },
    humanAnswered(repo) {
      for (const [name, wait] of waits) {
        if (wait.repo !== repo) continue;
        waits.set(name, { repo, cleared: true });
        remoteFailures.reset("workspaceFetch", name);
      }
    },
  };
}
