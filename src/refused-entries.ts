// ADR 0491 決定1・3・5: 完了の門が拒む entry —— 門と門の無い解放が共有する判定の結果と、その言い方。ブランチ外の作業の項目
// (src/beyond-branch.ts)とは別の項目で、作業はブランチの上にある。判定そのもの(記録を読む手)は src/workspace.ts の `refusedEntries`。

import { TASK_DIFF_START_REF } from "./events.js";
import { displayWorktreePath } from "./git.js";
import { TIDEPOOL_SKILLS_DIR, WORKER_INSTRUCTIONS_PATH } from "./instruction-files.js";
import type { RecordedSettings } from "./sandbox.js";
import { ALLOWED_SKILL_KEYS, type SkillKeyViolation } from "./skill-frontmatter.js";

/** 盤面が settings を隠せない `.claude` の形(ADR 0360 決定4)—— 門の文が名指す object の種類を持つ。 */
export type UnhideableEntry = { axis: "unhideable_claude" } & NonNullable<RecordedSettings["unhideable"]>;

/** 合わせた始点(ADR 0561 決定2)を、worker の checkout の中で解ける名前で言うもの: 合わせた commit `sides`、task の系譜の側の `lineage`、保護ブランチの側の
 *  名前 `landed`(最新の pickup の値なら checkout の ref)。 */
export type StartSides = { sides: string[]; lineage: string; landed: string };

/** 門が拒む entry —— 軸と path。人間しか書けない path(ADR 0362 決定2)と gitlink(ADR 0365 決定2)は task の差分の始点からの差分で当たる。
 *  skill の名前の重なり(ADR 0498 決定6)は、始点に無く tip にある重なりを task 自身の commit が書いたとき、重なった entry の path で当たる。
 *  worker に届けない節の宣言(ADR 0498 決定2)は、始点で合い tip で合わない宣言を task 自身の commit が壊したとき、宣言の path と合わない理由で当たる。
 *  `conflict` は、始点の機械的な merge で conflict した path —— どちらの側の版を選んでも、ADR 0561 決定6 で当たる。
 *  記録が持てない入れ子の repo(ADR 0494 決定1)は worktree で当たるので、ここには載らず `Refusal` だけが持つ。 */
export type RefusedEntry =
  | UnhideableEntry
  | { axis: "human_only" | "gitlink"; path: string; conflict?: true }
  | { axis: "skill_name_overlap"; path: string }
  | { axis: "withheld_sections"; path: string; reason: string };

/** 判定の3つの形: 始点が取れて差分を読んだ(`diff`)、fork 元と履歴を共有しない(`no_shared_history`)、fork 元を解けない(`unresolved_start` ——
 *  解放だけが取る形、`reason` は解けない理由)。始点が無い形の entry は tip の tree だけで当たる `.claude` の形。当たりは entry か始点の無いこと。 */
export type RefusedWork =
  | { kind: "diff"; start: string; merge?: StartSides; entries: RefusedEntry[] }
  | { kind: "no_shared_history"; fork_source: string; entries: UnhideableEntry[] }
  | { kind: "unresolved_start"; reason: string; entries: UnhideableEntry[] };

/** 門が1つずつ拒む当たり —— `.claude` の形、始点の無いこと、差分の軸ごとの path の束。 */
export type Refusal =
  | UnhideableEntry
  | { axis: "no_shared_history"; fork_source: string; start?: string }
  | { axis: "unresolved_start"; reason: string }
  // ADR 0482 決定6: 完了の門だけが掛ける —— 解き手の tip が pickup で記録した値(`missing` はそのうち tip に無いもの)を祖先に持たない
  | { axis: "lacks_recorded_values"; missing: string[] }
  // ADR 0472 決定4・5: 完了の門だけが掛ける —— 門の無い解放は違反をタスクブランチへ運び、次の spawn が閉じる(`.tidepool/skills/` は閉じるのでなく、
  // 写しを許す鍵だけで組み直し、読めない元は写さない —— ADR 0497 決定2)
  | { axis: "skill_keys"; violations: SkillKeyViolation[] }
  | { axis: "human_only" | "gitlink"; start: string; merge?: StartSides; conflict?: true; paths: string[] }
  | { axis: "skill_name_overlap" | "nested_repo"; paths: string[] }
  | { axis: "withheld_sections"; reason: string };

