import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { type CommitChecks, cancelledChecks, ciRepairVerdict, codeFailures, commitCiVerdict, type GitHubClient, type PrCheck } from "./github.js";
import { idsOf, type Landing, protectedBranchRevisions, protectedBranchWaits, rerunFreshRuns, UNREPORTED_CI_GRACE_MS } from "./landing.js";
import { protectedBranch } from "./pickup-predicates.js";
import { openProtectedBranchCiQuestion, openProtectedBranchCiQuestions, type ProtectedBranchCiStop, parseProtectedBranchCiValue, registerQuarantine, rewriteQuarantineQuestion } from "./quarantine.js";
import { getTask, issueRepoOf, settleQuestionAsObserved, workspacesWithLiveTasks } from "./tasks.js";
import { settleFailure } from "./unattended-failure.js";
import { landingEntrance, resolveUnlessDrifted, type WorkspaceConfig, type WorkspaceResolver, withRememberedRepoCheck } from "./workspace.js";

/** 保護ブランチの CI の見張り(ADR 0535)。 */
interface ProtectedBranchCiWatch {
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
  landing: Pick<Landing, "protectedBranchRerunSpent">;
}

/** 保護ブランチを待っている PR 1つ。`holds` なら base の CI は今も待つ理由のまま、`stuck` ならさらに、盤面にできることが尽きている。 */
type Wait = ReturnType<typeof protectedBranchWaits>[number] & { checks: PrCheck[]; holds: boolean; stuck: boolean };

/** その待ちが、赤でない待ちの question の名指す commit と理由のものか。 */
const namedBy = ({ commit, reason }: Pick<ProtectedBranchCiStop, "commit" | "reason">) => ({ base, result }: Wait) => base === commit && result === reason;

