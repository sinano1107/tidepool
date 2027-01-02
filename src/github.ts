import { type ExecFileException, execFile } from "node:child_process";
import { promisify } from "node:util";
import { assertGhVersion, GH_CLI_VERSION } from "./gh-cli-version.js";
import { authedPush, comparedRepo, GIT_NETWORK_TIMEOUT_MS, type GitHubAuth, githubKey, HEAD_REPO_REMOTE, landingHeadRepo, RemoteSideError, recordMatches, retold, workspaceNetworkDestination } from "./github-auth.js";
import { GITHUB_APP_SLUG } from "./github-login.js";
import { parseGitHubRepo, repositoryLabel } from "./repo-access.js";
import { QUIETLY, settleFailure, tryReadAsync } from "./unattended-failure.js";
import type { WorkspaceConfig } from "./workspace.js";

const execFileAsync = promisify(execFile);
const MAX_CONCURRENT_ROLE_LOOKUPS = 4;

/** どの checkout のどのタスクブランチを出元 repo へ push するか。 */
export interface PushBranchInput extends RepoRef {
  branch: string;
}

/** `number` narrows the search to that PR. `exceptClosed` leaves out those PRs while they are closed (ADR 0555 決定3): reopened or merged, they are found. */
export interface FindPrInput extends PushBranchInput {
  number?: number;
  exceptClosed?: readonly number[];
}

/** ADR 0376 Status 追記(#3605): the convergence push carries the head ADR 0376 決定2 judged as its lease —— `""` when the read
 *  found no branch. */
export interface PreparePushInput extends PushBranchInput {
  expected: string;
}

/** Everything a PR needs to exist, independent of how it's actually opened
 *  (issue #19): which task branch, onto which base, with what title/body. */
export interface CreatePrInput extends PushBranchInput {
  base: string;
  title: string;
  body: string;
}

export interface PrResult {
  url: string;
  number: number;
}

/** One dependency target. Closed targets only supply pickup with a delivery time. An unreadable target has no name, so each one is an entry of its own (ADR 0528 決定6). */
export type WaitingOn = { kind: "issue"; repo: string; number: number; closedAt?: string } | { kind: "unreadable" };

/** Which workspace checkout to run `gh` from, and which PR (issue #11) — the
 *  merge dial's CI-check and merge calls both key off just these two. */
export interface PrRef extends RepoRef {
  number: number;
}

/** The PR to merge, and the root task's issue (null when it has none) for the merge commit text. */
export interface PrepareMergeInput extends PrRef {
  issueNumber: number | null;
}

/** Which workspace checkout to run `gh` from, and which issue (issue #49) —
 *  same shape as PrRef, one per resource. */
export interface IssueRef extends RepoRef {
  number: number;
}

/** ADR 0430 決定2: a by-number issue read carries the repo it may read from —— the task's record, or for the registration door
 *  the repo it is about to record. The read is refused unless the destination is that repo (`IssueRepoMismatchError`). */
export interface IssueReadRef extends IssueRef {
  issueRepo: string;
}

/** Which workspace checkout to run `gh` from — listIssues' only input (issue
 *  #67): unlike PrRef/IssueRef there is no specific number, the listing
 *  covers the whole repository. */
export interface RepoRef {
  workspace: WorkspaceConfig;
}

/** One open issue as the issue-number picker sees it (issue #67): just
 *  enough to render a "#N — title" row and confirm a number. */
export interface OpenIssue {
  number: number;
  title: string;
}

/** listIssues' own `--limit` (issue #67 grilling: no paging). The API layer
 *  reuses this same value to tell the picker whether the list was cut off
 *  (`issues.length === OPEN_ISSUES_LIMIT`), so the "older issues exist" hint
 *  and the actual `gh` call never drift apart. */
export const OPEN_ISSUES_LIMIT = 100;

/** Who wrote a text of an issue, as GitHub reports it (ADR 0451 決定2・5). A Bot's login carries `[bot]`, the form the
 *  repository permission lookup takes. `lastEditedAt` with a null `editor` is an edit whose editor's account is gone. */
export interface IssueAuthorship {
  author: string | null;
  editor: string | null;
  lastEditedAt: string | null;
}

/** One comment of an issue's thread; `id` is GitHub's databaseId, the id `#issuecomment-<id>` names. */
export interface IssueComment extends IssueAuthorship {
  id: number;
  url: string;
  body: string;
}

/** An issue-backed task's live content (issue #49, GLOSSARY.md): "issue" means
 *  the title, body, and the full comment thread, each with who wrote it —— its own fields are the body's authorship. The trust
 *  classifier (issue-trust.ts) decides which of them reach agents (ADR 0451). */
export interface Issue extends IssueAuthorship {
  title: string;
  body: string;
  /** The title's latest rename: its actor (null when that account is gone) and time; absent when it was never renamed. */
  titleRenamed?: { by: string | null; at: string };
  comments: IssueComment[];
  /** Each distinct writer's repository role name at this read (ADR 0451 決定7), null for a login GitHub knows no user of. */
  roles: Record<string, string | null>;
}

/** ADR 0451 決定5: an edited text is the editor's version, including a deleted editor. */
export function issueTextWriter(text: IssueAuthorship): string | null {
  return text.lastEditedAt === null ? text.author : text.editor;
}

export function issueTitleWriter(issue: Pick<Issue, "author" | "titleRenamed">): string | null {
  return issue.titleRenamed ? issue.titleRenamed.by : issue.author;
}

/** Why a closed issue was closed, in the board's spelling of gh's `stateReason` (#4828). */
export type CloseReason = "completed" | "not_planned" | "duplicate";

/** One issue a `gh issue list --search` row carries (ADR 0450 決定1 の一覧). */
export interface IssueListItem {
  number: number;
  title: string;
  state: "open" | "closed";
  /** Why a closed issue was closed; null when open or when GitHub recorded no reason (#4828). */
  stateReason: CloseReason | null;
  url: string;
}

/** The search of the list verb, in `gh issue list`'s own flag names (ADR 0450 決定1). */
export interface IssueSearch {
  search?: string;
  state?: "open" | "closed" | "all";
  limit?: number;
}

/** A new issue in `gh issue create`'s own flag names (ADR 0450 決定1). */
export interface IssueDraft {
  title: string;
  body: string;
  label: string[];
}

/** What GitHub gives back for a written issue or comment: its number or comment id, and its URL. */
export interface CreatedIssue {
  number: number;
  url: string;
}
export interface PostedComment {
  id: number;
  url: string;
}

/** An issue's title and body as an edit left them, and the edit's time. */
export interface EditedIssue {
  title: string;
  body: string;
  editedAt: string;
}

/** One change of a label in the issue's timeline; `label` is the name at that time, which a rename does not rewrite. */
export interface IssueLabelEvent {
  id: number;
  action: "labeled" | "unlabeled";
  label: string;
  actor: string | null;
}

/** A label the board makes on a repo: `color` is six hex digits, `description` at most 100 characters. */
export interface NewLabel {
  name: string;
  color: string;
  description: string;
}

/** The labels now on an issue, and every label change oldest first. */
export interface IssueLabels {
  names: string[];
  events: IssueLabelEvent[];
}

/** ADR 0450 決定1 / ADR 0451 決定9: the view verb needs the same texts and roles as pickup, plus its URL and stable node IDs. */
export interface IssueView extends Issue, IssueListItem {
  comments: Array<IssueComment & { nodeId: string }>;
  /** The URL of the issue a duplicate points at —— possibly in another repo; null when not a duplicate, unlinked or unreadable (#4828). */
  duplicateOf: string | null;
}

/** gh's issue `state` (`OPEN` / `CLOSED`) in the board's spelling. */
function issueState(state: string): "open" | "closed" {
  return state === "CLOSED" ? "closed" : "open";
}

const CLOSE_REASONS = { COMPLETED: "completed", NOT_PLANNED: "not_planned", DUPLICATE: "duplicate" } as const;

/** gh's `stateReason` for a closed issue; an open one (`REOPENED` too) and a reason GitHub never recorded are null. */
function issueStateReason(state: string, reason: string | null | undefined): CloseReason | null {
  return state === "CLOSED" ? CLOSE_REASONS[reason as keyof typeof CLOSE_REASONS] ?? null : null;
}

/** The state a PR's checks aggregate to: any failing or cancelled check is a
 *  "failure", any still running is "pending", all passed is "success". A PR
 *  with no check reported at all is "unreported" — neither green nor pending,
 *  since "this repo has no CI" and "the checks have not reported yet" look the
 *  same from here; callers wait a grace from when the board first knew that head before
 *  treating it as unobservable (ADR 0227). A check state that could not be
 *  **read** is "pending", never "success" and never "failure" (issue #427): an
 *  unobservable CI is not a green light (ADR 0052's fail-closed), and inventing
 *  a failure would write a false observation into the human's failure question
 *  (ADR 0079). */
export type CiStatus = "pending" | "success" | "failure" | "unreported";

/** GitHub's own PR state (ADR 0229 決定2). */
export type PrState = "OPEN" | "CLOSED" | "MERGED";

/** The PR's base branch and the commit GitHub returns for it (`baseRefOid`): the one stored at the PR's last push, not the branch's current tip ——
 *  measured in #5243. */
export interface PrBase {
  branch: string;
  sha: string;
}

export interface PrHeadRef {
  branch: string;
  repo: string;
}

/** GitHub's `mergeable` of a PR (ADR 0482 決定9): CONFLICTING is a conflict with its base; UNKNOWN is still being computed. */
export type PrMergeable = "CONFLICTING" | "MERGEABLE" | "UNKNOWN";

/** One check on the PR's head: a CheckRun's name and `conclusion`, or a StatusContext's context and `state`. `verdict` is null while
 *  a CheckRun has not completed (ADR 0516 決定2). `runId` is the Actions run a CheckRun's `detailsUrl` names, whose failed jobs' logs the
 *  board reads (決定7); `jobId` is its job, whose checkout names the merge ref's base (決定3). */