/** 判定の当たりを門の順(`.claude` の形 → 始点 → 人間しか書けない path → gitlink → skill の名前の重なり → 節の宣言)に。始点の無い形は必ず当たる。 */
export function refusals(work: Exclude<RefusedWork, { kind: "diff" }>): [Refusal, ...Refusal[]];
export function refusals(work: RefusedWork): Refusal[];
export function refusals(work: RefusedWork): Refusal[] {
  const all: readonly RefusedEntry[] = work.entries;
  const shapes = all.filter((entry): entry is UnhideableEntry => entry.axis === "unhideable_claude");
  if (work.kind === "no_shared_history") return [...shapes, { axis: "no_shared_history", fork_source: work.fork_source }];
  if (work.kind === "unresolved_start") return [...shapes, { axis: "unresolved_start", reason: work.reason }];
  const { start, merge, entries } = work;
  // 差分の軸(人間しか書けない path・gitlink)は始点を名指す。conflict した path は直し方が違うので、先に別の束で
  const pathsOn = (axis: "human_only" | "gitlink"): Refusal[] => {
    const changed = entries.filter((entry): entry is Extract<RefusedEntry, { conflict?: true }> => entry.axis === axis);
    const bundle = (conflict: boolean) => changed.filter((entry) => (entry.conflict ?? false) === conflict).map(({ path }) => path);
    const at = { axis, start, ...(merge && { merge }) };
    return [{ ...at, conflict: true as const, paths: bundle(true) }, { ...at, paths: bundle(false) }].filter(({ paths }) => paths.length > 0);
  };
  const overlaps = entries.filter((entry) => entry.axis === "skill_name_overlap").map(({ path }) => path);
  const sections = entries.flatMap((entry): Refusal[] => (entry.axis === "withheld_sections" ? [{ axis: entry.axis, reason: entry.reason }] : []));
  return [...shapes, ...pathsOn("human_only"), ...pathsOn("gitlink"), ...(overlaps.length > 0 ? [{ axis: "skill_name_overlap" as const, paths: overlaps }] : []), ...sections];
}

/** 始点の名指し —— 合わせた始点の commit は worker の checkout に無いので、合わせた commit で言う(ADR 0561 決定2)。 */
const startText = ({ start, merge }: { start: string; merge?: StartSides }) =>
  merge ? `the board's mechanical merge of ${merge.sides.join(" and ")}` : start;
const putBackText = ({ lineage, landed }: StartSides) =>
  `\`git checkout ${landed} -- <path>\` puts back what came from the protected branch, \`git checkout ${lineage} -- <path>\` what came from the branch this task was cut from`;

/** ADR 0561 決定6: conflict した path はどの版でも当たるので、merge を残す限り通らない。 */
function conflictWording(axis: "human_only" | "gitlink", { sides, lineage }: StartSides, verb: string): { fact: string; fix: string } {
  return {
    fact: `the task branch tip contains a merge of ${sides.join(" and ")} in which a path conflicts, and ${axis === "human_only" ? "this path is written only by a human" : "this path is a submodule (gitlink), whose commits the record cannot hold"}`,
    fix:
      "no version of the path passes while that merge is in the task branch. Either take the merge out — note the shas of your own commits, " +
      `\`git reset --hard ${lineage}\`, then \`git cherry-pick\` each of them — and call ${verb} again, or escalate if your work needs the merge`,
  };
}

/** ADR 0491 決定5: 当たりを名指す事実(`fact`)と直し方(`fix`)—— 事実は完了の門の拒否と取り置きの読み手(question・次の pickup の注入)が
 *  同じ文で言い、直し方は拒む口(完了の門、入れ子の repo では出題の写しも —— ADR 0494 決定2)だけが言う。`verb` は呼び直す verb。始点を解けない
 *  のは解放だけが取る形で、門には来ない。 */
