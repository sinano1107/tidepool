import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { ciRepairVerdict, codeFailures, commitCiVerdict, type CommitChecks, type GitHubClient, type PrCheck } from "./github.js";
import { idsOf, protectedBranchRevisions, rerunRuns } from "./landing.js";
import { protectedBranch } from "./pickup-predicates.js";
import { openProtectedBranchCiQuestion, openProtectedBranchCiQuestions, type ProtectedBranchCiStop, parseProtectedBranchCiValue, registerQuarantine } from "./quarantine.js";
import { issueRepoOf, settleQuestionAsObserved, workspacesWithLiveTasks } from "./tasks.js";
import { settleFailure } from "./unattended-failure.js";
import { resolveUnlessDrifted, type WorkspaceConfig, type WorkspaceResolver, withRememberedRepoCheck } from "./workspace.js";

/** 保護ブランチの CI の見張り(ADR 0535)。 */
export interface ProtectedBranchCiWatch {
  /** 対象の workspace の保護ブランチを1回読む。前の回が走っていれば何もしない。 */
  tick(): Promise<void>;
  /** 値 `value` の question への回答の検査: CI を読み直し、立てた理由がまだ成り立てば投げる。再実行は撃たない。 */
  recheck(value: string): Promise<void>;
}

interface WatchDeps {
  db: Db;
  clock: Clock;
  github: GitHubClient;
  resolveWorkspace: WorkspaceResolver;
}

/** 赤い check 1つを、再実行した run への URL と並べる。 */
const checkLine = (repo: string, { name, runId }: PrCheck) => `- ${name}${runId === undefined ? "" : `: https://github.com/${repo}/actions/runs/${runId}`}`;

export function createProtectedBranchCiWatch({ db, clock, github, resolveWorkspace }: WatchDeps): ProtectedBranchCiWatch {
  const now = () => clock.now();

  /** その workspace の question を立てる。読みを待つ間に消えたか宣言の変わった workspace には立てない。 */
  const ask = (workspace: WorkspaceConfig, { commit, reason, body }: Pick<ProtectedBranchCiStop, "commit" | "reason"> & { body: string }) => {
    const declared = declarationOf(workspace);
    const current = resolveUnlessDrifted(resolveWorkspace, workspace.name);
    if (!current || !declared || !sameDeclaration(declared, declarationOf(current))) return;
    registerQuarantine(db, "protectedBranchCi", JSON.stringify({ ...declared, commit, reason } satisfies ProtectedBranchCiStop), body, now());
  };

  /** ADR 0535 決定3: 赤い commit の失敗した run のうち、まだ誰も再実行していないもの(attempt 1)を再実行させる。もう盤面の再実行では緑にならないなら
   *  true —— 再実行した run がまた赤いか、GitHub が断ったか、再実行できない赤(Actions の外の status、承認待ち)がある。 */
  const redIsFinal = async (place: WorkspaceConfig, { checks }: CommitChecks): Promise<boolean> => {
    const failed = codeFailures(checks);
    const runs = idsOf(failed, "runId");
    const attempts = await Promise.all(runs.map((runId) => github.readRunAttempt({ workspace: place }, runId)));
    const unrerun = runs.filter((_, i) => attempts[i] === 1);
    const refused = await rerunRuns(github, place, unrerun, `workspace ${place.name}'s ${protectedBranch(place)}`);
    return unrerun.length < runs.length || refused.length > 0 || redChecks(checks).some((check) => check.runId === undefined || ciRepairVerdict([check]) === "action_required");
  };

  const close = ({ id, value }: { id: string; value: string }) =>
    settleQuestionAsObserved(db, id, { kind: "quarantine_released", quarantine: "protectedBranchCi", value }, now());

  /** 保護ブランチの直近の commit を新しい順に。check も status も1件も無ければ、CI の無い repo と読んで undefined。 */
  const readCommits = async (place: WorkspaceConfig): Promise<CommitChecks[] | undefined> => {
    const commits = (await github.readCommitChecks({ workspace: place }, protectedBranchRevisions(place))).filter((commit) => commit !== null);
    return commits.every(({ checks }) => checks.length === 0) ? undefined : commits;
  };

  const watch = async (workspace: WorkspaceConfig) => {
    const place = withRememberedRepoCheck(db, workspace, now, resolveWorkspace);
    const commits = await readCommits(place);
    if (!commits) return;
    const open = openProtectedBranchCiQuestion(db, workspace.name);
    if (open?.stop.reason === "failure" && greenSince(commits, open.stop.commit)) close(open);
    const decided = decidedOf(commits);
    if (decided?.verdict === "failure" && (await redIsFinal(place, decided))) {
      ask(workspace, {
        commit: decided.sha, reason: "failure",
        body: `its CI failed, and the board has no rerun left that could turn it green: the failed jobs failed again after a rerun, or GitHub does not ` +
          `rerun them. Failing checks:\n${redChecks(decided.checks).map((check) => checkLine(issueRepoOf(workspace)!, check)).join("\n")}`,
      });
    }
  };

  let inFlight = false;
  return {
    async tick() {
      if (inFlight) return;
      inFlight = true;
      try {
        const watched = new Set<string>();
        // question が開いている workspace は、task が無くなっても閉じるために読み続ける(ADR 0535 決定2)
        for (const name of new Set([...openProtectedBranchCiQuestions(db).map(({ stop }) => stop.workspace), ...workspacesWithLiveTasks(db)])) {
          try {
            const workspace = resolveUnlessDrifted(resolveWorkspace, name);
            const open = name === null ? undefined : openProtectedBranchCiQuestion(db, name);
            if (open && !sameDeclaration(open.stop, workspace && declarationOf(workspace))) close(open);
            if (!workspace || !declarationOf(workspace) || watched.has(workspace.name)) continue;
            watched.add(workspace.name);
            await watch(workspace);
          } catch (error) {
            settleFailure("protectedBranchWatch", error, {
              logged: () => console.error(`[protected branch] could not read the CI of workspace ${name ?? "(default)"}'s protected branch; the next tick reads it again:`, error),
            });
          }
        }
      } finally {
        inFlight = false;
      }
    },
    async recheck(value) {
      const { branch, commit, ...stop } = parseProtectedBranchCiValue(value);
      const workspace = resolveUnlessDrifted(resolveWorkspace, stop.workspace);
      if (!workspace || !sameDeclaration({ ...stop, branch }, declarationOf(workspace))) return;
      const commits = await readCommits(withRememberedRepoCheck(db, workspace, now, resolveWorkspace));
      if (!commits || greenSince(commits, commit)) return;
      const decided = decidedOf(commits);
      throw new Error(decided?.verdict === "failure" ? `CI on ${branch} is still red on commit ${decided.sha}` : `there is no green CI on ${branch} yet for commit ${commit} or a later one`);
    },
  };
}