export interface PrCheck {
  name: string;
  verdict: string | null;
  runId?: string;
  jobId?: string;
}

/** A commit and its checks and statuses (ADR 0516 決定3). */
export interface CommitChecks {
  sha: string;
  checks: PrCheck[];
}

/** The PR's state, who merged it, head, base, `mergeable` and checks, read together (ADR 0265 決定5 / ADR 0376 決定1 / ADR 0395 決定4 /
 *  ADR 0482 決定9 / ADR 0516 決定1). `mergedBy` is `gh`'s `mergedBy.login`, null unless merged. */
export interface PrStateRead {
  state: PrState;
  mergedBy: string | null;
  head: string;
  headRef?: PrHeadRef;
  base?: PrBase;
  mergeable?: PrMergeable;
  checks?: PrCheck[];
}

/** The PR found on a task branch, whatever its state (ADR 0241 決定4). */
export interface FoundPr extends Pick<PrStateRead, "state" | "head" | "base" | "headRef"> {
  number: number;
}

/** One read of a PR, CI, state, merger and head together (ADR 0229 決定2 / ADR 0231
 *  決定1 / ADR 0265 決定5): `head` is the commit the CI was read on, the one a merge pins to. A
 *  read that failed is CI "pending" and state "unreadable" with no head —
 *  never a state the caller would act on — and `reason` is what it threw, by which the auto-merge tick picks where the failure goes
 *  (ADR 0549 決定3). The gh version gate's refusal is thrown instead (ADR 0402 決定3). */
export type PrStatus =
  | (PrStateRead & { ci: CiStatus })
  | { ci: "pending"; state: "unreadable"; reason: unknown };

type GhPrState = {
  state: PrState;
  headRefOid: string;
  headRefName?: string;
  headRepository?: { nameWithOwner?: string } | null;
  mergedBy: { login: string } | null;
  baseRefName?: string | null;
  baseRefOid?: string | null;
  mergeable?: PrMergeable;
  statusCheckRollup?: RollupEntry[];
};

/** The `gh pr view --json` fields `prStateRead` parses. */
const PR_STATE_FIELDS = "state,mergedBy,headRefOid,baseRefName,baseRefOid,headRefName,headRepository,mergeable,statusCheckRollup";

function prStateRead(parsed: GhPrState): PrStateRead {
  const { state, mergedBy, headRefOid, headRefName, headRepository, baseRefName, baseRefOid, mergeable, statusCheckRollup } = parsed;
  return {
    state,
    mergedBy: mergedBy?.login ?? null,
    head: headRefOid,
    ...(mergeable && { mergeable }),
    ...(statusCheckRollup && { checks: statusCheckRollup.map(prCheck) }),
    ...(headRefName && headRepository?.nameWithOwner && { headRef: { branch: headRefName, repo: headRepository.nameWithOwner } }),
    ...(baseRefName && baseRefOid && { base: { branch: baseRefName, sha: baseRefOid } }),
  };
}

function prCheck({ name, context, conclusion, state, detailsUrl }: RollupEntry): PrCheck {
  const [, runId, jobId] = (detailsUrl && /\/actions\/runs\/(\d+)\/(?:job\/(\d+))?/.exec(detailsUrl)) || [];
  return { name: name ?? context ?? "", verdict: conclusion || state || null, ...(runId && { runId }), ...(jobId && { jobId }) };
}

/** A `gh` child that failed: it exited non-zero, could not be started, or ran out of time. The landing alone tells it from what failed before the
 *  start (ADR 0545 決定4), and it has no family on purpose (ADR 0522 決定8): the reads that count failures of no family count it. The calls whose
 *  failure the landing's ticks count as GitHub's side (ADR 0549 決定3) throw `GitHubCallError` instead. */
export class GhProcessError extends Error {
  stderr?: Buffer | string;
  stdout?: Buffer | string;
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "GhProcessError";
  }
}

/** ADR 0549 決定3: a call the landing's ticks make failed on GitHub's side: `gh` failed, or its answer could not be decoded. It keeps the message of what it
 *  holds, which the human doors that share these calls show. */
export class GitHubCallError extends RemoteSideError {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "GitHubCallError";
  }
}

/** `error` of such a call. What failed before `gh` ran keeps its own type. */
export const gitHubSide = (error: unknown): unknown => (error instanceof GhProcessError ? new GitHubCallError(error) : error);

/** Awaits such a call and decodes its answer. */
async function decodedAnswer<T>(call: Promise<string>, decode: (text: string) => T): Promise<T> {
  let text: string;
  try {
    text = await call;
  } catch (err) {
    throw gitHubSide(err);
  }
  try {
    return decode(text);
  } catch (err) {
    throw new GitHubCallError(err);
  }
}

/** GitHub answered that it will not rerun this run, or that it no longer has it —— unlike a call that did not get through (ADR 0535 決定3). */
export class RunRerunRefusedError extends Error {
  constructor(runId: string, answer: string, cause?: unknown) {
    super(`GitHub refused to rerun run ${runId}: ${answer}`, { cause });
    this.name = "RunRerunRefusedError";
  }
}

/** gh prints `run <id> cannot be rerun; <GitHub's message>` for a 403 and `HTTP <status>: …` for the rest (cli/cli v2.105.0, `rerun.go`). A rate
 *  limit is a 403 too, and so is a run someone else has just rerun: both pass with time. */
function isRerunRefusal(stderr: string): boolean {
  return /cannot be rerun|HTTP (?:404|409|410|422)\b/.test(stderr) && !/rate limit|already running/i.test(stderr);
}

/** ADR 0016's 確定的失敗 (permanent failure) of an issue-backed task's live
 *  reference, as part of getIssue's contract: the referenced issue is gone
 *  for good — deleted/never existed (`not_found`) or already closed
 *  (`closed`). Callers route this to the retry/abandon failure question;
 *  every other getIssue error is 一時的 (temporary — network, GitHub outage)
 *  and passes through untyped, handled as a pickup-cycle skip instead. */
export class IssueGoneError extends Error {
  constructor(
    ref: Pick<IssueRef, "number">,
    readonly reason: "not_found" | "closed",
  ) {
    super(`issue #${ref.number} is gone (${reason})`);
    this.name = "IssueGoneError";
  }
}

/** ADR 0451 決定2: the comment is on GitHub but the board could not read its id —— the door reports it unrecorded, not unposted. */
export class UnreadCommentIdError extends Error {
  constructor(output: string) {
    super(`the comment was posted but \`gh issue comment\` printed no comment id: ${output.trim().slice(0, 300) || "empty output"}`);
    this.name = "UnreadCommentIdError";
  }
}

/** The issue was created —— `gh issue create` exited 0 —— but the board could not read its URL, so it has no number or URL for it. */
export class UnreadIssueUrlError extends Error {
  constructor(output: string) {
    super(`the issue was created but \`gh issue create\` printed no issue URL: ${output.trim().slice(0, 300) || "empty output"}`);
    this.name = "UnreadIssueUrlError";
  }
}

/** `gh issue create --label` named a label the repo does not have —— gh resolves label names before the create mutation (gh v2.105.0
 *  `pkg/cmd/pr/shared/params.go`), so no issue was created. */
export class UnknownLabelError extends Error {
  constructor(readonly label: string) {
    super(`the repository has no label "${label}"`);
    this.name = "UnknownLabelError";
  }
}

/** `gh issue list --search` was given `is:pr` or `type:pr` —— gh refuses it before any request (gh v2.105.0 `pkg/cmd/issue/list/http.go`). */
export class PullRequestSearchError extends Error {
  constructor() {
    super("search cannot use is:pr or type:pr: this lists issues only, not pull requests");
    this.name = "PullRequestSearchError";
  }
}

/** The board App's login as an issue read gives it (ADR 0451 決定2: its texts are judged by the board's record). */
export const BOARD_APP_LOGIN = `${GITHUB_APP_SLUG}[bot]`;

/** ADR 0430 決定2: the issue was not read —— the task has no record of the repo its issue was read from (`recorded` null), or the
 *  current declaration names another repo (`declared`, null for purely-local). Not a GitHub answer, so neither 一時的 nor gone. */
export class IssueRepoMismatchError extends Error {
  constructor(
    readonly number: number,
    readonly recorded: string | null,
    readonly declared: string | null,
    workspace: string,
  ) {
    super(
      `issue #${number} is not read: ${recorded === null ? "the board has no record of the repo it was read from" : `it was read from ${recorded}`}, ` +
        `but workspace ${workspace} now ${declared === null ? "declares no repo" : `declares ${declared}`}`,
    );
    this.name = "IssueRepoMismatchError";
  }

  /** ADR 0430 決定4: the reference as a human opens it on GitHub —— the recorded repo and the number. */
  get reference(): string {
    return `${this.recorded ?? ""}#${this.number}`;
  }
}

/** ADR 0430 決定2: the one comparison of an issue's record with a declaration, both in ADR 0378 決定4's form —— the refusal, or undefined
 *  when the record names the declared repo. */
export function issueRepoRefusal(number: number, recorded: string | null, declared: string | null, workspace: string): IssueRepoMismatchError | undefined {
  return recordMatches(recorded, declared) ? undefined : new IssueRepoMismatchError(number, recorded, declared, workspace);
}

/** The GitHub-facing seam (issue #19): promoting a task branch's work to a PR
 *  is never entrusted to the worker, only to tidepool itself — this is what
 *  it calls through. An external API is a system boundary (mocking.md):
 *  faked in tests, shelled out to `gh` for real. `readPullRequest`/
 *  `prepareMerge` (issue #11) back the merge dial: the actual merge is
 *  never performed until a live CI check reports "success" immediately
 *  beforehand — or, on a human's merge answer only, still reports
 *  "unreported" past ADR 0227's grace — and only on the head that read was
 *  taken on (ADR 0231 決定1). */
