import type { Db } from "./db.js";
import { latestEventOfTask } from "./events.js";
import { gitWithoutHistoryOverrides, resolvedCommit } from "./git.js";
import { recordMatcher } from "./github-auth.js";
import { exactProtectedBranchRef } from "./pickup-predicates.js";
import type { WorkspaceConfig } from "./workspace.js";

/** ADR 0435 決定1: a workspace's declaration as a record is compared with it. */
export type Declaration = Pick<WorkspaceConfig, "name" | "path" | "repo" | "branch">;
/** The board's current declaration of each workspace name —— undefined for a name the registry does not have. Every write and
 *  every gate reads its records against these. */
export type Declarations = (name: string) => Declaration | undefined;

/** 名前で書いた記録(ADR 0435 決定1・2)—— 記録の種類(memory のエントリ・task の行)を問わない形: 置かれた workspace の名前(盤面全体は null)、
 *  書いた時点の宣言の repo(recordedForm)、repo の無い宣言なら書いた時点の保護ブランチの commit。repo も commit も無ければ記録が無い。 */
export type Recorded = { scope: string | null; declared_repo: string | null; declared_commit: string | null };

/** task の行の記録(ADR 0399 決定1 / ADR 0435 決定2): `declared_repo` は JSON —— SQL NULL は記録が無い、JSON null は purely-local で
 *  `declared_commit` が記録、文字列は repo。`scope` は比べる workspace の名前。 */
export const taskRecord = (scope: string | null, row: { declared_repo: string | null; declared_commit: string | null }): Recorded => ({
  scope,
  declared_repo: row.declared_repo === null ? null : (JSON.parse(row.declared_repo) as string | null),
  declared_commit: row.declared_commit,
});

/** 記録を今の宣言で見る2つの述語(ADR 0435 決定1、GLOSSARY.md「視界」)。盤面全体の行は比べず、比べる口は名前ごとに1度だけ組む。
 *  - inSight(読み手の視界): workspace の行は、記録がその名前の今の宣言と一致するときだけ —— 記録の無い行・宣言の無い名前の行・git が
 *    答えられない行(保護ブランチが引けない、履歴が読めない)は入らない。
 *  - counted(書き込みの門・移動元・置き換えの対象が数える行): 視界の行、git が答えられない行(門は閉じる側)、今の宣言の無い名前の行 ——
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

/** ADR 0435 決定2: the protected-branch commit a record written under a repo-less `declaration` stands on —— for a writer whose task branch
 *  was cut in this workspace, where its lineage left the protected branch: the fork 元 may be an ancestor task's tip (ADR 0053), so the
 *  merge-base with the protected branch rather than the fork 元 itself. Otherwise the protected branch's tip —— also when the checkout does
 *  not hold the fork 元 (an Interview root's branch is cut in its room under the workspace's name, ADR 0273 決定8). undefined when the
 *  protected branch does not resolve (each writer decides what that means); null when the fork 元 has no history left on the protected
 *  branch, which matches nothing. */
export function standingCommit(db: Db, declaration: Declaration, writer: string | undefined): string | null | undefined {
  let tip: string | undefined;
  try {
    tip = resolvedCommit(declaration, exactProtectedBranchRef(declaration), gitWithoutHistoryOverrides);
  } catch {
    return undefined;
  }
  if (tip === undefined) return undefined;
  const fork = writer === undefined ? undefined : latestEventOfTask(db, writer, "task_branch_created")?.payload;
  if (fork?.workspace !== declaration.name) return tip;
  try {
    return resolvedCommit(declaration, fork.sha, gitWithoutHistoryOverrides) === undefined ? tip : gitWithoutHistoryOverrides(declaration.path, "merge-base", fork.sha, tip);
  } catch {
    return null;
  }
}
