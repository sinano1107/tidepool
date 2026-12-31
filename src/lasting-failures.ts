/** 続く失敗の計測と10分の線(ADR 0553 決定8)と、remote の側の失敗を repo ごとに1枚の question にまとめて閉じる手(同 決定9)。計測は memory だけ。
 *  続く poll の失敗・issue の読み・workspace の fetch・PR の読み・PR の処理・着地・registry の読み直しが、同じ計測と線を使う。 */
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import type { GitHubClient } from "./github.js";
import { addRemoteFailureRepair, openQuarantineQuestion, openQuarantineValues, registerQuarantine, rewriteQuarantineQuestion } from "./quarantine.js";
import { parseGitHubRepo, repairRepoAccess } from "./repo-access.js";
import { settleQuestionAsObserved } from "./tasks.js";
import { loggedAs, settleFailure, tryRead } from "./unattended-failure.js";
import type { WaitedRemote } from "./wire-contract.js";

/** 失敗が成功を挟まずこれだけ続いたら question を立てる(ADR 0294 決定2)。 */
export const FAILURE_QUESTION_AFTER = 10 * 60 * 1000;

/** 投げられたものの本文。`String()` で文字にできない値(null prototype の object など)でも投げない —— 失敗の後始末は投げない(ADR 0294 決定1)。 */
export const causeMessage = (cause: unknown): string => {
  if (cause instanceof Error) return cause.message;
  const text = tryRead("thrownText", () => String(cause));
  return text.ok ? text.value : Object.prototype.toString.call(cause);
};

type Failed = { at: Date; message: string };
/** 成功を挟まずに続いている失敗。 */
export type FailureStreak = { first: Failed; latest: Failed; count: number };

export function extendStreak(streak: FailureStreak | undefined, cause: unknown, at: Date): FailureStreak {
  const latest = { at, message: causeMessage(cause) };
  return { first: streak?.first ?? latest, latest, count: (streak?.count ?? 0) + 1 };
}
/** `at` は判じる時刻 —— 渡さなければ、最後に落ちた時。 */
export const isPastQuestionLine = ({ first, latest }: FailureStreak, at = latest.at): boolean => at.getTime() - first.at.getTime() >= FAILURE_QUESTION_AFTER;
/** `failed` が、何回・いつから落ちているかと、最初と最新の原因。 */
export const describeStreak = (failed: string, { first, latest, count }: FailureStreak): string =>
  `${failed} ${count} times since ${first.at.toISOString()} with no success in between.\n\nFirst failure: ${first.message}\n\nLatest failure: ${latest.message}`;

/** remote を使う用途。対象は、issue の読みなら repo、pickup の workspace の fetch なら workspace の名前、PR の読みなら PR の根。registry の対象は1つだけ。 */
type RemoteUse = "issueRead" | "workspaceFetch" | "prRead" | "registry";

/** `repo` の用途を全部確かめ直す。落ちたものを1つずつ `fell` へ渡す —— `fell` が投げれば、残りは確かめない。最後まで確かめられなければ(盤面の停止など)投げる。 */
export type RemoteRecheck = (repo: string, fell: (failure: Error) => void) => Promise<void>;