export interface GitHubClient {
  /** push 済みのタスクブランチに、出元 repo を head にした PR を開く(ADR 0395 決定1)。開くのは盤面にログインした人間の
   *  user token である(ADR 0396 決定1)。push は呼び手が `preparePush` で先に撃つ ——
   *  盤面の push は基準への予告で包む口を通る(ADR 0243)。 */
  createPullRequest(input: CreatePrInput): Promise<PrResult>;
  /** タスクブランチを出元 repo へ push する。
   *  PR 作成の前段であると同時に、**既に開いている PR の更新**でもある: 付帯子の
   *  修理が merge back されたタスクブランチを押し直すと、その PR が黙って更新される
   *  (ADR 0053 / issue #400)。
   *
   *  token の取得(仲介への往復)だけをここで済ませ、push そのものは返した同期の関数が撃つ —— 盤面は push を
   *  基準への予告と畳みの同期区間の中で撃つ(ADR 0243)。返した関数は予告した sha を受け、その sha を押して写しに書く ——
   *  予告の後にブランチが進んでも、口が知らない値は書かない(ADR 0243 決定1)。push は `expected` を lease として載せ、出元 repo の
   *  ブランチが判断した値から動いていれば落ちる(ADR 0376 Status 追記、#3605)。 */
  preparePush(input: PreparePushInput): Promise<(sha: string) => void>;
  readPullRequest(ref: PrRef): Promise<PrStatus>;
  /** Awaits gh's version read and the token, then returns the merge: it merges only while the PR's head is still `head` —
   *  the one whose CI was read (ADR 0231 決定1); GitHub refuses it once the head has moved. The returned function awaits
   *  nothing before spawning `gh`, so the caller's binding reads sit in the same synchronous section (ADR 0330 決定1・4,
   *  the shape of `preparePush`). */
  prepareMerge(input: PrepareMergeInput): Promise<(head: string) => Promise<void>>;
  /** The PR's state and who merged it (ADR 0079 決定3 / ADR 0229 / ADR 0265 決定5). The board reads these for
   *  its merge decisions, in the conflict scan (ADR 0482 決定9), and before pushing a repair (issue #400 / ADR 0376 決定1).
   *  Those reads also provide outcome observations for `external` PRs (ADR 0502 決定2). Throws when unreadable. */
  getPullRequestState(ref: PrRef): Promise<PrStateRead>;
  /** The failed jobs' logs of Actions run `runId` in the declared repo, as `gh run view --log-failed` prints them (ADR 0516 決定7).
   *  Throws when they cannot be read. */
  readFailedJobLogs(ref: RepoRef, runId: string): Promise<string>;
  /** Reruns only the failed jobs of Actions run `runId` in the declared repo, as `gh run rerun --failed` does (ADR 0516 決定4).
   *  Throws when GitHub does not accept it —— `RunRerunRefusedError` when it answered that it will not rerun this run. */
  rerunFailedJobs(ref: RepoRef, runId: string): Promise<void>;
  /** Which attempt Actions run `runId` is on: 1 until anyone reruns it (ADR 0535 決定3). Throws when it cannot be read ——
   *  `RunRerunRefusedError` when GitHub no longer has the run. */
  readRunAttempt(ref: RepoRef, runId: string): Promise<number>;
  /** One Actions job's whole log in the declared repo, as `gh run view --job <id> --log` prints it —— its checkout names the merge ref
   *  the run tested (ADR 0516 決定3). Empty for a job with no log (cancelled before its first step). Throws when it cannot be read. */
  readJobLog(ref: RepoRef, jobId: string): Promise<string>;
  /** Each revision's commit (`main~3` follows first parents, as rev-parse does) and its checks and statuses in the declared repo, in one
   *  read (ADR 0516 決定3); null for a revision that names no commit. Throws when it cannot be read. */
  readCommitChecks(ref: RepoRef, revisions: string[]): Promise<Array<CommitChecks | null>>;
  /** The PR whose head is `branch` in the declared head repo, or null. Read before opening one (ADR 0241 決定4) and,
   *  with a number, before updating that PR. The author is the human who opened it (ADR 0396 帰結).
   *  Throws when it cannot be read. */
  findPullRequestByHead(input: FindPrInput): Promise<FoundPr | null>;
  /** ADR 0528 決定1: the open dependency targets, including those visible only in the count. ADR 0528 決定3: also the closed ones, with their
   *  closing time, so that pickup can carry what they delivered. An issue that is itself closed or not found throws
   *  `IssueGoneError`, as `getIssue` does. */
  waitingOn(ref: IssueReadRef): Promise<WaitingOn[]>;
  getIssue(ref: IssueReadRef): Promise<Issue>;
  /** 親の briefing は closed でも読む(ADR 0321 決定5)。not_found と一時失敗は getIssue と同じ。 */
  getIssueWithState(ref: IssueReadRef): Promise<Issue & { state: "open" | "closed" }>;
  /** Lists the repository's open issues (issue #67) — the issue-number
   *  picker's data source. No paging/search-term filter/cache: `--limit 100`,
   *  gh's default (newest-first) order, one call per workspace selection. */
  listIssues(ref: RepoRef): Promise<OpenIssue[]>;
  /** The declared repo's issues matching `query`, in gh's own order (the list verb, ADR 0450 決定1). */
  searchIssues(ref: RepoRef, query: IssueSearch): Promise<IssueListItem[]>;
  /** One issue by number, open or closed, with every comment's id and author (the view verb, ADR 0450 決定1). A number the repo
   *  does not have throws `IssueGoneError` `not_found`, as `getIssue` does. */
  viewIssue(ref: IssueReadRef): Promise<IssueView>;
  /** Appends a comment to the referenced issue — the write half of issue
   *  #49's registration gate: a human-approved suggestion lands on the
   *  issue (GitHub stays the sole source of truth, ADR 0016), never on the
   *  board. Returns the posted comment's id, which the door records (ADR 0451 決定2); `UnreadCommentIdError` when it was posted
   *  but its id could not be read. Posted only to the repo `ref` records, the key the door records it under. A number the repo does
   *  not have throws `IssueGoneError` `not_found`. */
  addIssueComment(ref: IssueReadRef, body: string): Promise<PostedComment>;
  editIssueComment(ref: IssueReadRef, id: number, body: string): Promise<string>;
  /** Replaces the issue's title, body or both in one request. Text equal to the current one is not an edit to GitHub, and the answer then
   *  carries the previous edit's time (measured on issue #4590) —— the caller leaves it out. */
  editIssue(ref: IssueReadRef, text: { title?: string; body?: string }): Promise<EditedIssue>;
  /** The issue's labels and who changed each (ADR 0495 決定3). */
  readIssueLabels(ref: IssueReadRef): Promise<IssueLabels>;
  /** Adds or removes labels, one direction per call: gh runs the two as parallel mutations, so an unknown name in one would not stop the
   *  other (gh v2.105.0 pkg/cmd/pr/shared/editable_http.go). `UnknownLabelError` means nothing was changed.
   *  A number the repo does not have throws `IssueGoneError` `not_found`. */
  changeIssueLabels(ref: IssueReadRef, change: "add" | "remove", labels: string[]): Promise<void>;
  /** Makes a label on the declared repo. A label that already has the name is left as it is, colour and description included (ADR 0546 決定9). */
  createLabel(ref: RepoRef, label: NewLabel): Promise<void>;
  /** Files an issue on the declared repo (the create verb, ADR 0450 決定1). A label the repo does not have throws `UnknownLabelError`. */
  createIssue(ref: RepoRef, draft: IssueDraft): Promise<CreatedIssue>;
  /** Makes issue `ref` wait for issue `blocker` of the same repo (ADR 0495 決定1). */
  blockedByEvent(ref: IssueReadRef, blocker: number): Promise<string | null>;
  addBlockedBy(ref: IssueReadRef, blocker: number): Promise<void>;
  removeBlockedBy(ref: IssueReadRef, blocker: number): Promise<void>;
  /** Why the broker refused a token for `ref`, or `null` when it minted one
   *  (ADR 0093 決定8). `null` is GLOSSARY.md's "書ける" verdict: the token
   *  broker issued an installation token for that one
   *  repository, which it does only when the tidepool App is installed on it
   *  **and** the logged-in user can push to it (ADR 0067 決定3's "can write",
   *  now the broker's own gate). A string is why it could not, carrying the
   *  broker's HTTP status and error code — the diagnostic material the human
   *  guidance quotes. Not installed, not visible, and no such repository are
   *  indistinguishable here (#419), and so is a timeout: all of them read as
   *  unreachable, never as fatal.
   *
   *  The board's only repo-access probe, fired on failure paths alone. */
  tokenRefusal(ref: RepoSlug): Promise<string | null>;
  /** `ref`'s GitHub repository id (ADR 0422 決定4) and the repository it was forked from, null when it is no fork (ADR 0395 決定2).
   *  Read with `ref`'s own token: a token for the base cannot see a private fork (#3558). Throws when it cannot be read. */
  repositoryIdAndParent(ref: RepoSlug): Promise<{ id: string; parent: RepoSlug | null }>;
  /** The declared repo's fork pull request workflow settings that send credentials to a fork PR's workflows and are on; empty
   *  when none is on or the repo is public (which has no such setting and sends none). ADR 0395 決定6 and its 2026-11-22 Status
   *  line (#3564): read with the declared repo's installation token, which the App's Administration: read lets read them.
   *  Throws when it cannot be read. */
  forkPrCredentialSettings(ref: RepoRef): Promise<ForkPrCredentialSetting[]>;
}

/** The fork PR workflow settings that send credentials to a fork PR's workflows (ADR 0395 決定6). */
const FORK_PR_CREDENTIAL_SETTINGS = ["send_write_tokens_to_workflows", "send_secrets_and_variables"] as const;
export type ForkPrCredentialSetting = (typeof FORK_PR_CREDENTIAL_SETTINGS)[number];

/** Each setting's label on GitHub's settings page, for the refusal a human reads. */
const FORK_PR_CREDENTIAL_LABELS: Record<ForkPrCredentialSetting, string> = {
  send_write_tokens_to_workflows: "Send write tokens to workflows from fork pull requests",
  send_secrets_and_variables: "Send secrets and variables to workflows from fork pull requests",
};

