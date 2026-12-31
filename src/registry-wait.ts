/** ADR 0553: registry の正本に届かない間、盤面全体の pickup だけを待たせ、届けば自分で再開する。計測と question は `lasting-failures.ts` が持ち、ここは
 *  本物の読み直しをいつ撃ってよいかだけを memory に持つ。 */
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { comparedRepo, type GitHubAuth, networkDestination, originValue, probeRemote } from "./github-auth.js";
import { causeMessage, FAILURE_QUESTION_AFTER, type RemoteFailures, type RemoteRecheck } from "./lasting-failures.js";
import type { RegistryAvailabilityCheck } from "./registry.js";
import { registryUnreadableOpen, registryUnreadablePickupBlocked } from "./registry-unreadable.js";
import { repositoryLabel } from "./repo-access.js";
import { loggedAs, settleFailure } from "./unattended-failure.js";
import type { RegistryRemoteWait } from "./wire-contract.js";

/** registry の正本。合成 root が組む。 */
export interface RegistryRemote {
  /** question の鍵になる repo。資格情報は除き、GitHub なら issue と PR の読みの question と同じ綴り。 */
  repo(): string;
  /** 書き込まない到達確認。答えが無ければ投げる。 */
  probe(): Promise<void>;
  /** 読み直しが remote に通るたびに呼ぶ相手を足す —— pickup・回答・人間の registry の編集のどれでも。 */
  onRefreshed(listener: () => void): void;
}

export function createRegistryRemote(dir: string, auth: GitHubAuth | undefined): RegistryRemote & { refreshed: () => void } {
  const listeners: (() => void)[] = [];
  return {
    repo: () => repositoryLabel(comparedRepo(networkDestination(originValue(dir) ?? dir, dir))),
    probe: () => probeRemote(auth, dir, "origin"),
    onRefreshed: (listener) => void listeners.push(listener),
    refreshed: () => {
      for (const listener of listeners) listener();
    },
  };
}

export interface RegistryWait {
  /** pickup の門: registry を読み直し、pickup を止めるなら true。届かないだけなら止まりを立てずに計測へ数える。 */
  stopsPickup(): Promise<boolean>;
  /** 停止の一覧に出す待ち。 */
  waiting(): RegistryRemoteWait | undefined;
  /** `waiting()` のうち、本物の読み直しをまだ撃ってはならないもの —— 到達確認が通れば外れる。 */
  holding(): RegistryRemoteWait | undefined;
  /** `repo` の question の確かめ直しのうち、registry。 */
  recheck: RemoteRecheck;
  /** `repo` の question への回答の検査が通った: 次の契機で本物を撃つ。 */
  answered(repo: string): void;
  /** 1分ごとの確かめ直し。待っていなければ何も撃たない。 */
  tick(): Promise<void>;
}

const TARGET = "registry";

