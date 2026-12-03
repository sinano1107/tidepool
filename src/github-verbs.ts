/** worker の GitHub の verb(ADR 0450): どれが面に出るか、伏せる理由、読みの執行と1呼び出し1行の記録。 */

import type { Db } from "./db.js";
import { DomainError } from "./domain-error.js";
import { type GitHubClient, IssueGoneError, IssueRepoMismatchError, type IssueSearch } from "./github.js";
import { recordedForm } from "./github-auth.js";
import type { GitHubVerb } from "./registry.js";
import { parseGitHubRepo } from "./repo-access.js";
import { packItems, readPosition } from "./response-budget.js";
import { effectiveGitHubVerbs, type GitHubVerbCeiling } from "./role.js";
import { ancestorsFromTop, type Task, taskIssueRef } from "./tasks.js";
import type { WorkspaceConfig } from "./workspace.js";

/** 要求 ∩ 上限が出す verb を伏せる3つの場合(ADR 0450 決定2)。`no_declared_repo` は GitHub の repo の宣言が無い —— GitHub でない
 *  repo の宣言も verb には読む先が無いので同じ。 */
export type GitHubVerbHiding = "no_declared_repo" | "no_github_identity" | "issue_repo_mismatch";

/** spawn の記録に残す、伏せた verb とその理由(ADR 0450 決定2)。 */
export interface GitHubVerbsHidden {
  verbs: GitHubVerb[];
  reason: GitHubVerbHiding;
}

/** 面を決める材料: agent 定義の要求、効く上限(外向きの上限と役の上限の交わり)、task の workspace の宣言(解けなければ undefined)、
 *  盤面に GitHub 身元があるか。 */
export interface GitHubVerbReach {
  requested: readonly string[] | undefined;
  ceiling: GitHubVerbCeiling;
  workspace: WorkspaceConfig | undefined;
  identity: boolean;
}

/** 面に出る GitHub の verb と、要求 ∩ 上限が空でないのに伏せたときはその記録。MCP の登録と床、両 Harness の spawn が同じこれを読む。 */
export function githubVerbSurface(
  db: Db,
  task: Task,
  reach: GitHubVerbReach,
): { verbs: GitHubVerb[]; hidden?: GitHubVerbsHidden } {
  const verbs = effectiveGitHubVerbs(reach.requested, reach.ceiling);
  const reason = verbs.length === 0 ? undefined : whyHidden(db, task, reach);
  return reason === undefined ? { verbs } : { verbs: [], hidden: { verbs, reason } };
}

function whyHidden(db: Db, task: Task, { workspace, identity }: GitHubVerbReach): GitHubVerbHiding | undefined {
  if (workspace === undefined || parseGitHubRepo(workspace.repo) === undefined) return "no_declared_repo";
  if (!identity) return "no_github_identity";
  // ADR 0430 決定2: 番号は repo を跨いで同じ issue を指さない —— issue に連動した木(自身と祖先のうち issue を持つもの)の記録と今の宣言の比較
  const tree = [...ancestorsFromTop(db, task), task];
  const drifted = tree.some((t) => t.github_issue_number !== null && taskIssueRef(db, t.id, t.github_issue_number, workspace) instanceof IssueRepoMismatchError);
  return drifted ? "issue_repo_mismatch" : undefined;
}

/** 1呼び出しの記録の行(ADR 0450 決定3)。盤面の状態を変えない外の読みの記録なので、他の記録の transaction に入れない。 */
function recordCall(db: Db, taskId: string, sessionId: number, verb: GitHubVerb, args: object, outcome: "ok" | "refused" | "failed", detail: string | null, at: Date): void {
  db.prepare("INSERT INTO github_verb_calls (task_id, session_id, verb, arguments, outcome, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    taskId,
    sessionId,
    verb,
    JSON.stringify(args),
    outcome,
    detail,
    at.toISOString(),
  );
}

/** task の GitHub の verb の呼び出しの記録を呼んだ順に(ADR 0450 決定3)。`session_id` はその session の `task_picked_up` の event id。 */
export function gitHubVerbCalls(db: Db, taskId: string) {
  const rows = db
    .prepare("SELECT session_id, verb, arguments, outcome, detail FROM github_verb_calls WHERE task_id = ? ORDER BY id")
    .all(taskId) as Array<{ session_id: number; verb: GitHubVerb; arguments: string; outcome: "ok" | "refused" | "failed"; detail: string | null }>;
  return rows.map((row) => ({ ...row, arguments: JSON.parse(row.arguments) as Record<string, unknown> }));
}

export type GitHubReadInput =
  | { verb: "gh_issue_list"; args: IssueSearch & { next?: string } }
  | { verb: "gh_issue_view"; args: { number?: number; next?: string } };

/** 読みの verb の1呼び出し(ADR 0450 決定1・2・3): 面の材料を `reachOf` で読み直して面に無い verb は床で拒み、宣言の repo を盤面の
 *  client で読み、予算で切って `next` を付ける(ADR 0195)。agent が直せる失敗(無い番号・壊れた next)は `DomainError`、それ以外
 *  (材料の読みの失敗を含む)はそのまま投げる —— 呼び手が回収する(ADR 0424 決定2)。どの結末も1行記録する。 */
export async function readGitHubVerb(
  db: Db,
  task: Task,
  reachOf: () => GitHubVerbReach,
  github: GitHubClient | undefined,
  sessionId: number,
  { verb, args }: GitHubReadInput,
  now: () => Date,
): Promise<Record<string, unknown>> {
  const record = (outcome: "ok" | "refused" | "failed", detail: string | null) => recordCall(db, task.id, sessionId, verb, args, outcome, detail, now());
  try {
    const reach = reachOf();
    const { workspace } = reach;
    if (!githubVerbSurface(db, task, reach).verbs.includes(verb) || !github || !workspace) throw new DomainError(`${verb} is not available in this session`);
    let packed: Record<string, unknown>;
    if (verb === "gh_issue_list") {
      const read = readPosition<IssueSearch>(verb, args);
      const issues = await github.searchIssues({ workspace }, read.args);
      packed = packItems(read, "issues", issues, {}, { keyOf: (issue) => issue.number });
    } else {
      const read = readPosition<{ number?: number }>(verb, args);
      const number = read.args.number;
      if (number === undefined) throw new DomainError("pass number, or next alone");
      let issue: Awaited<ReturnType<GitHubClient["viewIssue"]>>;
      try {
        // 宛先は宣言の repo そのもの —— 記録として渡すので、token を待つ間に宣言が変われば client が撃たずに拒む(ADR 0430 決定2)
        issue = await github.viewIssue({ workspace, number, issueRepo: recordedForm(workspace)! });
      } catch (err) {
        if (err instanceof IssueGoneError && err.reason === "not_found") throw new DomainError(`issue #${number} does not exist in this repository`);
        throw err;
      }
      const { comments, ...envelope } = issue;
      packed = packItems(read, "comments", comments, envelope);
    }
    record("ok", null);
    return packed;
  } catch (err) {
    record(err instanceof DomainError ? "refused" : "failed", err instanceof Error ? err.message : String(err));
    throw err;
  }
}