export function refusalWording(refusal: Refusal, verb = "complete_task", { retry = true } = {}): { fact: string; fix: string } {
  if ("conflict" in refusal && refusal.merge) return conflictWording(refusal.axis, refusal.merge, verb);
  switch (refusal.axis) {
    case "unhideable_claude":
      return {
        fact: `the task branch tip has ${refusal.path} as a ${refusal.type}, so the board cannot hide the Claude settings behind it`,
        fix: `make ${refusal.path} a directory and commit the fix on the task branch, then call ${verb} again`,
      };
    case "no_shared_history":
      // ADR 0411 決定1 / #4575: 今の fork 元は checkout に無いことがある —— 事実は fork 元を名指さず、直し方は門が最新の pickup の記録から
      // 埋める始点(checkout の TASK_DIFF_START_REF)を名指す
      return {
        fact: "the task branch tip shares no history with its fork source",
        fix: `rebase your commits onto ${refusal.start} (the ref ${TASK_DIFF_START_REF} in your checkout) and commit, then call ${verb} again`,
      };
    case "unresolved_start":
      return { fact: `the board cannot tell where the task's changes start: ${refusal.reason}`, fix: "escalate" };
    case "lacks_recorded_values":
      return {
        fact: `the task branch tip does not contain ${refusal.missing.join(" and ")}, which the board recorded for the merge you resolve`,
        fix: `finish the merge so that your tip contains both values, and commit, then call ${verb} again`,
      };
    case "skill_keys":
      return {
        fact: "the task's own commits on the task branch tip write skills or commands whose frontmatter has keys the board does not allow or cannot be read",
        fix: `keep only these frontmatter keys: ${[...ALLOWED_SKILL_KEYS].join(", ")}; use no duplicate key and no YAML alias, anchor or merge key; replace a link that leads outside the checkout with a file inside it, and commit, then call ${verb} again`,
      };
    case "human_only":
      // spec #3273 text A11(ADR 0371 決定11 / ADR 0376 決定12): 人間が入れることだけを言い、その手順は言わない
      return {
        fact: `the task branch tip changes a path from ${startText(refusal)}, where the task's changes start, and this path is written only by a human`,
        fix: `take the change out of the task branch${refusal.merge ? ` (${putBackText(refusal.merge)})` : ""} and commit, then call ${verb} again. That change is put in by a human.`,
      };
    case "gitlink":
      return {
        fact: `the task branch tip adds or advances a submodule (gitlink) from ${startText(refusal)}, where the task's changes start; the record carries only this repository and cannot hold a submodule's commits`,
        fix: `${refusal.merge ? `reset the gitlink (${putBackText(refusal.merge)})` : `reset the gitlink to its value at ${refusal.start}`} or remove the submodule, and commit, then call ${verb} again`,
      };
    case "skill_name_overlap":
      return {
        fact: `the task's own commits on the task branch tip give a skill in ${TIDEPOOL_SKILLS_DIR}/ and a checkout skill the same name, so the name does not say which one a worker gets`,
        fix: `rename or remove one skill of each shared name and commit, then call ${verb} again`,
      };
    case "withheld_sections":
      // ADR 0498 決定2: 理由が file と見出しを名指す —— 直すのは宣言か、名指すものを戻すか
      return {
        fact: `the task's own commits on the task branch tip break the declaration in ${WORKER_INSTRUCTIONS_PATH} of the sections withheld from workers: ${refusal.reason}`,
        fix: `fix the declaration, or put back the file or heading it names, and commit, then call ${verb} again`,
      };
    case "nested_repo":
      // ADR 0494 決定2: 直し方は2つだけ —— checkout の外へ移す手と ignore で隠す手は示さない
      return {
        fact: "these directories in your checkout are git repositories of their own, and the board carries none of their contents",
        fix:
          "to keep one, delete its `.git` and commit its contents as ordinary files; if you do not need it, delete it " +
          "(put throwaway repositories in your task temp, $TMPDIR, which is removed when the session ends and is never recorded)" +
          (retry ? `, then call ${verb} again` : ""),
      };
  }
}

export const violationText = (violation: SkillKeyViolation) =>
  `${displayWorktreePath(violation.path)}: ${"keys" in violation ? violation.keys.map((key) => JSON.stringify(key)).join(", ") : violation.unparseable}`;

/** 拒む口(完了の門と出題の写し)の拒否文: 事実と直し方、その後に path の束か、鍵の違反(path と、許さない鍵か読めない理由)を1行ずつ。 */
export function describeRefusal(refusal: Refusal, verb?: string, options?: { retry?: boolean }): string {
  const { fact, fix } = refusalWording(refusal, verb, options);
  const items = "paths" in refusal ? refusal.paths.map(displayWorktreePath) : refusal.axis === "skill_keys" ? refusal.violations.map(violationText) : [];
  return `${fact}${refusal.axis === "human_only" ? ";" : " —"} ${fix}${items.map((item) => `\n- ${item}`).join("")}`;
}

/** ADR 0491 決定5: 取り置きの理由として名指す行 —— 1つの path に1行、事実の後に path。 */
export function refusedWorkFacts(work: RefusedWork): string[] {
  return refusals(work).flatMap((refusal) => {
    const { fact } = refusalWording(refusal);
    return "paths" in refusal ? refusal.paths.map((path) => `${fact}: ${displayWorktreePath(path)}`) : [fact];
  });
}