export function createRegistryWait({ db, clock, availability, remote, remoteFailures, startable, poll, pollNow, stopped }: {
  db: Db;
  clock: Clock;
  availability: RegistryAvailabilityCheck;
  /** Absent → remote の無い registry。答えを得られない失敗は起きない。 */
  remote?: RegistryRemote;
  remoteFailures: RemoteFailures;
  /** 始められる task があるか —— 無ければ、registry を待つものが無い(ADR 0553 決定10)。 */
  startable: () => boolean;
  /** pickup を1回判じ、終わりを待つ。 */
  poll: () => Promise<void>;
  pollNow: () => void;
  stopped: () => boolean;
}): RegistryWait {
  /** 届いていない間だけある。`cleared` は最後の到達確認が通っていること、`heldUntil` までは通っても本物を撃たない。 */
  let wait: { cleared?: true; heldUntil?: number } | undefined;
  /** pickup の門が読んでいる間か —— その poll がそのまま進むので、回復しても契機を足さない。 */
  let picking = false;
  /** 終わった本物の読み直しの数。待ちが無いまま通った読み直しは `wait` を変えないので、到達確認の間に終わったかはこれで見る。 */
  let reads = 0;

  const over = () => {
    const waited = wait !== undefined;
    wait = undefined;
    remoteFailures.over("registry", TARGET);
    if (waited && !picking) pollNow();
  };
  const count = (from: RegistryRemote, cause: unknown) => remoteFailures.failed("registry", TARGET, from.repo(), "The board's reads of the registry from its remote have failed", cause);
  remote?.onRefreshed(() => {
    reads++;
    // 回復の会計が落ちても、通った読み直しと人間の編集は倒さない
    try {
      over();
    } catch (error) {
      settleFailure("loggedHand", error, loggedAs("[registry] could not record that the registry remote answered"));
    }
  });

  /** 到達確認を1回撃つ。返すのは、答えを得られなかった失敗。ほかの失敗は、本物の読み直しに言わせる。 */
  const unanswered = async (from: RegistryRemote): Promise<Error | undefined> => {
    const before = wait;
    const readsBefore = reads;
    try {
      await from.probe();
      return undefined;
    } catch (error) {
      return settleFailure<"registryRemoteRecheck", Error | undefined>("registryRemoteRecheck", error, {
        remoteWaits: () => {
          // 確かめる間に本物が撃たれていれば、その結果が新しい
          if (!stopped() && wait === before && reads === readsBefore) {
            wait = { heldUntil: before?.heldUntil };
            count(from, error);
          }
          return error as Error;
        },
        readAgain: () => undefined,
      });
    }
  };
  const waiting = () => (wait ? remoteFailures.waitOf("registry", TARGET) : undefined);
  const holding = () => (wait?.cleared ? undefined : waiting());

  return {
    async stopsPickup() {
      // 門が `holding` を読んだ後、使用量を読む間に到達確認が落ちていることがある
      if (registryUnreadableOpen(db) || holding()) return true;
      const known = wait;
      picking = true;
      try {
        const read = await availability();
        reads++;
        if (remote && read.unanswered) {
          console.error(`[registry] no task starts until the registry remote answers: ${read.reason}`);
          // ADR 0553 決定4: 到達確認の直後の本番も落ちた —— remote は答えるのに通らないので、次の本番は10分後
          wait = { heldUntil: known?.cleared ? clock.now().getTime() + FAILURE_QUESTION_AFTER : known?.heldUntil };
          count(remote, read.reason);
          return true;
        }
        return await registryUnreadablePickupBlocked(db, async () => read, () => clock.now());
      } finally {
        picking = false;
      }
    },
    waiting,
    holding,
    async recheck(repo, fell) {
      if (!remote || remote.repo() !== repo) return;
      if (!startable()) return over();
      const failure = await unanswered(remote);
      // 黙って返れば、呼び手は通ったと読む
      if (stopped()) throw new Error("the board is stopping");
      if (failure) fell(new Error(`the board still gets no answer from the registry remote: ${causeMessage(failure)}`));
    },
    answered(repo) {
      if (!wait || remote?.repo() !== repo) return;
      wait = { cleared: true };
      remoteFailures.reset("registry", TARGET);
    },
    async tick() {
      if (!wait || !remote) return;
      if (!startable()) return over();
      const known = wait;
      if (await unanswered(remote)) return;
      if (stopped() || wait !== known) return;
      // 次の本番を待つのは盤面が選んだ間隔で、失敗はまだ続いている —— 知らせるのは遅らせない
      if (clock.now().getTime() < (known.heldUntil ?? 0)) return remoteFailures.stillFailing("registry", TARGET);
      // 前に通ったときの poll が撃てなかった: 撃てるようにするもの(slot の解放、Pause の解除など)が自分で契機になる。毎分 poll すれば使用量まで読み直す(ADR 0553 退けた形)
      if (known.cleared) return;
      known.cleared = true;
      await poll();
      // ADR 0553 決定4: 盤面の都合で本物を撃てなかった時間は、続いた時間に数えない
      if (wait === known) remoteFailures.reset("registry", TARGET);
    },
  };
}
