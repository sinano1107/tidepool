import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { FAILURE_FAMILY, type FailureFamily } from "./failure-family.js";
import { GitOutOfSpaceError, GitToolError, git, gitAnswers, gitWithoutHistoryOverrides, hostDiskStep, isAncestor, missingDirectory, networkGit, networkGitAsync, readOriginConfig, refsUnder, resolvedCommit } from "./git.js";
import type { RepoSlug } from "./github.js";
import { NamedPlaceSideError } from "./named-place-side-error.js";
import { removeTree } from "./remove-tree.js";
import { parseGitHubRepo, repositoryLabel, sameRepository, withoutUrlCredentials } from "./repo-access.js";
import { tryRead, tryReadAsync } from "./unattended-failure.js";
import type { WorkspaceConfig } from "./workspace.js";

/** ADR 0443 決定1: a failure that passes once the remote or the broker is repaired, or by waiting. Its message is shown in questions and on rows, so
 *  it carries no credential of a URL. */
export class RemoteSideError extends Error {
  static readonly [FAILURE_FAMILY]: FailureFamily = "remoteSide";
  /** The repo that gave no answer, as `comparedRepo` says it. Absent when what threw does not know it. */
  readonly repo?: string;
  constructor(message: string, { repo, ...options }: ErrorOptions & { repo?: string } = {}) {
    super(withoutUrlCredentials(message), options);
    this.repo = repo;
  }
}

/** `failure` told as `message`. A remote-side failure stays one, about the same repo; any other leaves its type behind. */
export function retold(message: string, failure: unknown): Error {
  return failure instanceof RemoteSideError ? new RemoteSideError(message, { cause: failure, repo: failure.repo }) : new Error(message);
}

/** Which of a landing's two destinations gave no answer (ADR 0553 決定4). A failure that names no repo is of a call about the declared repo. */
export function unansweredRemote(workspace: WorkspaceConfig, failure: unknown): GitRemote {
  const repo = failure instanceof RemoteSideError ? failure.repo : undefined;
  return repo !== undefined && repo !== recordedForm(workspace) && repo === recordedForm(workspace, "head_repo") ? HEAD_REPO_REMOTE : "origin";
}

/** What a token that could not be warmed is carried as: the failure itself, or a remote-side one when nothing was thrown with it. */
export function tokenAcquisitionFailure(thrown: unknown): unknown {
  return thrown ?? new RemoteSideError("GitHub token acquisition failed");
}

/** ADR 0093 (issue #392): the board's GitHub identity is the single GitHub App
 *  `tidepool`. The mode-600 file named by `TIDEPOOL_GITHUB_TOKEN_FILE` holds a
 *  device-flow **user** token; the board presents it to the token broker and
 *  gets back an **installation token scoped to one repository**, which is what
 *  the `gh`/`git` child process actually carries.
 *
 *  ADR 0024's seam is unchanged: the token is injected into each child's env at
 *  the moment of the call, never written to the board's own process.env —
 *  which the `/usage` scrape still inherits (outside ADR 0358 決定1); workers
 *  hold zero GitHub credentials — and never committed to the registry. Every
 *  board-driven GitHub network call flows through this module, with two
 *  exceptions that call GitHub with `fetch` directly: opening a PR, which
 *  `github.ts` sends in process with the user token (ADR 0396 決定3), and the
 *  device-flow login in `github-login.ts`, which obtains that user token.
 *
 *  Acquisition and injection are **split** because acquisition is now a network
 *  round trip while injection must stay synchronous: ADR 0066 決定5 requires
 *  `publishWorkspace` to hold zero `await` between `remote add` and the registry
 *  commit. Callers `await ensureToken(repo)` first; `env(repo)` and the authenticated Git
 *  helper then read the cache synchronously and fail closed when it is empty. */
export class GitHubAuth {
  /** `owner/name` → the installation token the broker minted for it. No timer:
   *  the expiry is checked at the moment of use (ADR 0093 決定6). */
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();

  constructor(
    private readonly tokenFile: string,
    private readonly brokerUrl: string = DEFAULT_GITHUB_BROKER_URL,
  ) {}

  /** The user token, read fresh on every call — re-login replaces the file and
   *  takes effect on the next broker request, without a board restart. */
  token(): string {
    return readFileSync(this.tokenFile, "utf8").trim();
  }