/** ADR 0395 決定6 and its 2026-11-22 Status line (#3564): why the board must not push to the head repo of `workspace`, or null.
 *  A private declared repo that sends write tokens or secrets to fork PRs' workflows would hand the pushed content its
 *  credentials; an unreadable setting refuses too (fail-closed). Landing's push and the declaration's task-branch send both ask
 *  this. A declaration that changed under the read, or a gh the board refuses to run, is that stop, not a failed read, and is rethrown. A refusal
 *  because GitHub gave no answer keeps the remote side's type (ADR 0553 決定2). */
export async function forkPrCredentialRefusal(github: GitHubClient, workspace: WorkspaceConfig, headRepoLabel: string): Promise<Error | null> {
  const repo = repositoryLabel(workspace.repo ?? workspace.name);
  const where = `${repo}'s Settings → Actions → General → "Fork pull request workflows in private repositories"`;
  const read = await tryReadAsync("forkPrCredentials", () => github.forkPrCredentialSettings({ workspace }));
  if (!read.ok) {
    const cause = read.reason instanceof Error ? read.reason.message : String(read.reason);
    // only a refusal of the token says the permission is missing; a timeout, an outage or a malformed answer keeps its own cause
    const permission = /HTTP 403|Resource not accessible by integration/.test(cause)
      ? ` The ${GITHUB_APP_SLUG} App needs the Administration: read repository permission to read them (${where}).`
      : "";
    return retold(
      `could not read declared repo ${repo}'s fork pull request workflow settings (${cause}), so the board did not push to head repo ${headRepoLabel}.${permission}`,
      read.reason,
    );
  }
  if (read.value.length === 0) return null;
  return new Error(
    `declared repo ${repo} sends credentials to workflows from fork pull requests (${read.value.map((key) => FORK_PR_CREDENTIAL_LABELS[key]).join("; ")}), ` +
      `so the board did not push to head repo ${headRepoLabel}. Turn them off in ${where}.`,
  );
}

/** Which repository, as GitHub's own `owner/name` (ADR 0067). */
export interface RepoSlug {
  owner: string;
  name: string;
}

/** The declared GitHub repo, read from the rechecked declaration (ADR 0378 決定1); `call` names what cannot run without it. */
function declaredRepo(workspace: WorkspaceConfig, call: string): RepoSlug {
  const repo = workspaceNetworkDestination(workspace)?.github;
  if (repo === undefined) throw new Error(`\`${call}\` cannot run: workspace ${workspace.name} has no declared GitHub repo`);
  return repo;
}

/** ADR 0395 決定1・2: create/find use a head in the declared fork. */
function headRepoOf(workspace: WorkspaceConfig, call: string): RepoSlug {
  const headRepo = landingHeadRepo(workspace);
  if (headRepo.github === undefined) throw new Error(`\`${call}\` cannot run: workspace ${workspace.name}'s head repo ${repositoryLabel(headRepo.source)} is not a GitHub repo`);
  return headRepo.github;
}

/** At most the first 300 characters of a GitHub answer that is not GitHub's JSON (a gateway's HTML page), for a human's question. */
function excerpt(text: string): string {
  return text.trim().slice(0, 300);
}

/** A GitHub answer's JSON, or undefined when its body is not JSON (a proxy's error page). */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A failed child's stderr, which the not-found classifications read. */
function stderrOf(err: unknown): string {
  return (err as { stderr?: Buffer | string }).stderr?.toString() ?? "";
}

/** A failed child's stdout —— `gh api graphql` still prints the data of a response carrying `errors[]`. */
function stdoutOf(err: unknown): string {
  return (err as { stdout?: Buffer | string }).stdout?.toString() ?? "";
}

/** gh's label flags are pflag StringSlices, each read as one CSV line (pflag v1.1.0 string_slice.go): a quoted field arrives as one label. */
function labelFlags(flag: string, labels: string[]): string[] {
  return labels.flatMap((name) => [flag, `"${name.replaceAll('"', '""')}"`]);
}

/** `gh api graphql`'s variables for one issue of the declared repo. */
function issueQueryArgs(query: string, repo: string, number: number): string[] {
  const [owner = "", name = ""] = repo.split("/");
  return ["-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`];
}

/** The issue read (ADR 0451 決定2・5): who wrote and last edited the body and each comment, and the title's latest rename actor ——
 *  a rename does not move `lastEditedAt` (#4085). */
const ISSUE_QUERY = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      title body state stateReason url lastEditedAt author { __typename login } editor { __typename login }
      timelineItems(itemTypes: [RENAMED_TITLE_EVENT], last: 1) { nodes { ... on RenamedTitleEvent { actor { __typename login } createdAt } } }
      comments(first: 100, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes { id databaseId url body lastEditedAt author { __typename login } editor { __typename login } }
      }
    }
  }
}`;

/** #4828: kept out of ISSUE_QUERY —— a target the token cannot see answers GraphQL `errors[]`, and pickup / scheduler share that read. */
const DUPLICATE_OF_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { issue(number: $number) { duplicateOf { url } } }
}`;
type DependencyTarget = { closedAt: string | null; id: string; number: number; repository: { nameWithOwner: string }; state: string; stateReason: string | null };
type GqlDuplicateOf = { duplicateOf: { url: string } | null };

type GqlActor = { __typename: string; login: string } | null;
interface GqlAuthorship { author: GqlActor; editor: GqlActor; lastEditedAt: string | null }
interface GqlIssue extends GqlAuthorship {
  title: string;
  body: string;
  state: string;
  stateReason: string | null;
  url: string;
  timelineItems: { nodes: Array<{ actor: GqlActor; createdAt: string }> };
  comments: { nodes: Array<GqlAuthorship & { id: string; databaseId: number; url: string; body: string }> };
}

/** GraphQL gives a Bot's login without `[bot]` (#4085); the permission lookup and `BOARD_APP_LOGIN` take it with. */
function loginOf(actor: GqlActor): string | null {
  if (actor === null) return null;
  return actor.__typename === "Bot" ? `${actor.login}[bot]` : actor.login;
}

function authorshipOf(text: GqlAuthorship): IssueAuthorship {
  return { author: loginOf(text.author), editor: loginOf(text.editor), lastEditedAt: text.lastEditedAt };
}

/** One entry of `gh pr view --json statusCheckRollup`: a CheckRun carries its
 *  name in `name` and verdict in `conclusion`, a StatusContext in `context` and `state`. `status` is implied by an empty `conclusion`. */
interface RollupEntry {
  name?: string;
  context?: string;
  conclusion?: string | null;
  state?: string | null;
  detailsUrl?: string;
}

/** A commit's checks and statuses as the main check reads them (ADR 0516 決定3). A commit with over 100 is read by its first 100 ——
 *  shortcut: a repo reporting more on one commit reads only part of it; page `contexts` when one does. */
const COMMIT_CHECKS_FRAGMENT = `fragment commitChecks on Commit { oid statusCheckRollup { contexts(first: 100) { nodes { ` +
  `... on CheckRun { name conclusion detailsUrl } ... on StatusContext { context state } } } } }`;

/** What a red CI asks of the board (ADR 0516 決定2): repair a code failure, wait out a cancel, or ask about a workflow approval. */
export type CiRedKind = "code_failure" | "cancelled" | "action_required";

/** GitHub's CheckConclusionState and StatusState, the closed vocabulary a check's verdict is read in —— the one table both the merge gate's
 *  colour and the CI repair verdict read. STALE is GitHub's final mark on a run that will never complete: neither running nor red. */
const CHECK_VERDICTS = {
  SUCCESS: "passed", SKIPPED: "passed", NEUTRAL: "passed",
  FAILURE: "code_failure", TIMED_OUT: "code_failure", STARTUP_FAILURE: "code_failure", ERROR: "code_failure",
  CANCELLED: "cancelled", ACTION_REQUIRED: "action_required",
  PENDING: "running", EXPECTED: "running", STALE: "stale",
} as const satisfies Record<string, "passed" | "running" | "stale" | CiRedKind>;

type CheckKind = (typeof CHECK_VERDICTS)[keyof typeof CHECK_VERDICTS];

const RED_KINDS: readonly CheckKind[] = ["code_failure", "cancelled", "action_required"];

function checkKind({ verdict }: PrCheck): CheckKind {
  // 判定の無い check も知らない判定値も、まだ終わっていない run として待つ
  return verdict !== null && Object.hasOwn(CHECK_VERDICTS, verdict) ? CHECK_VERDICTS[verdict as keyof typeof CHECK_VERDICTS] : "running";
}

/** The one colour rule of a PR's checks — the merge gate's `ci` and the conflict scan (ADR 0482 の Status 追記) both read it. */
export function ciStatusOf(checks: PrCheck[]): CiStatus {
  if (checks.length === 0) return "unreported";
  const kinds = checks.map(checkKind);
  if (kinds.some((kind) => RED_KINDS.includes(kind))) return "failure";
  // 走っている・STALE・知らない判定値は緑に読まない(issue #427 の fail-closed)
  if (kinds.some((kind) => kind !== "passed")) return "pending";
  return "success";
}

/** ADR 0516 決定2: what a PR's checks ask of CI repair —— "running" while any check has not finished (a red is acted on only once the
 *  whole run is over), then a code failure over an approval wait over cancels; null when nothing is red. Separate from the merge gate's
 *  colour (`CiStatus`). */
export function ciRepairVerdict(checks: PrCheck[]): CiRedKind | "running" | null {
  const kinds = new Set(checks.map(checkKind));
  return (["running", "code_failure", "action_required", "cancelled"] as const).find((kind) => kinds.has(kind)) ?? null;
}

/** ADR 0516 決定3: why the board waits for the protected branch —— the failed run's base was red, cancelled, or reported nothing. */
export type ProtectedBranchWaitReason = "failure" | "cancelled" | "unreported";