/** 続く remote の側の失敗(GLOSSARY.md「環境事象」)の計測と question。 */
export interface RemoteFailures {
  /** 用途が remote の側で落ちた。10分続けば、`repo` の question に載せる。`failed` は、本文で「何回」の前に置く句。 */
  failed(use: RemoteUse, target: string, repo: string, failed: string, cause: unknown): void;
  /** 盤面が選んだ間隔で次の本番を待つ用途は、まだ落ちている(ADR 0553 決定4)。失敗に数えず、今10分続いていれば question に載せる。 */
  stillFailing(use: RemoteUse, target: string): void;
  /** 本物の通信が通ったか、対象が無くなった: 計測から外す。`repo` に落ちている用途が残っていなければ、question を回答なしで閉じる。 */
  over(use: RemoteUse, target: string): void;
  /** 用途を試さなかった: 時間と回数だけを戻す。通るまで、落ちている用途には数えたまま。 */
  reset(use: RemoteUse, target: string): void;
  /** 用途がいつから落ちているかと、最新の原因。続いた時間が無ければ undefined。 */
  waitOf(use: RemoteUse, target: string): { since: string; cause: string } | undefined;
  /** 落ちている用途のうち `watched` に無い対象は、もう使われない。落ちている用途が無ければ `watched` を呼ばない。 */
  dropUnwatched(use: RemoteUse, watched: () => ReadonlySet<string>): void;
  /** 落ちている issue の読みを、待つ行に載せる形で。 */
  issueReadWaits(): WaitedRemote[];
  /** 落ちている workspace の fetch を、待つ行に載せる形で。落ちていないか、数え直しの途中なら無い。 */
  workspaceFetchWait(workspace: string): WaitedRemote | undefined;
  /** `repo` の question への回答の検査: 1つでも落ちれば、その原因で投げる。 */
  recheck(repo: string): Promise<void>;
  /** 起動の前から開いている question の repo を確かめ直し、落ちた用途が無ければ閉じる(ADR 0553 決定10)。確かめられなかった repo は次の呼び出しに残す。投げない。 */
  resume(): Promise<void>;
}