  /** The async half: make sure an installation token for `repo` is held and has
   *  more than 5 minutes left (ADR 0093 決定6 — residue-driven, no timer). A
   *  repo the board cannot name (`undefined`: no origin, or a non-GitHub
   *  remote) needs no token and asks for none.
   *
   *  Every failure — connection refused, timeout, 401 from a revoked user
   *  token, 5xx — throws, and the message carries the broker's status and error
   *  code so the quarantine reason a human reads names the cause. The shape is
   *  a git network failure's, so the existing fail-closed paths (registry
   *  reachability, workspace quarantine) catch it unchanged (ADR 0093 決定7). */
  async ensureToken(repo: string | undefined, { fresh = false } = {}): Promise<void> {
    if (repo === undefined) return;
    const held = this.tokens.get(repo);
    // `fresh` は扉(ADR 0067 決定2 の再検査)用: 持っている token を答えにしない
    if (!fresh && held && held.expiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS) return;
    let response: Response;
    try {
      response = await fetch(new URL("/token", this.brokerUrl), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ repo }),
        // the same limit the board's own git network calls carry: a broker that
        // black-holes must not outlast a GitHub that black-holes
        signal: AbortSignal.timeout(GIT_NETWORK_TIMEOUT_MS),
      });
    } catch (err) {
      throw new RemoteSideError(`the GitHub token broker could not be reached for ${repo}: ${String(err)}`, { repo });
    }
    if (!response.ok) {
      throw new RemoteSideError(
        `the GitHub token broker refused a token for ${repo} ` +
          `(HTTP ${response.status}: ${await brokerErrorCode(response)})`,
        { repo },
      );
    }
    const issued = await readIssuedToken(response, repo);
    this.tokens.set(repo, issued);
  }

  /** One child call's env: `githubChildEnv()` plus the installation token as
   *  GH_TOKEN. `gh` prefers GH_TOKEN over any keyring login, and
   *  GIT_CREDENTIAL_ARGS's helper echoes it back to git. process.env itself
   *  never holds a token.
   *
   *  **Synchronous**, so it serves only what `ensureToken` already put in the cache.
   *  An unexpired token is good enough here — the 5-minute margin belongs to
   *  acquisition, not to use. Nothing held means the caller skipped `ensureToken`
   *  (or the call outlived its token): throw, fail-closed, the same shape as a
   *  git network failure. */
  env(repo: string | undefined): NodeJS.ProcessEnv {
    const base = githubChildEnv();
    if (repo === undefined) return base;
    const held = this.tokens.get(repo);
    if (!held || held.expiresAt <= Date.now()) {
      throw new RemoteSideError(`no unexpired GitHub installation token is held for ${repo}`, { repo });
    }
    return { ...base, GH_TOKEN: held.token };
  }
}

/** The env of every child the board sends to GitHub (git and `gh`), with or without an identity —
 *  only `GitHubAuth.env` adds GH_TOKEN. ADR 0339 決定1: built, never spread from process.env, so
 *  host git config, askpass, ssh settings and `~/.netrc` never reach the child. GIT_TERMINAL_PROMPT=0
 *  turns a bad token into a fast failure instead of a hung prompt. ADR 0339 帰結: `file:http` is in the
 *  transport allowlist for local-path remotes and loopback `git http-backend`. */
function githubChildEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: boardOwnedHome(),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file:http:https",
  };
}

let home: string | undefined;

/** The children's HOME: a private (mkdtemp, mode 700) dir that starts empty and stays writable, since
 *  `gh` may write state there; the board reads nothing from it and only creates and removes its disposable
 *  repos under it (ADR 0339 決定5), and `clone` runs from it. A tmp cleaner deleting it under a long-running
 *  board gets a fresh one at the next call. */
function boardOwnedHome(): string {
  if (home === undefined || !existsSync(home)) home = mkdtempSync(join(tmpdir(), "tidepool-github-home-"));
  return home;
}

/** The official App's broker (ADR 0093 決定1). A public value, not a secret,
 *  and not one of the six board-behaviour keys — unset is the normal state.
 *  Forks override it with `TIDEPOOL_GITHUB_BROKER_URL`. */
const DEFAULT_GITHUB_BROKER_URL = "https://tidepool-token-broker.tidepool.workers.dev";

/** ADR 0093 決定6. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;

/** The broker's JSON body, or null when there is none to read — an unreadable
 *  body and a wrong-shaped one are the same answer at both call sites below. */
async function brokerBody(response: Response): Promise<Record<string, unknown> | null> {
  const read = await tryReadAsync("brokerBody", () => response.json());
  return read.ok ? (read.value as Record<string, unknown> | null) : null;
}

/** The broker answers every failure with `{ "error": <code> }` and no token
 *  material. */
async function brokerErrorCode(response: Response): Promise<string> {
  const code = (await brokerBody(response))?.error;
  return typeof code === "string" ? code : "unrecognised broker error";
}

async function readIssuedToken(
  response: Response,
  repo: string,
): Promise<{ token: string; expiresAt: number }> {
  const body = await brokerBody(response);
  const token = body?.token;
  const expiresAt = typeof body?.expires_at === "string" ? Date.parse(body.expires_at) : Number.NaN;
  if (typeof token !== "string" || token === "" || Number.isNaN(expiresAt)) {
    throw new RemoteSideError(`the GitHub token broker returned an invalid token response for ${repo}`, { repo });
  }
  return { token, expiresAt };
}

/** The broker's key for a repo the caller already knows by URL or `owner/name`
 *  — `publish` and `clone` name their destination themselves, before any
 *  checkout with an `origin` exists. Non-GitHub → `undefined` → no token, no
 *  injection. */
export function repoKey(url: string | undefined): string | undefined {
  return githubKey(parseGitHubRepo(url));
}

/** GitHub's `owner/name` for a parsed repository. */
export function githubKey(ref: RepoSlug): string;
export function githubKey(ref: RepoSlug | undefined): string | undefined;
export function githubKey(ref: RepoSlug | undefined): string | undefined {
  return ref && `${ref.owner}/${ref.name}`;
}