type Declaration = Pick<ProtectedBranchCiStop, "workspace" | "repo" | "branch">;

/** question が立てた時に写す宣言。GitHub と連携しない workspace には無い。 */
function declarationOf(workspace: WorkspaceConfig): Declaration | undefined {
  const repo = issueRepoOf(workspace);
  return repo === undefined ? undefined : { workspace: workspace.name, repo, branch: protectedBranch(workspace) };
}

const sameDeclaration = (a: Declaration, b: Declaration | undefined): boolean => a.workspace === b?.workspace && a.repo === b.repo && a.branch === b.branch;

/** ADR 0535 決定2: 結果の出ている最新の commit。cancel・未報告・実行中は飛ばす。 */
function decidedOf(commits: CommitChecks[]): (CommitChecks & { verdict: "success" | "failure" }) | undefined {
  for (const commit of commits) {
    const verdict = commitCiVerdict(commit.checks);
    if (verdict === "success" || verdict === "failure") return { ...commit, verdict };
  }
  return undefined;
}

/** 結果の出ている最新の commit が緑で、`sha` かそれより後のものか。`sha` が直近に無ければ、直近のどれも後のものと読む。それより前の緑は、`sha` の
 *  赤について何も言わない。 */
function greenSince(commits: CommitChecks[], sha: string): boolean {
  const decided = decidedOf(commits);
  if (decided?.verdict !== "success") return false;
  const at = commits.findIndex((commit) => commit.sha === sha);
  return at < 0 || commits.findIndex((commit) => commit.sha === decided.sha) <= at;
}

/** cancel だけでない赤 —— `commitCiVerdict` が `failure` と読むもの。 */
const redChecks = (checks: PrCheck[]): PrCheck[] => checks.filter((check) => ["code_failure", "action_required"].includes(ciRepairVerdict([check]) ?? ""));