/** 計測1つに、`rechecks` は用途の持ち主の確かめ直しを全部並べる(呼ぶのは確かめ直す時)。 */
export function createRemoteFailures({ db, clock, github, rechecks }: { db: Db; clock: Clock; github?: GitHubClient | null; rechecks: () => RemoteRecheck[] }): RemoteFailures {
  /** 落ちている用途。`streak` の無いものは、試さずに待った後でまだ通っていない。`listed` は、開いている question の本文に載っていること。 */
  type Failing = { use: RemoteUse; target: string; repo: string; failed: string; streak?: FailureStreak; listed: boolean };
  const failing = new Map<string, Failing>();
  /** question が開いていて、確かめ直しが済んでいない repo: 起動の前から開いているか、回答の検査が途中で切れた。計測が空でも、通っているとは言えない。 */
  const unchecked = new Set(openQuarantineValues(db, "remoteFailure") as string[]);
  /** 回答の検査が走っている repo —— 答えている途中の question を盤面が閉じない。 */
  const answering = new Set<string>();

  const keyOf = (use: RemoteUse, target: string) => `${use} ${target}`;
  const failingOf = (repo: string) => [...failing.values()].filter((known) => known.repo === repo);
  const closeIfNoneFails = (repo: string) => {
    if (unchecked.has(repo) || answering.has(repo) || failingOf(repo).length > 0) return;
    const open = openQuarantineQuestion(db, "remoteFailure", repo);
    if (open) settleQuestionAsObserved(db, open.id, { kind: "quarantine_released", quarantine: "remoteFailure", value: repo }, clock.now());
  };
  /** 仲介が token を出せなければ、立てた question に修復案内を足す(ADR 0093 決定7・8)。question は仲介の答えを待たずに立っている。 */
  const addRepair = async (questionId: string, repo: string) => {
    const ref = parseGitHubRepo(repo);
    if (!github || !ref) return;
    try {
      const { guidance } = await repairRepoAccess(github, ref);
      if (guidance !== null && db.open) addRemoteFailureRepair(db, questionId, guidance);
    } catch (error) {
      settleFailure("loggedHand", error, loggedAs(`[remote] could not add the repair guidance for ${repo}`));
    }
  };
  /** 10分続いている用途で本文を書き、question が無ければ立てる。呼ぶのは載る用途が変わったときだけ —— 落ちるたびに書き直すと、表示の翻訳が毎分やり直しになる。 */
  const write = (repo: string) => {
    const measured = failingOf(repo).flatMap((known) => (known.streak ? [{ known, streak: known.streak }] : []));
    const lasting = measured.filter(({ streak }) => isPastQuestionLine(streak, clock.now()));
    // 載っていた用途が通り、残りがまだ10分に届かないなら、残りを言う
    const said = lasting.length > 0 ? lasting : measured;
    if (said.length === 0) return;
    const reason = said.map(({ known, streak }) => describeStreak(known.failed, streak)).join("\n\n");
    const open = openQuarantineQuestion(db, "remoteFailure", repo);
    if (open) rewriteQuarantineQuestion(db, "remoteFailure", { id: open.id, value: repo }, reason);
    else {
      registerQuarantine(db, "remoteFailure", repo, reason, clock.now());
      void addRepair(openQuarantineQuestion(db, "remoteFailure", repo)!.id, repo);
    }
    for (const known of failingOf(repo)) known.listed = said.some((one) => one.known === known);
  };
  const forget = (key: string) => {
    const known = failing.get(key);
    if (!known) return;
    failing.delete(key);
    closeIfNoneFails(known.repo);
    if (openQuarantineQuestion(db, "remoteFailure", known.repo)) write(known.repo);
  };
  const recheckUses = async (repo: string, fell: (failure: Error) => void) => {
    for (const recheck of rechecks()) await recheck(repo, fell);
  };
  const resumeRepo = async (repo: string) => {
    let fell = false;
    try {
      await recheckUses(repo, () => {
        fell = true;
      });
      // 計測に載らない失敗(gh の版など)だけなら、通ったとは言えない
      if (!db.open || (fell && failingOf(repo).length === 0)) return;
      unchecked.delete(repo);
      closeIfNoneFails(repo);
    } catch (error) {
      settleFailure("loggedHand", error, loggedAs(`[remote] could not check ${repo} again after the restart`));
    }
  };
  let resuming: Promise<void> | undefined;
  const isListed = (known: Failing) => known.listed && openQuarantineQuestion(db, "remoteFailure", known.repo) !== undefined;
  const waited = ({ repo }: Failing, streak: FailureStreak, reason: WaitedRemote["reason"]): WaitedRemote =>
    ({ kind: "remote", reason, repo, since: streak.first.at.toISOString(), cause: streak.latest.message, question_id: openQuarantineQuestion(db, "remoteFailure", repo)?.id ?? null });

  return {
    failed(use, target, repo, failed, cause) {
      const key = keyOf(use, target);
      // 宣言の repo が変われば、前の repo の question の失敗ではなくなる
      if (failing.has(key) && failing.get(key)!.repo !== repo) forget(key);
      const known = failing.get(key);
      const streak = extendStreak(known?.streak, cause, clock.now());
      const listed = known !== undefined && isListed(known);
      failing.set(key, { use, target, repo, failed, streak, listed });
      if (!listed && isPastQuestionLine(streak)) write(repo);
    },
    stillFailing(use, target) {
      const known = failing.get(keyOf(use, target));
      if (known?.streak && !isListed(known) && isPastQuestionLine(known.streak, clock.now())) write(known.repo);
    },
    over: (use, target) => forget(keyOf(use, target)),
    reset(use, target) {
      const known = failing.get(keyOf(use, target));
      if (known) Object.assign(known, { streak: undefined, listed: false });
    },
    waitOf(use, target) {
      const streak = failing.get(keyOf(use, target))?.streak;
      return streak && { since: streak.first.at.toISOString(), cause: streak.latest.message };
    },
    dropUnwatched(use, watched) {
      const known = [...failing].filter(([, one]) => one.use === use);
      if (known.length === 0) return;
      const targets = watched();
      for (const [key, { target }] of known) if (!targets.has(target)) forget(key);
    },
    issueReadWaits: () => [...failing.values()].flatMap((known) => (known.use === "issueRead" && known.streak ? [waited(known, known.streak, "issue_read")] : [])),
    workspaceFetchWait(workspace) {
      const known = failing.get(keyOf("workspaceFetch", workspace));
      return known?.streak && waited(known, known.streak, "workspace_fetch");
    },
    async recheck(repo) {
      answering.add(repo);
      let passed = false;
      let refused = false;
      try {
        await recheckUses(repo, (failure) => {
          refused = true;
          throw failure;
        });
        passed = true;
        unchecked.delete(repo);
      } finally {
        answering.delete(repo);
        if (!passed && !refused) unchecked.add(repo);
        // 通ったなら、question は回答が閉じる
        if (!passed) closeIfNoneFails(repo);
      }
    },
    resume() {
      resuming ??= (async () => {
        for (const repo of [...unchecked]) await resumeRepo(repo);
      })().finally(() => {
        resuming = undefined;
      });
      return resuming;
    },
  };
}