/** The repo a call made from `cwd` authenticates against: this checkout's
 *  `origin` (ADR 0093 — the installation token is per-repository, so the repo
 *  has to be named before the call). The raw configured value is read, not
 *  `remote get-url`, so a linked worktree — `commitToRegistry`'s landing dir —
 *  resolves through the shared config it actually pushes with.
 *
 *  No origin, not a git checkout, or a non-GitHub remote all read the same:
 *  `undefined`, and the call runs anonymously (ADR 0339 決定2). */
export function originRepo(cwd: string): string | undefined {
  return repoKey(originValue(cwd));
}

/** The checkout's raw `remote.origin.url` — the value before any `insteadOf` (ADR 0339 決定4), read as the registry's
 *  network calls read it. `undefined` with no origin or outside a checkout. */
export function originValue(cwd: string): string | undefined {
  const read = tryRead("checkoutOriginValue", () => checkoutOrigin(cwd, "config"));
  return read.ok ? read.value : undefined;
}

/** `originValue` for a network call: no origin, or a missing `cwd`, throws naming `verb`. */
function checkoutOrigin(cwd: string, verb: string): string {
  const origin = readOriginConfig(cwd, verb);
  if (origin === undefined) throw new Error(`\`git ${verb}\` has no origin to reach (in ${cwd})`);
  return origin.trim();
}

/** A non-GitHub value naming a local repository by a relative path. The board's network git runs outside the
 *  checkout and `clone` from the board-owned HOME (ADR 0339 決定5), so such a path would resolve somewhere else.
 *  URLs and scp spellings put a `:` before the first `/`. */
export function isRelativeLocalPath(value: string): boolean {
  return repoKey(value) === undefined && !isAbsolute(value) && !/^[^/]*:/.test(value);
}

/** ADR 0339 決定4: GitHub in any spelling becomes the
 *  https URL the board's identity exists on; a relative local path is resolved against `base`, where git itself would
 *  have resolved it; anything else is used as written. */
export function networkDestination(source: string, base: string) {
  const github = parseGitHubRepo(source);
  const key = githubKey(github);
  const url = key ? `https://github.com/${key}.git` : isRelativeLocalPath(source) ? resolve(base, source) : source;
  return { github, key, url, source };
}

/** ADR 0378 決定4: the one form two repos are compared in —— GitHub's `owner/name`, any other repo the URL the board reaches. */
export function comparedRepo(destination: Pick<ReturnType<typeof networkDestination>, "key" | "url">): string {
  return destination.key ?? destination.url;
}

/** A declaration's `field` in the form the record keeps and compares (ADR 0378 決定4), null when it is not declared (for `repo`,
 *  purely-local). */
export function recordedForm(declaration: Pick<WorkspaceConfig, "path" | "repo" | "head_repo">, field: "repo" | "head_repo" = "repo"): string | null {
  const value = declaration[field];
  return value === undefined ? null : comparedRepo(networkDestination(value, declaration.path));
}

/** ADR 0378 決定4 / ADR 0430 決定2 / ADR 0435 決定1: the one comparison of a record with a declared repo, both in `recordedForm` ——
 *  no record, or no declared repo, never matches. */
export function recordMatches(recorded: string | null, declared: string | null): boolean {
  return recorded !== null && recorded === declared;
}

/** ADR 0435 決定1・2: a record —— the repo the declaration it was written under declared (`recordedForm`), or, under a repo-less
 *  declaration, the protected-branch commit it was written at. Neither is no record. */
export type WrittenRecord = { repo: string | null; commit: string | null };

/** ADR 0435 決定1・2: "does this record match `declaration`?", built once per declaration per read and independent of what kind of
 *  record it is. A record with a repo is compared by repo alone, so it never matches a repo-less declaration, even when it also keeps
 *  a commit, because landing reads the same task row and treats a different kind as a disagreement (ADR 0399 決定3); otherwise the
 *  record's commit must be in the history of `protectedRef` in the declaration's checkout, read once per matcher without history
 *  overrides (ADR 0369 決定7). The answer is true, false (differs, or no record), or undefined when git cannot
 *  answer —— the ref does not resolve or its history cannot be read —— so a gate can stay closed while a reader leaves the record out.
 *  It keeps its own catch, because a memory write compares records in its transaction after its first write;
 *  `FAILED_READS.protectedHistory` says what it counts.
 *  shortcut: the whole history goes into one Set (git's 64 MiB output cap, about a million commits) —— read only the commits on records
 *  if a checkout outgrows it. */
export function recordMatcher(declaration: Pick<WorkspaceConfig, "path" | "repo">, protectedRef: string): (record: WrittenRecord) => boolean | undefined {
  const declared = recordedForm(declaration);
  let history: Set<string> | null | undefined;
  return ({ repo, commit }) => {
    if (repo !== null) return recordMatches(repo, declared);
    if (commit === null) return false;
    if (history === undefined) {
      try {
        history = protectedHistory(declaration, protectedRef);
      } catch {
        history = null;
      }
    }
    return history?.has(commit);
  };
}