/** check の名前を、その run への URL と並べる。 */
const checkLines = (workspace: WorkspaceConfig, checks: PrCheck[]) =>
  checks.map(({ name, runId }) => `- ${name}${runId === undefined ? "" : `: https://github.com/${issueRepoOf(workspace)}/actions/runs/${runId}`}`).join("\n");

const prNumbers = (waits: Wait[]) => waits.map(({ prNumber }) => `PR #${prNumber}`).join(", ");

export function createProtectedBranchCiWatch({ db, clock, github, resolveWorkspace, landing }: WatchDeps): ProtectedBranchCiWatch {
  const now = () => clock.now();

  const close = ({ id, value }: { id: string; value: string }) =>
    settleQuestionAsObserved(db, id, { kind: "quarantine_released", quarantine: "protectedBranchCi", value }, now());

  /** その workspace の question を立てる。赤の question が開いていれば何もしない。赤でない待ちの question が開いていれば、同じ commit と理由なら本文を今の
   *  ものに書き直し、違えば閉じて立て直す —— 待ちの理由はもう成り立たない。読みを待つ間に消えたか宣言の変わった workspace には立てない。 */
  const ask = (workspace: WorkspaceConfig, { commit, reason, body }: Pick<ProtectedBranchCiStop, "commit" | "reason"> & { body: string }) => {
    const declared = declarationOf(workspace);
    const current = resolveUnlessDrifted(resolveWorkspace, workspace.name);
    if (!current || !declared || !sameDeclaration(declared, declarationOf(current))) return;
    db.transaction(() => {
      const open = openProtectedBranchCiQuestion(db, workspace.name);
      if (open?.stop.reason === "failure") return;
      if (open?.stop.commit === commit && open.stop.reason === reason) return rewriteQuarantineQuestion(db, "protectedBranchCi", open, body);
      if (open) close(open);
      registerQuarantine(db, "protectedBranchCi", JSON.stringify({ ...declared, commit, reason } satisfies ProtectedBranchCiStop), body, now());
    })();
  };

  /** ADR 0535 決定3: 赤い commit の失敗した run のうち、まだ誰も再実行していないもの(attempt 1)を再実行させる。もう盤面の再実行では緑にならないなら
   *  true —— 再実行した run がまた赤いか、GitHub が断ったか、再実行できない赤(Actions の外の status、承認待ち)がある。 */
  const redIsFinal = async (place: WorkspaceConfig, { checks }: CommitChecks): Promise<boolean> => {
    const { spent } = await rerunFreshRuns(github, place, idsOf(codeFailures(checks), "runId"), `workspace ${place.name}'s ${protectedBranch(place)}`);
    return spent.length > 0 || redChecks(checks).some((check) => check.runId === undefined || ciRepairVerdict([check]) === "action_required");
  };

  /** 保護ブランチの直近の commit を新しい順に。 */
  const readCommits = async (place: WorkspaceConfig): Promise<CommitChecks[]> =>
    (await github.readCommitChecks({ workspace: place }, protectedBranchRevisions(place))).filter((commit) => commit !== null);

  /** ADR 0535 決定4: cancel された `runIds` のどれにも、盤面の再実行が残っていないか。着地が知らない run は、attempt が2以上なら誰かがもう再実行した ——
   *  赤の見張りの再実行も、起動し直した後もここで分かる。 */
  const rerunsSpent = async (place: WorkspaceConfig, runIds: string[]): Promise<boolean> =>
    (await Promise.all(runIds.map(async (runId) => landing.protectedBranchRerunSpent(runId) ?? (await github.readRunAttempt({ workspace: place }, runId)) > 1))).every(Boolean);

  /** ADR 0535 決定4: この workspace で、赤でない保護ブランチを待っている PR。記録だけで数えず、GitHub で開いていて head が動いていないことを読む。base か
   *  その後の commit が緑なら、着地の tick が待ちを終えるので数えない。`unconfirmedRed` は赤がまだ確定していない commit —— 再実行の結果を待つので、実行中と同じに読む。 */
  const readWaits = async (place: WorkspaceConfig, commits: CommitChecks[], unconfirmedRed?: string): Promise<Wait[]> => {
    const recorded = protectedBranchWaits(db).filter(({ root }) => resolveUnlessDrifted(resolveWorkspace, getTask(db, root)!.workspace)?.name === place.name);
    const older = [...new Set(recorded.map(({ base }) => base))].filter((base) => commits.every(({ sha }) => sha !== base));
    const known = older.length === 0 ? commits : [...commits, ...(await github.readCommitChecks({ workspace: place }, older)).filter((commit) => commit !== null)];
    const waits: Wait[] = [];
    for (const wait of recorded) {
      const checks = known.find(({ sha }) => sha === wait.base)?.checks ?? [];
      const at = commits.findIndex(({ sha }) => sha === wait.base);
      const later = (at < 0 ? commits : commits.slice(0, at)).map((commit) => (commit.sha === unconfirmedRed ? "running" : commitCiVerdict(commit.checks)));
      const verdict = commitCiVerdict(checks);
      if (verdict === "success" || later.includes("success")) continue;
      const pr = await github.getPullRequestState({ workspace: landingEntrance(db, place, wait.root, now, resolveWorkspace), number: wait.prNumber });
      if (pr.state !== "OPEN" || pr.head !== wait.head) continue;
      const handsSpent = wait.result === "cancelled"
        ? await rerunsSpent(place, idsOf(cancelledChecks(checks), "runId"))
        : now().getTime() - wait.since.getTime() >= UNREPORTED_CI_GRACE_MS;
      const holds = verdict === wait.result;
      waits.push({ ...wait, checks, holds, stuck: holds && !later.includes("running") && handsSpent });
    }
    return waits;
  };

  const watch = async (workspace: WorkspaceConfig) => {
    const place = withRememberedRepoCheck(db, workspace, now, resolveWorkspace);
    const commits = await readCommits(place);
    const red = openProtectedBranchCiQuestion(db, workspace.name);
    if (red?.stop.reason === "failure" && greenSince(commits, red.stop.commit)) close(red);
    const decided = decidedOf(commits);
    const failed = decided?.verdict === "failure" ? decided : undefined;
    const confirmed = failed !== undefined && (await redIsFinal(place, failed));
    if (confirmed) {
      ask(workspace, {
        commit: failed.sha, reason: "failure",
        body: `its CI failed, and the board has no rerun left that could turn it green: the failed jobs failed again after a rerun, or GitHub does not ` +
          `rerun them. Failing checks:\n${checkLines(workspace, redChecks(failed.checks))}`,
      });
    }
    if (openProtectedBranchCiQuestion(db, workspace.name)?.stop.reason === "failure") return;
    const waits = await readWaits(place, commits, confirmed ? undefined : failed?.sha);
    // question が名指す待ちを先に選ぶ —— 待ちが2つあっても、回ごとに立て直さない
    const open = openProtectedBranchCiQuestion(db, workspace.name);
    const named = open ? waits.filter(namedBy(open.stop)) : [];
    if (open && named.length === 0) close(open);
    const wait = named.find(({ stuck }) => stuck) ?? waits.find(({ stuck }) => stuck) ?? named.find(({ holds }) => holds);
    if (!wait) return;
    const { base, result, checks } = wait;
    const waiting = `Waiting for it: ${prNumbers(waits.filter(namedBy({ commit: base, reason: result })))}.`;
    ask(workspace, {
      commit: base, reason: result,
      body: result === "cancelled"
        ? `its CI was cancelled, and the board has no rerun left for it. ${waiting} Cancelled checks:\n${checkLines(workspace, cancelledChecks(checks))}`
        : `GitHub reports no CI check for it, and no later commit is running CI. ${waiting}`,
    });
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
              nextTick: () => {},
              logged: () => console.error(`[protected branch] could not read the CI of workspace ${name ?? "(default)"}'s protected branch; the next tick reads it again:`, error),
            });
          }
        }
      } finally {
        inFlight = false;
      }
    },
    async recheck(value) {
      const stop = parseProtectedBranchCiValue(value);
      const { branch, commit } = stop;
      const workspace = resolveUnlessDrifted(resolveWorkspace, stop.workspace);
      if (!workspace || !sameDeclaration(stop, declarationOf(workspace))) return;
      const place = withRememberedRepoCheck(db, workspace, now, resolveWorkspace);
      const commits = await readCommits(place);
      if (stop.reason !== "failure") {
        const stuck = (await readWaits(place, commits)).filter((wait) => wait.stuck && namedBy(stop)(wait));
        if (stuck.length === 0) return;
        throw new Error(`the CI of commit ${stuck[0]!.base} on ${branch} still holds back ${prNumbers(stuck)}, and the board has nothing left to do for it`);
      }
      // CI をやめた repo には、緑になるものが無い
      if (commits.every(({ checks }) => checks.length === 0) || greenSince(commits, commit)) return;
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
