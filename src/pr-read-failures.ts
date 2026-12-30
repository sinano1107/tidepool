import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { FAILURE_QUESTION_AFTER, openQuarantineQuestion, registerQuarantine } from "./quarantine.js";
import { settleQuestionAsObserved } from "./tasks.js";
import { loggedAs, settleFailure } from "./unattended-failure.js";

type FailedCall = { at: Date; message: string };

/** 続く PR の読みの失敗(GLOSSARY.md「Quarantine」/ ADR 0549 決定3・4)の計測と question。計測は PR の根ごとに memory に持つ —— repo でまとめると、読めない
 *  1つの PR が、ほかの PR が読めることで隠れる。どの口も投げない: question の失敗は tick を落とさない(ADR 0229 決定1)。 */
export interface PrReadFailures {
  /** 根 `root` の PR への GitHub の呼び出しが、GitHub の側で落ちた。最初の失敗から10分以上なら、宣言の repo の question を立てる。 */
  failed(root: string, prNumber: number, repo: string, cause: unknown): void;
  /** 根の PR を、GitHub の側の失敗なしに読めた。同じ repo に失敗中の PR が残っていなければ、question を観測で閉じる。`repo` は、分かるなら宣言の repo。 */
  read(root: string, repo: string | undefined): void;
  /** 根の処理を試さなかった(着地の門か、自分の question を持つ停止): 時間と回数だけを戻す。読めるまで、失敗中の PR には数えたまま。 */
  reset(root: string): void;
  /** 失敗中の PR のうち `watched` に無いものは、もう読まれない。repo の最後の1つが外れたら、question を観測で閉じる。 */
  dropUnwatched(watched: () => ReadonlySet<string>): void;
}

export function createPrReadFailures(db: Db, clock: Clock): PrReadFailures {
  /** 失敗中の PR。`streak` は続いている失敗で、処理を試さずに待った後は無い。 */
  const failing = new Map<string, { repo: string; streak?: { first: FailedCall; count: number } }>();
  const quietly = (write: () => void) => {
    try {
      write();
    } catch (error) {
      settleFailure("loggedHand", error, loggedAs("[landing] could not raise or settle the question about failing GitHub calls"));
    }
  };
  const closeIfNoneFails = (repo: string) => {
    if ([...failing.values()].some((pr) => pr.repo === repo)) return;
    quietly(() => {
      const open = openQuarantineQuestion(db, "prReadFailure", repo);
      if (open) settleQuestionAsObserved(db, open.id, { kind: "quarantine_released", quarantine: "prReadFailure", value: repo }, clock.now());
    });
  };
  const forget = (root: string) => {
    const known = failing.get(root);
    if (!known) return;
    failing.delete(root);
    closeIfNoneFails(known.repo);
  };
  return {
    failed(root, prNumber, repo, cause) {
      const latest = { at: clock.now(), message: cause instanceof Error ? cause.message : String(cause) };
      // 宣言の repo が変われば、前の repo の question の失敗ではなくなる
      if (failing.has(root) && failing.get(root)!.repo !== repo) forget(root);
      const { first, count } = failing.get(root)?.streak ?? { first: latest, count: 0 };
      failing.set(root, { repo, streak: { first, count: count + 1 } });
      if (latest.at.getTime() - first.at.getTime() < FAILURE_QUESTION_AFTER) return;
      quietly(() =>
        registerQuarantine(
          db,
          "prReadFailure",
          repo,
          `The board's GitHub calls for PR #${prNumber} of ${repo} have failed ${count + 1} times since ${first.at.toISOString()} with no success in between.\n\n` +
            `First failure: ${first.message}\n\nLatest failure: ${latest.message}`,
          latest.at,
        ));
    },
    read(root, repo) {
      forget(root);
      // 起動し直した盤面には、計測が無くても question がある
      if (repo !== undefined) closeIfNoneFails(repo);
    },
    reset(root) {
      delete failing.get(root)?.streak;
    },
    dropUnwatched(watched) {
      if (failing.size === 0) return;
      quietly(() => {
        const roots = watched();
        for (const root of [...failing.keys()]) if (!roots.has(root)) forget(root);
      });
    },
  };
}