function protectedHistory(place: { path: string }, protectedRef: string): Set<string> {
  try {
    const tip = resolvedCommit(place, protectedRef, gitWithoutHistoryOverrides);
    if (tip === undefined) throw new Error("the ref does not resolve to a commit");
    return new Set(gitWithoutHistoryOverrides(place.path, "rev-list", tip).split("\n"));
  } catch (cause) {
    const why = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`cannot read protected branch ${protectedRef} in ${place.path}: ${why}`, { cause });
  }
}

/** A citation is a commit ID or a unique object prefix. No matching objects yields undefined, ambiguity or a different object type yields null. */
export function citedCommitObject(path: string, prefix: string, readGit = gitWithoutHistoryOverrides): string | null | undefined {
  const sha = readGit(path, "rev-parse", `--disambiguate=${prefix}`);
  if (!sha) return undefined;
  return sha.includes("\n") || readGit(path, "cat-file", "-t", sha) !== "commit" ? null : sha;
}

/** #4066: the protected history determines whether the citation is an outside record. A verified task-only commit is unlanded. */
export function protectedCommitSource(place: { path: string }, protectedRef: string, prefix: string, taskCommit?: () => string | undefined): { status: "landed" | "unlanded"; oid: string } | "missing" {
  const history = protectedHistory(place, protectedRef);
  const sha = citedCommitObject(place.path, prefix);
  if (sha === undefined) {
    const oid = taskCommit?.();
    return oid === undefined ? "missing" : { status: "unlanded", oid };
  }
  return sha === null ? "missing" : { status: history.has(sha) ? "landed" : "unlanded", oid: sha };
}

/** ADR 0378 決定1: use the declaration even when Git runs from a task checkout, which has no origin of its own. */
export function workspaceNetworkDestination(workspace: WorkspaceConfig & { namedPlace?: WorkspaceConfig }) {
  return declaredDestination(workspace, "repo");
}

/** ADR 0378 決定1 / ADR 0395 決定1・2: the head repo's destination also comes from the rechecked declaration, never from the
 *  checkout's remote. */
export function workspaceHeadRepoDestination(workspace: WorkspaceConfig & { namedPlace?: WorkspaceConfig }) {
  return declaredDestination(workspace, "head_repo");
}

/** The destination `field` of the rechecked declaration (ADR 0378 決定7). Compare the task's record even when the current
 *  declaration is purely-local (ADR 0399 決定3). The head repo's carries the repository id the check remembered (ADR 0422 決定4). */
function declaredDestination(workspace: WorkspaceConfig & { namedPlace?: WorkspaceConfig }, field: "repo" | "head_repo") {
  const place = workspace.namedPlace ?? workspace;
  const declaration: ReturnType<NonNullable<WorkspaceConfig["checkRememberedRepo"]>> = place.checkRememberedRepo?.(place) ?? place;
  place.checkDeclaredRepo?.({ ...declaration, name: place.name });
  const value = declaration[field];
  if (value === undefined) return undefined;
  return { ...networkDestination(value, declaration.path), id: field === "head_repo" ? declaration.head_repo_id : undefined };
}

/** ADR 0395 決定1・2: a landing uses the same fork from observation through push and PR creation. */
export function landingHeadRepo(workspace: WorkspaceConfig) {
  const destination = workspaceHeadRepoDestination(workspace);
  if (destination === undefined) {
    throw new NamedPlaceSideError(`workspace ${workspace.name} has no declared head repo (head_repo). Set its fork in workspace settings to land task branches.`);
  }
  if (!sameRepository(workspace.head_repo, destination.source)) {
    throw new Error(`workspace ${workspace.name}'s head repo changed to ${repositoryLabel(destination.source)} during landing. Retry with the current workspace settings.`);
  }
  return destination;
}

/** ADR 0422 決定2: the refusal for a declared head repo whose repository id the board does not remember, without its last punctuation. */
export function noRememberedHeadRepoId(name: string, headRepo: string): string {
  return `workspace ${name}'s head repo ${repositoryLabel(headRepo)} has no repository id the board remembers, so the board does not push to it. Set the head repo again in the workspace settings`;
}

/** ADR 0422 決定2: the declared fork's repository id the destination check remembered. Without it the board cannot read what it
 *  pushed there, so it does not push there (fail-closed). */
export function headRepoId(workspace: WorkspaceConfig, destination: { source: string; id?: string } = landingHeadRepo(workspace)): string {
  if (destination.id === undefined) throw new Error(`${noRememberedHeadRepoId(workspace.name, destination.source)}.`);
  return destination.id;
}

/** A workspace declaration or the path of the board's registry checkout (ADR 0378 決定1・2). */
export type GitSource = WorkspaceConfig | string;

/** The checkout a source's Git runs in. */
export function sourceCheckout(source: GitSource): string {
  return typeof source === "string" ? source : source.path;
}

/** リモート側のブランチを指す remote-tracking ref(写し)の**綴り**。ADR 0052 のもとで「リモートの正本を読む」は registry の役
 *  (`registryRef` の下)と workspace の役(`protectedBranchRef`)の2箇所に現れる。書くのは push の後の `authedPush` と
 *  `fetchBranchCopy` —— 綴りそのものは1つでなければならない(2つ持つと、片方だけを直したときに黙ってずれる)。どちらの ref を
 *  読むかの判断は各役の宣言が持ち、ここは綴りだけを持つ。出元 repo の側は `headRepoRecordRef`。 */