/** ADR 0516 決定3: a protected branch commit's CI as the board's protected branch check reads it —— "running" while any check has not finished, then a cancel only
 *  apart from passes, any other red as "failure", green only when every check passed, and "unreported" with none (or only STALE ones). */
export function commitCiVerdict(checks: PrCheck[]): "success" | "running" | ProtectedBranchWaitReason {
  const verdict = ciRepairVerdict(checks);
  if (verdict === "running" || verdict === "cancelled") return verdict;
  if (verdict !== null) return "failure";
  return ciStatusOf(checks) === "success" ? "success" : "unreported";
}

/** ADR 0516 決定2・4: whether the CI repair flow acts on a PR's verdict —— a code failure (rerun, then repaired) or cancels only (rerun once). */
export function isPursuedCiRed(verdict: CiRedKind | "running" | null): verdict is "code_failure" | "cancelled" {
  return verdict === "code_failure" || verdict === "cancelled";
}

/** The checks that failed as code (ADR 0516 決定2). */
export function codeFailures(checks: PrCheck[]): PrCheck[] {
  return checks.filter((c) => checkKind(c) === "code_failure");
}

/** The checks that were cancelled (ADR 0516 決定2・4). */
export function cancelledChecks(checks: PrCheck[]): PrCheck[] {
  return checks.filter((c) => checkKind(c) === "cancelled");
}

/** What a `gh` child reads on stdin, and how much output it may print when more than Node's default 1 MiB. */
interface GhIo {
  stdin?: string;
  maxBuffer?: number;
}

/** Real implementation: shells out to `gh`/`git` as `tidepool-board[bot]` (ADR 0093)
 *  — every call injects a repo-scoped installation token into the child env
 *  fresh via GitHubAuth, never the host's ambient `gh auth`. The one exception is
 *  opening a PR: the board sends that REST request itself, in process, with the logged-in human's user token
 *  (ADR 0396 決定1・3). */
export class GhCliClient implements GitHubClient {
  private readonly timeoutMs: number;
  private readonly apiUrl: string;
  /** 版の門(ADR 0402 決定2)の `gh --version` の読み。「gh の版」の回答の受理も同じこれを読む(合成 root が渡す)。 */
  readonly readGhVersion: () => Promise<string>;
  private readonly ghVersion: string;
  /** In-flight role lookups by repo and login (`repositoryRole`). */
  private readonly roleLookups = new Map<string, Promise<string | null>>();
  private readonly waitingRoleLookups: Array<() => void> = [];
  private activeRoleLookups = 0;

  /** `timeoutMs` はテストが上限を短くするためだけにある —— 本番の呼び手は既定のまま(#2726 の完了基準、釘は ADR 0107 の domain 層)。
   *  `apiUrl` もテストだけのもので、PR の作成の REST を loopback の GitHub の代役へ向ける。
   *  `readGhVersion` と `ghVersion` もテストだけのもので、版の門の読みと宣言を差し替える —— 本番は既定(本体と同じ PATH の
   *  `gh --version` と `gh-cli-version`)。 */
  constructor(
    private readonly auth: GitHubAuth,
    { timeoutMs = GIT_NETWORK_TIMEOUT_MS, apiUrl = "https://api.github.com", readGhVersion, ghVersion = GH_CLI_VERSION }: {
      timeoutMs?: number;
      apiUrl?: string;
      readGhVersion?: () => Promise<string>;
      ghVersion?: string;
    } = {},
  ) {
    this.timeoutMs = timeoutMs;
    this.apiUrl = apiUrl;
    this.ghVersion = ghVersion;
    this.readGhVersion = readGhVersion ?? (async () => {
      try {
        return (await execFileAsync("gh", ["--version"], { env: this.auth.env(undefined), timeout: this.timeoutMs })).stdout;
      } catch (err) {
        if ((err as { killed?: boolean }).killed) throw new Error(`\`gh --version\` timed out after ${this.timeoutMs} ms`, { cause: err });
        throw err;
      }
    });
  }

  /** 宣言の repo への `-R` を取る `gh`(`gh pr`・`gh issue`)はここを通る。merge だけは `prepareMerge` が `prepareGh` を直に使い、撃つのを
   *  呼び手の同期区間まで遅らせる。 */
  private async gh(workspace: WorkspaceConfig, args: string[], issue?: IssueReadRef, io?: GhIo): Promise<string> {
    return (await this.prepareGh(workspace, args, issue, io))();
  }

  /** 宣言の repo の token を温め(ADR 0378 決定1)、版を読み、`args` の後ろに残りの引数と `-R` を足して撃つ関数を返す。 */
  private async prepareGh(workspace: WorkspaceConfig, args: string[], issue?: IssueReadRef, io?: GhIo): Promise<(...rest: string[]) => Promise<string>> {
    const repo = await this.warmDeclaredRepo(workspace, `gh ${args[0]} ${args[1]}`);
    const fire = await this.prepareSpawn(repo, workspace, issue, io);
    return (...rest) => fire([...args, ...rest, "-R", repo]);
  }

  /** The declared repo, with its token warmed. */
  private async warmDeclaredRepo(workspace: WorkspaceConfig, call: string): Promise<string> {
    const repo = githubKey(declaredRepo(workspace, call));
    await this.auth.ensureToken(repo);
    return repo;
  }

  /** `-R` を取らない `gh api`(`repositoryIdAndParent`・`forkPrCredentialSettings`・`findPullRequestByHead`・issue の読み)はここを直に使う。 */
  private async run(args: string[], repo: string, workspace?: WorkspaceConfig, issue?: IssueReadRef): Promise<string> {
    return (await this.prepareSpawn(repo, workspace, issue))(args);
  }

  /** Every gh call goes through here and then `spawn`: ADR 0402 決定2's version gate sits in this one place, read first; it
   *  awaits, so it sits before the spawn's synchronous section. */
  private async prepareSpawn(repo: string, workspace?: WorkspaceConfig, issue?: IssueReadRef, io?: GhIo): Promise<(args: string[]) => Promise<string>> {
    await assertGhVersion(this.readGhVersion, this.ghVersion);
    return (args) => this.spawn(args, repo, workspace, issue, io);
  }

  /** ADR 0330 決定1・4 / ADR 0399 決定3: recheck the destination in the same synchronous section as spawning `gh` — nothing
   *  here awaits before the spawn. `gh` を非同期の子として撃つ —— 待つ間も盤面の実行の糸は止まらない(決定1)。上限はこの1箇所で効く
   *  (決定4)。上限超過は一時的失敗で、どの呼び出しが何 ms で切れたかを人間が読める文で持つ(決定2)。それ以外の失敗は元の文と
   *  `stderr`・`stdout` を持つ(not-found の判定が読む)。どちらも `GhProcessError` で、撃つ前の失敗はこの型にしない。 */
  private spawn(args: string[], repo: string, workspace?: WorkspaceConfig, issue?: IssueReadRef, { stdin, maxBuffer }: GhIo = {}): Promise<string> {
    const destination = workspace && workspaceNetworkDestination(workspace);
    // ADR 0430 決定2: the recorded repo is compared with the live destination first, so a re-registration before or during the
    // token's await is the issue's own refusal, not a changed destination
    const refusal = issue && issueRepoRefusal(issue.number, issue.issueRepo, destination ? comparedRepo(destination) : null, issue.workspace.name);
    if (refusal) throw refusal;
    if (workspace && destination?.key !== repo) throw new Error(`workspace ${workspace.name}'s GitHub destination changed while acquiring its token`);
    const cwd = workspace?.path;
    const env = this.auth.env(repo);
    const failed = (err: unknown) => {
      const { message, stderr, stdout } = err as ExecFileException;
      return Object.assign(new GhProcessError(message, err), { stderr, stdout });
    };
    const start = () => execFileAsync("gh", args, { cwd, env, timeout: this.timeoutMs, ...(maxBuffer && { maxBuffer }) });
    let running: ReturnType<typeof start>;
    try {
      running = start();
    } catch (err) {
      // Node throws here, not in the promise, when the OS refuses the start itself (E2BIG); an argument Node refuses names no syscall
      throw (err as NodeJS.ErrnoException).syscall === undefined ? err : failed(err);
    }
    if (stdin !== undefined) {
      // gh が読まずに終われば書き込みは EPIPE で落ちる —— 結末は gh の終了が言うので、ここでは飲み込む
      running.child.stdin?.on("error", (error) => settleFailure("quietHand", error, QUIETLY));
      running.child.stdin?.end(stdin);
    }
    return running.then(
      ({ stdout }) => stdout,
      (err: unknown) => {
        // `killed` は Node 自身が上限で殺したときだけ立つ —— 非ゼロ終了・maxBuffer 超過・外からの signal では立たない
        if ((err as { killed?: boolean }).killed) {
          throw new GhProcessError(`\`gh ${args[0]} ${args[1]}\` timed out after ${this.timeoutMs} ms${cwd === undefined ? "" : ` (in ${cwd})`}`, err);
        }
        throw failed(err);
      },
    );
  }

  async repositoryIdAndParent(ref: RepoSlug): Promise<{ id: string; parent: RepoSlug | null }> {
    const repo = githubKey(ref);
    await this.auth.ensureToken(repo);
    // `gh api` takes no `-R`; the path names the repository
    const text = await this.run(["api", `repos/${repo}`, "--jq", ".id, .parent.full_name // empty"], repo);
    const [id = "", parent = ""] = text.trim().split("\n");
    // the id goes into a ref name (headRepoRecordRef): only GitHub's decimal id
    if (!/^[1-9][0-9]*$/.test(id)) throw new Error(`\`gh api repos/${repo}\` returned no repository id: ${excerpt(text) || "empty output"}`);
    return { id, parent: parent === "" ? null : (parseGitHubRepo(parent) ?? null) };
  }

