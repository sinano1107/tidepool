import type { Db } from "./db.js";
import { gitWithoutHistoryOverrides, resolvedCommit } from "./git.js";
import { recordMatcher } from "./github-auth.js";
import { exactProtectedBranchRef } from "./pickup-predicates.js";
import { isSettled } from "./task-status.js";
import { interviewRootIdOf, type Task } from "./tasks.js";
import type { WorkspaceConfig } from "./workspace.js";

/** ADR 0435 決定1: a workspace's declaration as a record is compared with it. */
export type Declaration = Pick<WorkspaceConfig, "name" | "path" | "repo" | "branch">;
/** The board's current declaration of each workspace name —— undefined for a name the registry does not have. Every write and
 *  every gate reads its records against these. */
export type Declarations = (name: string) => Declaration | undefined;

/** 宣言を1つも持たない今の宣言 —— 記録の印を読まない読み手(初観測のセル)と、宣言を組めない読み手が渡す。workspace の記録はどれも一致しない。 */
export const NO_DECLARATIONS: Declarations = () => undefined;

/** 名前で書いた記録(ADR 0435 決定1・2)—— 記録の種類(memory のエントリ・task の行)を問わない形: 置かれた workspace の名前(盤面全体は null)、
 *  書いた時点の宣言の repo(recordedForm)、repo の無い宣言なら書いた時点の保護ブランチの commit。repo も commit も無ければ記録が無い。 */
export type Recorded = { scope: string | null; declared_repo: string | null; declared_commit: string | null };

/** task の行の記録を読む唯一の口(ADR 0399 決定1 / ADR 0435 決定2): `declared_repo` は JSON —— SQL NULL は記録が無い、JSON null は
 *  purely-local で `declared_commit` が記録、文字列は repo。`scope` は比べる workspace の名前。`purelyLocal` は、記録が無い行と purely-local を分ける。 */
export function taskRecordOf(db: Db, taskId: string, scope: string | null): Recorded & { purelyLocal: boolean } {
  const row = db.prepare("SELECT declared_repo, declared_commit FROM tasks WHERE id = ?").get(taskId) as { declared_repo: string | null; declared_commit: string | null };
  const repo = row.declared_repo === null ? undefined : (JSON.parse(row.declared_repo) as string | null);
  return { scope, declared_repo: repo ?? null, declared_commit: row.declared_commit, purelyLocal: repo === null };
}

/** 記録を今の宣言で見る2つの述語(ADR 0435 決定1 —— memory エントリの読み手には GLOSSARY.md「視界」)。盤面全体の行は比べず、比べる口は
 *  名前ごとに、その名前が初めて問われたときに1度だけ組む —— 1回の読みで1つの述語を組んで回せば、保護ブランチの履歴は名前ごとに1度だけ読む。
 *  - inSight(読み手が使う行): workspace の行は、記録がその名前の今の宣言と一致するときだけ —— 記録の無い行・宣言の無い名前の行・git が
 *    答えられない行(保護ブランチが引けない、履歴が読めない)は入らない。
 *  - counted(書き込みの門・移動元・置き換えの対象が数える行): inSight の行、git が答えられない行(門は閉じる側)、今の宣言の無い名前の行 ——
 *    比べる宣言が無いので名前の線のまま(ADR 0173 決定2 の孤立の出口)。登録のある名前で記録が食い違うと分かった行だけが外れる。 */
export function declaredSight(declarations: Declarations) {
  const matchers = new Map<string, ReturnType<typeof recordMatcher> | null>();
  const answer = ({ scope, declared_repo, declared_commit }: Recorded, undeclared: boolean) => {
    if (scope === null) return true;
    if (!matchers.has(scope)) {
      const declaration = declarations(scope);
      matchers.set(scope, declaration ? recordMatcher(declaration, exactProtectedBranchRef(declaration)) : null);
    }
    const matcher = matchers.get(scope);
    return matcher ? matcher({ repo: declared_repo, commit: declared_commit }) : undeclared;
  };
  return { inSight: (row: Recorded) => answer(row, false) === true, counted: (row: Recorded) => answer(row, true) !== false };
}

export type DeclaredSight = ReturnType<typeof declaredSight>;

/** ADR 0435 決定1: whether carrying the task's work may move the checkout `scope` now names. A record that disagrees stops it; one that cannot
 *  be compared does not (`counted`). While the work is `unsettled`, the delete door has not let the name go, so a purely-local record agrees with
 *  any declaration, as at the pickup entrance (ADR 0399 決定3): a rewritten protected branch must not drop work the task still needs. */
export function mayCarry(db: Db, { counted }: DeclaredSight, taskId: string, scope: string, unsettled: boolean): boolean {
  const record = taskRecordOf(db, taskId, scope);
  return (unsettled && record.purelyLocal) || counted(record);
}

/** `mayCarry` for a task's release, onto the place it is released on. An interview room is not a declared name, so it is not compared
 *  (ADR 0399 決定3). */
export function releaseMayCarry(db: Db, declarations: Declarations): (task: Task, place: string) => boolean {
  const sight = declaredSight(declarations);
  return (task, place) => interviewRootIdOf(db, task) !== undefined || mayCarry(db, sight, task.id, place, !isSettled(task.status));
}

/** ADR 0435 決定2: the protected-branch commit a record written under a repo-less `declaration` stands on —— for a writer whose task branch
 *  was cut in this workspace from `fork` (its fork 元), where its lineage left the protected branch: the fork 元 may be an ancestor task's
 *  tip (ADR 0053), so the merge-base with the protected branch rather than the fork 元 itself. Otherwise (no fork, or a fork 元 the checkout
 *  does not hold —— an Interview root's branch is cut in its room, ADR 0273 決定8) the protected branch's tip. Git only, no board write.
 *  undefined when the protected branch does not resolve (each writer decides what that means); null when the fork 元 has no history left on
 *  the protected branch, which matches nothing. A pickup calls it outside a transaction; a memory write calls it in its own, sometimes after
 *  its first write, so the two reads keep their own catches; `FAILED_READS.standingCommit` says what they count. */
export function standingCommit(declaration: Declaration, fork: string | undefined): string | null | undefined {
  let tip: string | undefined;
  try {
    tip = resolvedCommit(declaration, exactProtectedBranchRef(declaration), gitWithoutHistoryOverrides);
  } catch {
    return undefined;
  }
  if (tip === undefined || fork === undefined) return tip;
  try {
    return resolvedCommit(declaration, fork, gitWithoutHistoryOverrides) === undefined ? tip : gitWithoutHistoryOverrides(declaration.path, "merge-base", fork, tip);
  } catch {
    return null;
  }
}