export function remoteTrackingRef(branch: string): string {
  return `refs/remotes/origin/${branch}`;
}

/** The root of the board's records of what it last pushed to head repos. ADR 0422 決定3: a checkout ref, so it outlives the deletion
 *  door. Outside `refs/remotes/` (spec #3897), which a checkout's `git fetch head-repo` overwrites and `git remote remove` drops. */
export const HEAD_REPO_RECORDS = "refs/head-repo-pushed/";

/** The **spelling** of the record of what the board last pushed to `branch` on the fork with GitHub repository id `id` (ADR 0422
 *  決定2・4). One source, like `remoteTrackingRef`; `scripts/head-repo-setup.sh` holds the only other copy. */
export function headRepoRecordRef(id: string, branch: string): string {
  return `${HEAD_REPO_RECORDS}${id}/${branch}`;
}

/** The checkout's remote for the PR head repo (ADR 0395 決定2). */
export const HEAD_REPO_REMOTE = "head-repo";

/** Which declared repo an operation reaches (ADR 0395 決定1). */
export type GitRemote = "origin" | typeof HEAD_REPO_REMOTE;

/** The inline helper serving the injected GH_TOKEN. ADR 0339 決定3: it answers only `protocol=https host=github.com`,
 *  so the token goes out only to the https URL the board built for a GitHub origin (決定4) and never to a non-GitHub
 *  URL, which a GitHub origin cannot become. The token stays in the child env, never on the command line where `ps`
 *  could read it. */
export const GIT_CREDENTIAL_ARGS = [
  "-c",
  'credential.helper=!f() { test "$1" = get || return 0; while read -r l; do case "$l" in protocol=https) p=1;; host=github.com) h=1;; esac; done; ' +
    'test "$p$h" = 11 || return 0; echo "username=x-access-token"; echo "password=$GH_TOKEN"; }; f',
] as const;

/** 盤面が GitHub へ出る往復の上限(ADR 0334 決定1): git は転送が止まった時間、`gh`・仲介・到達確認(`probeRemote`)は総時間として共有する。black-hole した
 *  接続を無界に待ってはならない —— 同期の呼び出し(git)なら実行の糸ごと止まり、ADR 0036 が復旧経路と定めた人間面まで
 *  応答しなくなる(fail-closed より悪い状態、containment.ts)。非同期の呼び出し(`gh`、仲介)なら poll が返らず止まる。
 *  timeout は「到達不能」= fail-closed 側に読む(ADR 0093 決定7: 仲介の不達は GitHub の不達と同じものとして扱う)。
 *
 *  他の probe(`CAPABILITY_PROBE_TIMEOUT_MS` = 5秒)より桁が大きいのは、あれが
 *  ローカルのバイナリを叩くのに対しこちらは実ネットワーク往復だからで、同じ数を
 *  共有すると正常な fetch を落とす。
 *
 *  registry と workspace の refresh、clone、publish・registry・着地の push、`gh` が**同じ1つの上限**を共有するのは、
 *  根拠がどれも「実ネットワーク往復を無界に待ってはならない」1つだから
 *  である —— 資源ごとに数を分けると、片方だけを動かしたときに理由のほうが割れる。 */
export const GIT_NETWORK_TIMEOUT_MS = 30_000;

/** One network child's surroundings: its built env, the board repo it runs in (none for `clone`), the place a human
 *  reads in the error, the stall bound, and the origin value the URL was built from, with the repo it names (`comparedRepo`). */
type AuthedCall = { env: NodeJS.ProcessEnv; boardRepo: string | undefined; where: string; timeoutMs: number; origin: string; repo: string; remote?: GitRemote };

/** A call from a checkout, and the checkout ref recording what the board last pushed to `branch` at the destination it reached. */
type CheckoutCall = AuthedCall & { boardRepo: string; record: (branch: string) => string };

/** ADR 0339 決定5: a network call from a checkout never runs inside it. One disposable board-owned repo per call
 *  (`--git-dir`, never env) borrows the checkout's objects read-only through `objects/info/alternates`, and is
 *  removed at the end, success or failure. The caller warms the repo-scoped token before the call. */