  async forkPrCredentialSettings({ workspace }: RepoRef): Promise<ForkPrCredentialSetting[]> {
    const repo = await this.warmDeclaredRepo(workspace, "gh api");
    // ADR 0395 決定6 / 2026-11-22 Status line (#3564): a public repo has no such setting and answers its read with 422 —
    // decide by visibility, and read nothing else as public
    const isPrivate = await decodedAnswer(this.run(["api", `repos/${repo}`, "--jq", ".private"], repo, workspace), (text) => {
      const visibility = text.trim();
      if (visibility !== "true" && visibility !== "false") throw new Error(`\`gh api repos/${repo}\` returned no visibility: ${excerpt(visibility) || "empty output"}`);
      return visibility === "true";
    });
    if (!isPrivate) return [];
    const path = `repos/${repo}/actions/permissions/fork-pr-workflows-private-repos`;
    return decodedAnswer(this.run(["api", path], repo, workspace), (text) => {
      const settings = parseJson(text) as Record<string, unknown> | undefined;
      if (FORK_PR_CREDENTIAL_SETTINGS.some((key) => typeof settings?.[key] !== "boolean")) throw new Error(`\`gh api ${path}\` returned an unexpected response: ${excerpt(text)}`);
      return FORK_PR_CREDENTIAL_SETTINGS.filter((key) => settings![key]);
    });
  }

  async preparePush(input: PreparePushInput): Promise<(sha: string) => void> {
    await this.auth.ensureToken(landingHeadRepo(input.workspace).key);
    return (sha) => authedPush(this.auth, input.workspace, this.timeoutMs, [[input.branch, sha, input.expected]], HEAD_REPO_REMOTE);
  }

  /** ADR 0396 決定3: the user token reaches only this in-process request, never a `gh` or git child's env (ADR 0093 決定4).
   *  ADR 0330 決定1: nothing is awaited between reading the declaration and sending the request, so it is sent to the
   *  declaration it read. */
  async createPullRequest(input: CreatePrInput): Promise<PrResult> {
    const call = "POST pulls";
    const repo = declaredRepo(input.workspace, call);
    const prHead = `${headRepoOf(input.workspace, call).owner}:${input.branch}`;
    const target = `\`${call}\` on ${githubKey(repo)}`;
    const token = this.auth.token();
    let status: number;
    let text: string;
    try {
      const response = await fetch(new URL(`/repos/${githubKey(repo)}/pulls`, this.apiUrl), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "tidepool-board",
        },
        body: JSON.stringify({
          head: prHead,
          base: input.base,
          title: input.title,
          // 組んだ本文をそのまま送る —— 上限は組むときに測った長さで守る(#4149)
          body: input.body,
          // ADR 0396 決定4: 宣言の repo の maintainer に PR の head への push を開かない
          maintainer_can_modify: false,
        }),
        // fetch cannot go through `spawn`: the same bound value as `spawn`'s, ADR 0330 決定4's single limit
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      status = response.status;
      text = await response.text();
    } catch (err) {
      if ((err as { name?: string }).name === "TimeoutError") throw new RemoteSideError(`${target} timed out after ${this.timeoutMs} ms`, { cause: err });
      throw new RemoteSideError(`${target} could not reach GitHub: ${String(err)}`, { cause: err });
    }
    const parsed = parseJson(text) as { html_url?: unknown; number?: unknown; message?: unknown; errors?: Array<{ message?: unknown; code?: unknown }> } | undefined;
    if (status < 200 || status >= 300) {
      const detail = parsed ? [parsed.message, ...(parsed.errors ?? []).map((e) => e.message ?? e.code)].filter(Boolean).join("; ") : excerpt(text);
      throw new RemoteSideError(`${target} was refused for head ${prHead} (HTTP ${status}: ${detail || "no error text"})`);
    }
    if (typeof parsed?.html_url !== "string" || typeof parsed.number !== "number") throw new RemoteSideError(`${target} returned an unexpected response: ${excerpt(text)}`);
    return { url: parsed.html_url, number: parsed.number };
  }

  async readPullRequest(ref: PrRef): Promise<PrStatus> {
    // `gh pr checks` はチェック未設定でも「非ゼロ終了 + stdout 空」で、認証・
    // ネットワーク失敗と区別がつかない —— 取得失敗が緑に化ける(issue #427)。
    // `gh pr view --json statusCheckRollup` は未設定なら exit 0 + 空配列を返し、
    // 非ゼロ終了は「読めなかった」だけを意味する。token 取得(仲介への往復)も
    // 同じ読みに入れて、どちらの失敗も pending / unreadable に倒す。
    // ADR 0402 決定3: 版の門の拒否は読めなかったのではなく止まった —— 読みが通し、呼び手が待つか拒むかを決める
    const read = await tryReadAsync(
      "prStatus",
      () => this.getPullRequestState(ref),
    );
    if (!read.ok) return { ci: "pending", state: "unreadable", reason: read.reason };
    const pr = read.value;
    return { ci: ciStatusOf(pr.checks ?? []), ...pr };
  }