function inBoardRepo<T>(
  auth: GitHubAuth | undefined,
  source: GitSource,
  timeoutMs: number,
  verb: string,
  run: (call: CheckoutCall, url: string) => T,
  remote: GitRemote = "origin",
): T {
  const checkout = sourceCheckout(source);
  // a registry checkout (a string source) has no head repo: it reaches no destination rather than origin under head-repo records
  const head = typeof source !== "string" && remote === HEAD_REPO_REMOTE ? landingHeadRepo(source) : undefined;
  const destination = head ?? (typeof source !== "string"
    ? remote === "origin" ? workspaceNetworkDestination(source) : undefined
    : remote === "origin" ? networkDestination(checkoutOrigin(source, verb), source) : undefined);
  if (destination === undefined) throw new Error(`\`git ${verb}\` has no declared repo to reach (in ${checkout})`);
  const env = auth ? auth.env(destination.key) : githubChildEnv();
  const boardRepo = hostDiskStep(env.HOME!, () => mkdtempSync(join(env.HOME!, "repo-")));
  try {
    // ADR 0441 決定2・3: init は網に出ない —— env を持ち込まず local の git で走る
    git(boardRepo, "init", "--quiet", "--bare");
    // ADR 0339 退けた形: GIT_OBJECT_DIRECTORY で借りると、ref を持たない盤面 repo の gc が checkout の objects を全部消す
    const objects = git(checkout, "rev-parse", "--path-format=absolute", "--git-path", "objects");
    hostDiskStep(boardRepo, () => writeFileSync(join(boardRepo, "objects", "info", "alternates"), `${objects}\n`));
    // ADR 0422 決定2: the record is the reached fork's, named from the same read as the destination
    const record = head ? (branch: string) => headRepoRecordRef(headRepoId(source as WorkspaceConfig, head), branch) : remoteTrackingRef;
    return run({ env, boardRepo, where: checkout, timeoutMs, origin: destination.source, repo: comparedRepo(destination), remote, record }, destination.url);
  } finally {
    removeTree(boardRepo);
  }
}

export function authedLsRemote(
  auth: GitHubAuth | undefined,
  source: GitSource,
  timeoutMs: number,
  ref: string,
  remote: GitRemote = "origin",
): string {
  return inBoardRepo(auth, source, timeoutMs, "ls-remote", (call, url) => runAuthedGit(call, ["ls-remote", "--", url, ref]), remote);
}

/** ADR 0339 決定5: brings the commit `want` into the checkout's object store without writing any of its refs, in two
 *  hops — hop1 fetches it from the network into the board repo's `refs/board/fetched`, hop2 takes it from there into
 *  the checkout. */
export function authedFetch(auth: GitHubAuth | undefined, source: GitSource, timeoutMs: number, want: string, remote: GitRemote = "origin"): void {
  inBoardRepo(auth, source, timeoutMs, "fetch", (call, url) => {
    const checkout = call.where;
    // ADR 0339 帰結: 空の盤面 repo は have を言えないので、checkout の写しの sha を交渉の tip に渡す
    // every fork's record is a commit the checkout has, so the head repo's tips are all of them; forks share shas
    const tips = [...new Set(refsUnder(checkout, remote === "origin" ? remoteTrackingRef("") : HEAD_REPO_RECORDS).values())];
    runAuthedGit(call, ["fetch", "--quiet", ...tips.map((tip) => `--negotiation-tip=${tip}`), "--", url, `${want}:refs/board/fetched`]);
    // ADR 0339 決定5: hop2 は網に出ない —— checkout の insteadOf が盤面 repo の path を書き換えても local の転送しか通らず(`git` の床)、submodule も辿らない
    // ADR 0356 決定5: the named checkout disables auto-GC explicitly. The network runner already disables it under ADR 0339 決定1.
    git(checkout, "fetch", "--quiet", "--no-auto-gc", "--no-recurse-submodules", "--", call.boardRepo, "refs/board/fetched");
  }, remote);
}

/** A branch the board pushes, and the head it judged there when the push is leased (ADR 0376 Status 追記, #3605): `""` expects
 *  no branch; absent, no lease. */
type PushedBranch = readonly [branch: string, sha: string, expected?: string];

/** The `git push` arguments for `branches` to `url`. ADR 0376 Status 追記(#3605): a lease that matches also lets a non-fast-forward
 *  through, so a leased push is not fired unless its expected head is an ancestor of the pushed sha in `checkout` — an object the
 *  checkout lacks is not. The real `authedPush` and the test fake both build their push here, so the check is the one under test. */
export function leaseCheckedPushArgs(checkout: string, url: string, branches: ReadonlyArray<PushedBranch>): string[] {
  const leases = branches.flatMap(([branch, sha, expected]) => {
    if (expected === undefined) return [];
    if (expected !== "" && !(gitAnswers(() => git(checkout, "cat-file", "-e", expected)) && isAncestor({ path: checkout }, expected, sha))) {
      throw new Error(`\`git push\` was not fired for ${branch}: the head the board judged there is ${expected}, which is not an ancestor of ${sha} (in ${checkout})`);
    }
    return [`--force-with-lease=refs/heads/${branch}:${expected}`];
  });
  const flags = branches.length > 1 ? ["--atomic"] : [];
  return ["push", ...flags, ...leases, "--", url, ...branches.map(([branch, sha]) => `${sha}:refs/heads/${branch}`)];
}

/** Pushes each `[branch, sha]` to `remote`'s declared repo — atomically when there is more than one, leased where it carries an
 *  expected head (`leaseCheckedPushArgs`) — and, once the push succeeded, writes each copy to its sha: origin's remote-tracking ref,
 *  or the head repo's record under the reached fork's id (ADR 0422 決定2).
 *  ADR 0052 Status 追記(#2827): a push from the board repo does not move the checkout's copies, so the board writes them, inside
 *  the caller's ADR 0243 口. The sha is the caller's — the value it announced — never re-read here. */
export function authedPush(
  auth: GitHubAuth | undefined,
  source: GitSource,
  timeoutMs: number,
  branches: ReadonlyArray<PushedBranch>,
  remote: GitRemote = "origin",
): void {
  const checkout = sourceCheckout(source);
  const records = inBoardRepo(auth, source, timeoutMs, "push", (call, url) => {
    // named before the push: a push whose record cannot be named is not fired (ADR 0422 決定2)
    const named = branches.map(([branch]) => call.record(branch));
    runAuthedGit(call, leaseCheckedPushArgs(checkout, url, branches));
    return named;
  }, remote);
  branches.forEach(([, sha], index) => git(checkout, "update-ref", records[index]!, sha));
}

/** ADR 0339 決定5: `clone` runs from the board-owned HOME, so no checkout's config — not even a parent of
 *  `dir` — is read; the new checkout's origin is the URL the board built. */
export function authedClone(auth: GitHubAuth | undefined, source: string, dir: string, timeoutMs: number): void {
  // cwd が置き場でなくなったので git clone は無い親を自分で作り、起動口は無い親を見ない —— 置き場が無ければ撃たずに、起動口と同じ失敗で名指す
  // (issue #2722 / ADR 0443 決定4)
  if (!existsSync(dirname(dir))) throw missingDirectory(["clone"], dirname(dir));
  const env = auth ? auth.env(repoKey(source)) : githubChildEnv();
  const destination = networkDestination(source, env.HOME!);
  runAuthedGit({ env, boardRepo: undefined, where: dir, timeoutMs, origin: source, repo: comparedRepo(destination) }, ["clone", "--quiet", "--", destination.url, dir]);
}

/** ADR 0553 決定4: whether `source`'s `remote` answers —— the token, then an `ls-remote`. It writes no ref and no object, and the board goes on
 *  while the remote is silent. Like `clone` it runs from the board-owned HOME. A registry checkout (a string source) has only its origin. */
export async function probeRemote(auth: GitHubAuth | undefined, source: GitSource, remote: GitRemote, timeoutMs = GIT_NETWORK_TIMEOUT_MS): Promise<void> {
  const checkout = sourceCheckout(source);
  const destination = typeof source === "string" ? networkDestination(checkoutOrigin(source, "ls-remote"), source)
    : remote === HEAD_REPO_REMOTE ? landingHeadRepo(source) : workspaceNetworkDestination(source);
  if (destination === undefined) throw new Error(`\`git ls-remote\` has no declared repo to reach (in ${checkout})`);
  await auth?.ensureToken(destination.key);
  const env = auth ? auth.env(destination.key) : githubChildEnv();
  const call = { env, boardRepo: undefined, where: checkout, timeoutMs, origin: destination.source, repo: comparedRepo(destination), remote };
  const args = ["ls-remote", "--", destination.url, "HEAD"];
  try {
    await networkGitAsync(env.HOME!, authedArgs(call, args), env, timeoutMs);
  } catch (err) {
    throwNetworkFailure(call, args, err);
  }
}

/** spec #3273 text A12(N2)の、ssh の origin を ref を動かさずに直す道。 */
const SSH_OUTSIDE_GITHUB_REPAIR =
  " To declare it over https or as a local path instead, delete the workspace, point its checkout's `origin` at that value " +
  "and register it again with that value as `repo:` — the board refuses an edited `repo:` of a registered workspace.";

/** ADR 0409 決定3: the remote answered that it does not serve `sha` (`upload-pack: not our ref <sha>`) —— the one remote-side failure
 *  that reads as absent. It carries the sha the remote named; the caller compares it with the sha it asked for. */
export class RemoteLacksObjectError extends RemoteSideError {
  constructor(readonly sha: string, message: string, options: ErrorOptions & { repo?: string }) {
    super(message, options);
  }
}

/** The arguments of every network child (ADR 0339 決定1): the board's own `-c` only — the injected helper, ADR 0334's stall
 *  detection, and no auto maintenance or gc (the `--detach` child they spawn would outlive the stall bound). */
const authedArgs = ({ env, boardRepo, timeoutMs }: AuthedCall, args: string[]): string[] => [
  ...(boardRepo ? [`--git-dir=${boardRepo}`] : []),
  ...(env.GH_TOKEN ? GIT_CREDENTIAL_ARGS : []),
  ...["-c", "http.lowSpeedLimit=1", "-c", `http.lowSpeedTime=${Math.ceil(timeoutMs / 1000)}`],
  ...["-c", "maintenance.auto=false", "-c", "gc.auto=0"],
  ...args,
];

function runAuthedGit(call: AuthedCall, args: string[]): string {
  try {
    return networkGit(call.boardRepo ?? call.env.HOME!, authedArgs(call, args), call.env).toString().trim();
  } catch (err) {
    throwNetworkFailure(call, args, err);
  }
}