  async prepareMerge({ workspace, number, issueNumber }: PrepareMergeInput): Promise<(head: string) => Promise<void>> {
    // ADR 0462 決定4: GitHub の既定値が PR title や本文を merge commit に写さないよう、盤面の定型文を渡す。入れるのは盤面の記録にある番号だけで、
    // merge の直前の検査(ADR 0471 決定2)に当たらず issue も閉じないように backtick で包む。
    const fire = await this.prepareGh(workspace, [
      "pr", "merge", String(number), "--merge",
      "--subject", `Land Tidepool work (PR \`#${number}\`)`,
      "--body", `Merged by the tidepool board.${issueNumber === null ? "" : `\nIssue: \`#${issueNumber}\``}`,
      "--match-head-commit",
    ]);
    return async (head) => void (await fire(head));
  }

  async getPullRequestState(ref: PrRef): Promise<PrStateRead> {
    return decodedAnswer(
      this.gh(ref.workspace, ["pr", "view", String(ref.number), "--json", PR_STATE_FIELDS]),
      (text) => prStateRead(JSON.parse(text) as GhPrState),
    );
  }

  async readFailedJobLogs({ workspace }: RepoRef, runId: string): Promise<string> {
    // a failed run's logs pass 1 MiB, Node's default output buffer
    return this.gh(workspace, ["run", "view", runId, "--log-failed"], undefined, { maxBuffer: 64 * 1024 * 1024 });
  }

  async rerunFailedJobs({ workspace }: RepoRef, runId: string): Promise<void> {
    try {
      await this.gh(workspace, ["run", "rerun", runId, "--failed"]);
    } catch (err) {
      const answer = stderrOf(err).trim();
      if (isRerunRefusal(answer)) throw new RunRerunRefusedError(runId, answer, err);
      throw gitHubSide(err);
    }
  }

  async readRunAttempt({ workspace }: RepoRef, runId: string): Promise<number> {
    const repo = await this.warmDeclaredRepo(workspace, "gh api");
    const path = `repos/${repo}/actions/runs/${runId}`;
    return decodedAnswer(
      this.run(["api", path, "--jq", ".run_attempt"], repo, workspace).catch((err: unknown) => {
        const answer = stderrOf(err).trim();
        throw isRerunRefusal(answer) ? new RunRerunRefusedError(runId, answer, err) : err;
      }),
      (output) => {
        const text = output.trim();
        if (!/^[1-9][0-9]*$/.test(text)) throw new Error(`\`gh api ${path}\` returned no attempt: ${excerpt(text) || "empty output"}`);
        return Number(text);
      },
    );
  }

  async readJobLog({ workspace }: RepoRef, jobId: string): Promise<string> {
    try {
      // a test job's whole log passes 1 MiB, Node's default output buffer
      return await this.gh(workspace, ["run", "view", "--job", jobId, "--log"], undefined, { maxBuffer: 64 * 1024 * 1024 });
    } catch (err) {
      // a job cancelled before its first step has no log, and gh says `log not found` (job 156752398256): it has nothing to read, not a failed read
      if (/log not found/.test(stderrOf(err))) return "";
      throw gitHubSide(err);
    }
  }

  async readCommitChecks({ workspace }: RepoRef, revisions: string[]): Promise<Array<CommitChecks | null>> {
    const repo = await this.warmDeclaredRepo(workspace, "gh api graphql");
    const [owner = "", name = ""] = repo.split("/");
    const query = `query($owner: String!, $name: String!, ${revisions.map((_, i) => `$r${i}: String!`).join(", ")}) { repository(owner: $owner, name: $name) { ` +
      `${revisions.map((_, i) => `c${i}: object(expression: $r${i}) { ...commitChecks }`).join(" ")} } } ${COMMIT_CHECKS_FRAGMENT}`;
    type GqlCommit = { oid?: string; statusCheckRollup: { contexts: { nodes: RollupEntry[] } } | null } | null;
    return decodedAnswer(
      this.run(
        ["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, ...revisions.flatMap((revision, i) => ["-f", `r${i}=${revision}`])],
        repo,
        workspace,
      ),
      (output) => {
        const commits = (parseJson(output) as { data?: { repository?: Record<string, GqlCommit> | null } } | undefined)?.data?.repository;
        if (!commits) throw new Error(`\`gh api graphql\` returned no repository for ${repo}: ${excerpt(output) || "empty output"}`);
        return revisions.map((_, i) => {
          const commit = commits[`c${i}`];
          return commit?.oid ? { sha: commit.oid, checks: (commit.statusCheckRollup?.contexts.nodes ?? []).map(prCheck) } : null;
        });
      },
    );
  }

  /** ADR 0396 帰結: the author is the human who opened it, so the board's PR is matched by its head repo, never its author.
   *  Read with the declared repo's installation token, which also sees a private head repo's PR here (#3558). */
  async findPullRequestByHead(input: FindPrInput): Promise<FoundPr | null> {
    const { workspace, branch, number, exceptClosed } = input;
    const call = "gh api";
    const repo = await this.warmDeclaredRepo(workspace, call);
    // ADR 0330 決定1: the head repo is read after the await, from the rechecked declaration
    const headRepo = headRepoOf(workspace, call);
    const headRepoKey = githubKey(headRepo);
    const args = ["api", `repos/${repo}/pulls`, "--method", "GET", "-f", `head=${headRepo.owner}:${branch}`, "-f", "state=all"];
    // a PR from another fork's same-named branch is not the board's; a deleted fork leaves `head.repo` null
    const prs = await decodedAnswer(this.run(args, repo, workspace), (output) => (
      JSON.parse(output) as Array<{ number: number; state: string; merged_at: string | null; head: { ref: string; sha: string; repo: { full_name: string } | null }; base?: { ref: string; sha: string } }>
    )
      .filter((p) => (number === undefined || p.number === number) && p.head.ref === branch && p.head.repo?.full_name.toLowerCase() === headRepoKey)
      .map((p): FoundPr => ({
        number: p.number, state: p.merged_at ? "MERGED" : p.state === "open" ? "OPEN" : "CLOSED", head: p.head.sha,
        headRef: { branch: p.head.ref, repo: p.head.repo!.full_name },
        ...(p.base && { base: { branch: p.base.ref, sha: p.base.sha } }),
      }))
      .filter((p) => p.state !== "CLOSED" || !exceptClosed?.includes(p.number)));
    // an open PR wins, then a merged one, over closed ones on the same branch
    return prs.find((p) => p.state === "OPEN") ?? prs.find((p) => p.state === "MERGED") ?? prs[0] ?? null;
  }

  async getIssue(ref: IssueReadRef): Promise<Issue> {
    const { repo, state, issue } = await this.readIssueTexts(ref);
    // a closed issue is gone before any permission is read
    if (state === "closed") throw new IssueGoneError(ref, "closed");
    return this.withRoles(repo, issue, ref);
  }

  async getIssueWithState(ref: IssueReadRef): Promise<Issue & { state: "open" | "closed" }> {
    const { repo, state, issue } = await this.readIssueTexts(ref);
    return { ...(await this.withRoles(repo, issue, ref)), state };
  }

  /** The issue's texts and who wrote each, before the permission lookups. */
  private async readIssueTexts(ref: IssueReadRef): Promise<{
    repo: string; state: "open" | "closed"; stateReason: CloseReason | null; url: string; issue: Omit<Issue, "roles"> & Pick<IssueView, "comments">;
  }> {
    const repo = await this.warmDeclaredRepo(ref.workspace, "gh api graphql");
    let output: string;
    try {
      // `gh issue view --json` does not expose editors (#4085); --paginate follows $endCursor so no comment is cut at a page
      output = await this.run(["api", "graphql", "--paginate", "--slurp", ...issueQueryArgs(ISSUE_QUERY, repo, ref.number)], repo, ref.workspace, ref);
    } catch (err) {
      // gh's not-found failure ("Could not resolve to an Issue …", or to a Repository, on `gh api graphql`'s stderr) is the only
      // permanent one at this surface — every other non-zero exit (network, auth, outage) stays untyped/temporary
      if (/could not resolve/i.test(stderrOf(err))) throw new IssueGoneError(ref, "not_found");
      throw err;
    }
    const pages = (JSON.parse(output) as Array<{ data: { repository: { issue: GqlIssue } } }>).map((page) => page.data.repository.issue);
    const issue = pages[0]!;
    const rename = issue.timelineItems.nodes[0];
    return {
      repo,
      state: issueState(issue.state),
      stateReason: issueStateReason(issue.state, issue.stateReason),
      url: issue.url,
      issue: {
        title: issue.title,
        body: issue.body,
        ...authorshipOf(issue),
        ...(rename && { titleRenamed: { by: loginOf(rename.actor), at: rename.createdAt } }),
        comments: pages.flatMap((page) => page.comments.nodes).map((c) => ({ id: c.databaseId, nodeId: c.id, url: c.url, body: c.body, ...authorshipOf(c) })),
      },
    };
  }

  /** ADR 0451 決定7: the permission lookups are part of the issue read —— a failed lookup fails the read with the same classification,
   *  so no reader ever classifies an issue with an empty set of writers. */
  private async withRoles<T extends Omit<Issue, "roles">>(repo: string, issue: T, ref: IssueReadRef): Promise<T & Pick<Issue, "roles">> {
    // the App's texts are judged by the board's record, never its permission (ADR 0451 決定2)
    const writers = [issueTitleWriter(issue), issueTextWriter(issue), ...issue.comments.map(issueTextWriter)];
    const logins = [...new Set(writers)].filter((login): login is string => login !== null && login !== BOARD_APP_LOGIN);
    return { ...issue, roles: Object.fromEntries(await Promise.all(logins.map(async (login) => [login, await this.repositoryRole(repo, login, ref)] as const))) };
  }

  /** `login`'s repository role name, read so maintain is told from write (#4085); null for a login GitHub knows no user of. Reads that
   *  overlap share one lookup per login —— the display, the pickup and children reading one parent ask for the same writers —— and
   *  nothing is kept once it settles, so every read still sees the permission at its own moment. */
  private repositoryRole(repo: string, login: string, ref: IssueReadRef): Promise<string | null> {
    const key = `${repo} ${login}`;
    let lookup = this.roleLookups.get(key);
    if (!lookup) {
      lookup = this.readRepositoryRole(repo, login, ref).finally(() => this.roleLookups.delete(key));
      this.roleLookups.set(key, lookup);
    }
    return lookup;
  }

  private async readRepositoryRole(repo: string, login: string, ref: IssueReadRef): Promise<string | null> {
    // A long thread can have many distinct writers. Share the process limit across overlapping issue reads.
    if (this.activeRoleLookups < MAX_CONCURRENT_ROLE_LOOKUPS) this.activeRoleLookups++;
    else await new Promise<void>((resolve) => this.waitingRoleLookups.push(resolve));
    try {
      return (await this.run(["api", `repos/${repo}/collaborators/${login}/permission`, "--jq", ".role_name"], repo, ref.workspace, ref)).trim();
    } catch (err) {
      // only "is not a user" names the login; a plain Not Found (a repo the token cannot see) fails the read like any other failure
      if (/is not a user \(HTTP 404\)/.test(stderrOf(err))) return null;
      throw err;
    } finally {
      const next = this.waitingRoleLookups.shift();
      if (next) next();
      else this.activeRoleLookups--;
    }
  }

  async viewIssue(ref: IssueReadRef): Promise<IssueView> {
    const { repo, state, stateReason, url, issue } = await this.readIssueTexts(ref);
    return {
      ...(await this.withRoles(repo, issue, ref)),
      number: ref.number,
      state,
      stateReason,
      url,
      duplicateOf: stateReason === "duplicate" ? await this.readDuplicateOf(repo, ref) : null,
    };
  }

  async waitingOn(ref: IssueReadRef): Promise<WaitingOn[]> {
    const repo = await this.warmDeclaredRepo(ref.workspace, "gh api graphql");
    const query = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
      repository(owner: $owner, name: $name) {
        issue(number: $number) {
          id
          state
          issueDependenciesSummary { blockedBy }
          blockedBy(first: 100, after: $endCursor) {
            pageInfo { hasNextPage endCursor }
            nodes { id number repository { nameWithOwner } state stateReason closedAt }
          }
        }
      }
    }`;
    let output: string;
    try {
      output = await this.run(["api", "graphql", "--paginate", "--slurp", ...issueQueryArgs(query, repo, ref.number)], repo, ref.workspace, ref);
    } catch (err) {
      if (/could not resolve to an? (Issue|Repository)\b/i.test(stderrOf(err))) throw new IssueGoneError(ref, "not_found");
      throw err;
    }
    type Page = { id: string; state: string; issueDependenciesSummary: { blockedBy: number }; blockedBy: { nodes: DependencyTarget[] } };
    const pages = JSON.parse(output) as Array<{ data: { repository: { issue: Page } } }>;
    const issues = pages.map(page => page.data.repository.issue);
    if (issueState(issues[0]!.state) === "closed") throw new IssueGoneError(ref, "closed");
    const waiting: WaitingOn[] = [];
    const issueTarget = ({ repository, number }: DependencyTarget): Extract<WaitingOn, { kind: "issue" }> => ({ kind: "issue", repo: repository.nameWithOwner, number });
    let unseen = issues[0]!.issueDependenciesSummary.blockedBy;
    for (const issue of issues) {
      for (const node of issue.blockedBy.nodes) {
        if (issueState(node.state) === "open") {
          waiting.push(issueTarget(node));
          unseen--;
          continue;
        }
        const followed = await this.followDuplicate(repo, ref, node);
        // ADR 0528 決定2: what is left of a duplicate of this very issue is this issue's own work, so the dependency was met when it closed
        const target = followed?.id === issues[0]!.id ? node : followed;
        if (!target) waiting.push({ kind: "unreadable" });
        else if (issueState(target.state) === "open") waiting.push(issueTarget(target));
        else if (target.closedAt) waiting.push({ ...issueTarget(target), closedAt: target.closedAt });
      }
    }
    // ADR 0528 決定6: GitHub silently omits private issues, but counts them while open.
    for (; unseen > 0; unseen--) waiting.push({ kind: "unreadable" });
    return waiting;
  }

  private async followDuplicate(repo: string, ref: IssueReadRef, node: DependencyTarget): Promise<DependencyTarget | null> {
    // ADR 0528 決定2・6: a duplicate may point outside the installation or back into its chain.
    const queryTarget = `query($id: ID!) {
      node(id: $id) { ... on Issue { duplicateOf { ... on Issue { id number repository { nameWithOwner } state stateReason closedAt } } } }
    }`;
    let target: DependencyTarget | null = node;
    const seen = new Set<string>();
    while (target && issueStateReason(target.state, target.stateReason) === "duplicate") {
      if (seen.has(target.id)) return null;
      seen.add(target.id);
      let reply: string;
      try {
        reply = await this.run(["api", "graphql", "-f", `query=${queryTarget}`, "-f", `id=${target.id}`], repo, ref.workspace, ref);
      } catch (err) {
        const partial = parseJson(stdoutOf(err)) as { errors?: { type: string; path?: string[] }[] } | undefined;
        if (!partial?.errors?.length || !partial.errors.every(error =>
          error.type === "NOT_FOUND" || (error.type === "FORBIDDEN" && error.path?.includes("duplicateOf"))
        )) throw err;
        return null;
      }
      target = (JSON.parse(reply) as { data: { node: { duplicateOf: DependencyTarget | null } | null } }).data.node?.duplicateOf ?? null;
    }
    return target;
  }

  private async readDuplicateOf(repo: string, ref: IssueReadRef): Promise<string | null> {
    const issueIn = (output: string) =>
      (parseJson(output) as { data?: { repository?: { issue?: GqlDuplicateOf | null } | null } } | undefined)?.data?.repository?.issue ?? null;
    let issue: GqlDuplicateOf | null;
    try {
      issue = issueIn(await this.run(["api", "graphql", ...issueQueryArgs(DUPLICATE_OF_QUERY, repo, ref.number)], repo, ref.workspace, ref));
    } catch (err) {
      // gh exits 1 on a GraphQL `errors[]` yet prints the data it got (v2.105.0 pkg/cmd/api/api.go processResponse): an unreadable target
      // still brings the issue and degrades to null —— a failure without the issue (network, auth) stays the view's failure
      issue = issueIn(stdoutOf(err));
      if (!issue) throw err;
    }
    return issue?.duplicateOf?.url ?? null;
  }

  async searchIssues(ref: RepoRef, { search, state, limit }: IssueSearch): Promise<IssueListItem[]> {
    const output = await this.gh(ref.workspace, [
      "issue",
      "list",
      ...(search === undefined ? [] : ["--search", search]),
      ...(state === undefined ? [] : ["--state", state]),
      ...(limit === undefined ? [] : ["--limit", String(limit)]),
      "--json",
      "number,title,state,stateReason,url",
    ]).catch((err: unknown) => {
      if (stderrOf(err).includes("cannot use pull request search qualifiers")) throw new PullRequestSearchError();
      throw err;
    });
    return (JSON.parse(output) as Array<{ number: number; title: string; state: string; stateReason: string; url: string }>).map((issue) => ({
      ...issue,
      state: issueState(issue.state),
      stateReason: issueStateReason(issue.state, issue.stateReason),
    }));
  }

  async listIssues(ref: RepoRef): Promise<OpenIssue[]> {
    const output = await this.gh(ref.workspace, [
      "issue",
      "list",
      "--state",
      "open",
      "--limit",
      String(OPEN_ISSUES_LIMIT),
      "--json",
      "number,title",
    ]);
    return JSON.parse(output) as OpenIssue[];
  }

  async editIssueComment(ref: IssueReadRef, id: number, body: string): Promise<string> {
    const repo = await this.warmDeclaredRepo(ref.workspace, "gh api");
    const send = await this.prepareSpawn(repo, ref.workspace, ref, { stdin: JSON.stringify({ body }) });
    const output = await send(["api", `repos/${repo}/issues/comments/${id}`, "--method", "PATCH", "--input", "-"]);
    const edited: { id: number; body: string; updated_at: string } = JSON.parse(output);
    if (edited.id !== id || edited.body !== body || typeof edited.updated_at !== "string") throw new Error("unexpected comment edit response");
    return edited.updated_at;
  }

  async editIssue(ref: IssueReadRef, text: { title?: string; body?: string }): Promise<EditedIssue> {
    const repo = await this.warmDeclaredRepo(ref.workspace, "gh api");
    const send = await this.prepareSpawn(repo, ref.workspace, ref, { stdin: JSON.stringify(text) });
    const output = await send(["api", `repos/${repo}/issues/${ref.number}`, "--method", "PATCH", "--input", "-"]);
    const edited: { number: number; title: string; body: string | null; updated_at: string } = JSON.parse(output);
    if (edited.number !== ref.number || typeof edited.updated_at !== "string") throw new Error("unexpected issue edit response");
    return { title: edited.title, body: edited.body ?? "", editedAt: edited.updated_at };
  }

  async readIssueLabels(ref: IssueReadRef): Promise<IssueLabels> {
    const repo = await this.warmDeclaredRepo(ref.workspace, "gh api");
    const lines = async (path: string, jq: string) =>
      (await this.run(["api", "--paginate", `repos/${repo}/issues/${ref.number}/${path}?per_page=100`, "--jq", jq], repo, ref.workspace, ref)).split("\n").filter(Boolean);
    const events = await lines("timeline", '.[] | select(.event == "labeled" or .event == "unlabeled") | {id, action: .event, label: .label.name, actor: .actor.login}');
    return { names: await lines("labels", ".[].name"), events: events.map((line) => JSON.parse(line) as IssueLabelEvent) };
  }

  async changeIssueLabels(ref: IssueReadRef, change: "add" | "remove", labels: string[]): Promise<void> {
    try {
      // not the REST API, which silently creates a label the repo does not have
      await this.gh(ref.workspace, ["issue", "edit", String(ref.number), ...labelFlags(`--${change}-label`, labels)], ref);
    } catch (err) {
      const unknown = /failed to update \S+: '(.*)' not found/.exec(stderrOf(err))?.[1];
      if (unknown !== undefined) throw new UnknownLabelError(unknown);
      if (/could not resolve to an issue or pull request/i.test(stderrOf(err))) throw new IssueGoneError(ref, "not_found");
      throw err;
    }
  }

  async createLabel({ workspace }: RepoRef, { name, color, description }: NewLabel): Promise<void> {
    const repo = await this.warmDeclaredRepo(workspace, "gh label create");
    try {
      // `--`: an agent without an icon may have a name that starts with "-"
      await this.run(["label", "create", "--color", color, "--description", description, "-R", repo, "--", name], repo, workspace);
    } catch (err) {
      if (!/^label with name .* already exists/m.test(stderrOf(err))) throw err;
    }
  }

  async addIssueComment(ref: IssueReadRef, body: string): Promise<PostedComment> {
    let output: string;
    try {
      output = await this.gh(ref.workspace, ["issue", "comment", String(ref.number), "--body-file", "-"], ref, { stdin: body });
    } catch (err) {
      // `gh issue comment` finds its issue with the same lookup as `gh issue view` (gh v2.105.0 pkg/cmd/issue/comment/comment.go) ——
      // only the issue-level answer names a missing number; "Could not resolve to a Repository" is not the issue's
      if (/could not resolve to an issue or pull request/i.test(stderrOf(err))) throw new IssueGoneError(ref, "not_found");
      throw err;
    }
    const match = /(\S+#issuecomment-(\d+))\s*$/.exec(output);
    if (!match) throw new UnreadCommentIdError(output);
    return { id: Number(match[2]), url: match[1]! };
  }

  async createIssue(ref: RepoRef, { title, body, label }: IssueDraft): Promise<CreatedIssue> {
    let output: string;
    try {
      output = await this.gh(ref.workspace, ["issue", "create", "--title", title, "--body-file", "-", ...labelFlags("--label", label)], undefined, { stdin: body });
    } catch (err) {
      const unknown = /could not add label: '(.*)' not found/.exec(stderrOf(err))?.[1];
      if (unknown !== undefined) throw new UnknownLabelError(unknown);
      throw err;
    }
    const match = /(\S+\/issues\/(\d+))\s*$/.exec(output);
    if (!match) throw new UnreadIssueUrlError(output);
    return { number: Number(match[2]), url: match[1]! };
  }

  async blockedByEvent(ref: IssueReadRef, blocker: number): Promise<string | null> {
    const repo = await this.warmDeclaredRepo(ref.workspace, "gh api graphql");
    const query = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
      repository(owner: $owner, name: $name) {
        issue(number: $number) {
          timelineItems(itemTypes: [BLOCKED_BY_ADDED_EVENT, BLOCKED_BY_REMOVED_EVENT], first: 100, after: $endCursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              __typename
              ... on BlockedByAddedEvent { id actor { __typename login } blockingIssue { number repository { nameWithOwner } } }
              ... on BlockedByRemovedEvent { blockingIssue { number repository { nameWithOwner } } }
            }
          }
        }
      }
    }`;
    const output = await this.run(["api", "graphql", "--paginate", "--slurp", ...issueQueryArgs(query, repo, ref.number)], repo, ref.workspace, ref);
    type Event = {
      __typename: string;
      id: string;
      actor: GqlActor;
      blockingIssue: { number: number; repository: { nameWithOwner: string } } | null;
    };
    const pages = JSON.parse(output) as Array<{ data: { repository: { issue: { timelineItems: { nodes: Event[] } } } } }>;
    let current: string | null = null;
    for (const page of pages) {
      for (const event of page.data.repository.issue.timelineItems.nodes) {
        const issue = event.blockingIssue;
        if (!issue) return null;
        if (issue.number !== blocker || issue.repository.nameWithOwner.toLowerCase() !== repo.toLowerCase()) continue;
        current = event.__typename === "BlockedByAddedEvent" && loginOf(event.actor) === BOARD_APP_LOGIN ? event.id : null;
      }
    }
    return current;
  }

  async addBlockedBy(ref: IssueReadRef, blocker: number): Promise<void> {
    await this.gh(ref.workspace, ["issue", "edit", String(ref.number), "--add-blocked-by", String(blocker)], ref);
  }
  async removeBlockedBy(ref: IssueReadRef, blocker: number): Promise<void> {
    await this.gh(ref.workspace, ["issue", "edit", String(ref.number), "--remove-blocked-by", String(blocker)], ref);
  }

  async tokenRefusal(ref: RepoSlug): Promise<string | null> {
    // 扉は再検査である: キャッシュに残る token で「書ける」と答えてはならない
    // (install が外された直後でも 1 時間は出せたことになる)。仲介に撃ち直す。
    const read = await tryReadAsync("installationToken", () => this.auth.ensureToken(`${ref.owner}/${ref.name}`, { fresh: true }));
    if (read.ok) return null;
    // 仲介の断り(status + code)も到達失敗も同じ「まだ出せない」であり、
    // どちらも人間の案内にそのまま載る材料である
    return read.reason instanceof Error ? read.reason.message : String(read.reason);
  }
}