/** Types a network child's failure. */
function throwNetworkFailure(call: AuthedCall, args: string[], err: unknown): never {
  const { where, timeoutMs, origin, repo } = call;
  // ADR 0441 決定4: networkGit が型を付けるのは host の失敗と cwd が無い失敗だけ —— cwd が無い失敗はその型と文のまま通す。残りは remote の側の失敗
  // (ADR 0443 決定1)
  if (err instanceof GitToolError) throw err;
  const target = call.remote === HEAD_REPO_REMOTE ? ` on head repo ${repositoryLabel(origin)}` : "";
  const stderr = (err as { stderr?: Buffer | string }).stderr?.toString();
  // 理由は argv でなく stderr で言う —— argv は呼び出しごとに変わる盤面 repo の path と交渉の tip を持ち、同じ失敗を別の文にする
  const message = `\`git ${args[0]}\` failed (in ${where})${target}: ${stderr?.trim() || String(err)}`;
  // host の失敗は型のまま、文だけ網に出る git の文に包み直す —— networkGit の文は argv(盤面 repo の path、URL の資格情報)を持つ
  if (err instanceof GitOutOfSpaceError) {
    throw Object.assign(new GitOutOfSpaceError(`the host is out of space: ${message}`, { cause: err }), { code: (err as { code?: string }).code, stderr });
  }
  // `networkGitAsync` の上限 —— 転送が止まったかでなく総時間なので、止まったとは言わない
  if ((err as { code?: unknown }).code === "ETIMEDOUT") {
    throw new RemoteSideError(`\`git ${args[0]}\` got no answer within ${Math.ceil(timeoutMs / 1000)} s (in ${where})${target}`, { cause: err, repo });
  }
  // ADR 0334 決定4: 接続前の無音では curl 28 が無く、Operation too slow だけが出る。
  if (stderr?.includes("Operation too slow")) {
    throw new RemoteSideError(`\`git ${args[0]}\` stalled: no bytes for ${Math.ceil(timeoutMs / 1000)} s (in ${where})${target}`, { cause: err, repo });
  }
  // ADR 0339 決定4: GitHub はどの綴りでも https に組むので、ssh が出る出所は非 GitHub の origin の値だけ
  if (stderr?.includes("transport 'ssh' not allowed")) {
    throw new RemoteSideError(
      `\`git ${args[0]}\` failed with \`transport 'ssh' not allowed\` (in ${where}): the board reaches a remote only over https or a local path — ` +
        // ADR 0373 決定16 / spec #3273 text A12(N2): ref を動かさない直し方 —— 覚えた repo は書き換えた `repo:` を拒む(ADR 0378 決定6〜8)ので、削除と登録し直し
        `the origin \`${repositoryLabel(origin, { preserveSshUser: true })}\` is an ssh remote outside GitHub.${SSH_OUTSIDE_GITHUB_REPAIR}`,
      { cause: err, repo },
    );
  }
  // ADR 0409 決定3: 手元の git が前に付ける部分(`fatal: remote error:`)は翻訳されうるので、相手の文だけを照合する
  const lacking = stderr?.match(/upload-pack: not our ref ([0-9a-f]+)/)?.[1];
  if (lacking !== undefined) throw new RemoteLacksObjectError(lacking, message, { cause: err, repo });
  throw new RemoteSideError(message, { cause: err, repo });
}

/** The fail-closed checks on the user token file (issue #50, unchanged by ADR
 *  0093 決定4): no path configured, an unreadable or empty file, and
 *  permissions wider than 0600 all mean the board has no GitHub identity.
 *  Spelled once because two surfaces ask — `loadGitHubAuth` (which warns) and
 *  the settings screen's `loggedIn` (which must not). */
function tokenFileProblem(tokenFile: string): string | undefined {
  let mode: number;
  try {
    mode = statSync(tokenFile).mode;
  } catch {
    return `token file not readable — GitHub features off: ${tokenFile}`;
  }
  if ((mode & 0o077) !== 0) {
    return `token file must be mode 600 (is ${(mode & 0o777).toString(8)}) — GitHub features off: ${tokenFile}`;
  }
  // stat succeeding doesn't imply read access (it only needs the directory's
  // x bit — e.g. a root:root 600 file stats fine): prove the read here, or
  // the first per-call injection would crash the board instead of failing
  // closed
  let token: string;
  try {
    token = readFileSync(tokenFile, "utf8").trim();
  } catch {
    return `token file not readable — GitHub features off: ${tokenFile}`;
  }
  return token === "" ? `token file is empty — GitHub features off: ${tokenFile}` : undefined;
}

/** Whether the board is logged in to GitHub (ADR 0093 決定5): the user token
 *  file exists and passes every fail-closed check. Re-read per call, not
 *  cached from boot — `npm run github-login` writes the file while the board
 *  runs, and the settings screen has to show that without a restart. */
export function githubLoggedIn(tokenFile: string | undefined): boolean {
  return tokenFile !== undefined && tokenFileProblem(tokenFile) === undefined;
}

/** Resolves the board-config token path to a GitHubAuth, or undefined —
 *  fail-closed (issue #50), the same shape as the existing optional
 *  `deps.github`. */
export function loadGitHubAuth(
  tokenFile: string | undefined,
  brokerUrl?: string,
): GitHubAuth | undefined {
  if (!tokenFile) return undefined;
  const problem = tokenFileProblem(tokenFile);
  if (problem !== undefined) {
    console.warn(`[github-auth] ${problem}`);
    return undefined;
  }
  return new GitHubAuth(tokenFile, brokerUrl);
}
