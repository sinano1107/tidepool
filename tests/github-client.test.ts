import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { GhVersionError } from "../src/gh-cli-version.js";
import { forkPrCredentialRefusal, GhCliClient, GhProcessError, IssueGoneError, IssueRepoMismatchError, PullRequestSearchError, RunRerunRefusedError, UnknownLabelError, UnreadCommentIdError, UnreadIssueUrlError } from "../src/github.js";
import { GitHubAuth, headRepoRecordRef, RemoteSideError } from "../src/github-auth.js";
import { unwrappedReferences } from "../src/github-body.js";
import { RemoteRepositoryMismatchError } from "../src/pickup-predicates.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { registerTask, taskIssueRef } from "../src/tasks.js";
import {
  DeclaredRepoMismatchError, landingEntrance, stampTaskRecord, UnknownWorkspaceError, type WorkspaceConfig, WorkspaceRepoMismatchError, withRememberedRepoCheck,
} from "../src/workspace.js";
import {
  type BrokerAnswer,
  type FakeBroker,
  issuedToken,
  startFakeBroker,
} from "./fake-broker.js";
import { FakeGitHubClient } from "./fakes.js";
import { announceAndFoldHeadRepo, git, HUMAN_WEBUI, MATCHING_GH } from "./harness.js";
import { tempDir } from "./temp-dir.js";

let repoPath: string | undefined;
let remotePath: string | undefined;
let originalPath: string | undefined;
let savedGhToken: string | undefined;
const brokers: FakeBroker[] = [];
const GITHUB_REPO = "https://github.com/acme/widget.git";
const workspaceAt = (path: string, repo = GITHUB_REPO): WorkspaceConfig => ({ name: "widget", path, repo, head_repo: "reef-org/widget" });

beforeEach(() => {
  savedGhToken = process.env.GH_TOKEN;
  delete process.env.GH_TOKEN;
});

afterEach(async () => {
  if (savedGhToken !== undefined) {
    process.env.GH_TOKEN = savedGhToken;
  } else {
    delete process.env.GH_TOKEN;
  }
  if (originalPath !== undefined) process.env.PATH = originalPath;
  vi.unstubAllEnvs();
  for (const broker of brokers.splice(0)) await broker.close();
  repoPath = remotePath = originalPath = undefined;
});

/** ADR 0093 の user token ファイルの代役: mode 600 のファイルを実体で作り、
 *  仲介の代役を1つ立てて繋ぐ — GhCliClient は workspace が宣言する repo
 *  の installation token を各呼び出しの env に都度注入する(process.env には
 *  決して書かない)。 */
async function makeAuth(answer: BrokerAnswer | (() => BrokerAnswer) = issuedToken("installation-token")): Promise<GitHubAuth> {
  // 1つの test で2度呼ばれる(getIssue の not_found / outage)ので、共有変数でなく test 終了で消す
  const dir = await tempDir("tidepool-secrets-");
  const file = join(dir, "github-token");
  writeFileSync(file, "gho_user\n");
  chmodSync(file, 0o600);
  const broker = await startFakeBroker(() => typeof answer === "function" ? answer() : answer);
  brokers.push(broker);
  return new GitHubAuth(file, broker.url);
}

/** 版の門(ADR 0402 決定2)を一致で通す client —— 門そのものは下の describe が測る。 */
const ghClient = (auth: GitHubAuth, options: ConstructorParameters<typeof GhCliClient>[1] = {}) => new GhCliClient(auth, { ...MATCHING_GH, ...options });

/** GitHub の repo を宣言した workspace (ADR 0378 決定1). */
async function githubCheckout(): Promise<WorkspaceConfig> {
  const dir = await tempDir("tidepool-gh-checkout-");
  git(dir, "init", "-b", "main");
  git(dir, "remote", "add", "origin", "https://github.com/acme/widget.git");
  return workspaceAt(dir);
}

/** `origin`(bare)を持つ checkout をタスクブランチの上に1つ作る —— 盤面の push を
 *  実 git で測る2つのテストの共通の出発点。 */
function repoOnTaskBranch(repo: string, remote: string, file: string, message: string): void {
  git(remote, "init", "--bare", "-b", "main");
  git(repo, "init", "-b", "main");
  writeFileSync(join(repo, "README.md"), "hello\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "initial");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "origin", "main");

  git(repo, "checkout", "-b", "task/abc");
  writeFileSync(join(repo, file), "done\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", message);
}

/** Stands in for the real `gh` binary on PATH: git itself stays real (the
 *  PRD test policy), but the GitHub API side of `gh` would need real network
 *  + auth, so it's faked at the process boundary instead. */
async function fakeGh(logPath: string): Promise<string> {
  const dir = await tempDir("tidepool-fakebin-");
  const script = join(dir, "gh");
  writeFileSync(
    script,
    `#!/bin/sh\necho "$@" >> "${logPath}"\n`,
  );
  chmodSync(script, 0o755);
  return dir;
}

/** GitHub の REST の代役(ADR 0396 決定3: PR の作成は盤面が fetch で直接撃つ)。既定は作成の成功。 */
async function fakeGitHubApi(
  answer: BrokerAnswer = { status: 201, body: { html_url: "https://github.com/acme/widget/pull/42", number: 42 } },
): Promise<FakeBroker> {
  const api = await startFakeBroker(() => answer);
  brokers.push(api);
  return api;
}

// ADR 0396 決定1・4: 作成は人間の user token で REST の POST pulls だけを撃つ —— push は呼び手が先に撃つ(ADR 0243)。
// 本文は渡されたまま送る: 上限は組んだときに測った長さで守る(#4149、ADR 0396 決定5 の印は組む側が足す)
it.each([
  ["宣言した出元 repo", "Reef-Org/widget", "reef-org:task/abc"],
])("PR の作成は user token で POST pulls を1回だけ撃ち、head は%sの owner:branch にする", async (_, head_repo, head) => {
  const api = await fakeGitHubApi();
  const client = ghClient(await makeAuth(), { apiUrl: api.url });

  const result = await client.createPullRequest({
    workspace: { ...workspaceAt(await tempDir("tidepool-repo-")), head_repo },
    branch: "task/abc",
    base: "main",
    title: "ship it",
    body: "the body",
  });

  expect(result).toEqual({ url: "https://github.com/acme/widget/pull/42", number: 42 });
  expect(api.requests.map(({ method, path, bearer, body }) => ({ method, path, bearer, body }))).toEqual([{
    method: "POST",
    path: "/repos/acme/widget/pulls",
    bearer: "gho_user",
    body: { head, base: "main", title: "ship it", body: "the body", maintainer_can_modify: false },
  }]);
});

// ADR 0396 帰結 / ADR 0241 決定4: 自分の PR は作者でなく head の repo で照合する —— 他人の fork の同名 branch の PR は拾わない
it.each([
  ["宣言した出元 repo", "reef-org/widget", "reef-org", "Reef-Org/widget"],
])("自分の PR の探索は%sを head にした PR だけを拾い、open > merged > closed で1つ返す", async (_, head_repo, owner, ours) => {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  const pr = (number: number, fullName: string | null, extra: Record<string, unknown>) => ({
    number, state: "closed", merged_at: null, head: { ref: "task/abc", sha: `sha${number}`, repo: fullName && { full_name: fullName } }, ...extra,
  });
  const prs = [
    pr(1, ours, {}),
    pr(2, "stranger/widget", { state: "open" }),
    pr(3, ours, { merged_at: "2026-11-21T00:00:00Z" }),
    pr(4, null, { state: "open" }),
    pr(5, ours, { state: "open", head: { ref: "task/other", sha: "sha5", repo: { full_name: ours } } }),
  ];
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$GH_TOKEN $*" >> "${logPath}"\nprintf '%s' '${JSON.stringify(prs)}'\n`, { mode: 0o755 });
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const found = await ghClient(await makeAuth()).findPullRequestByHead({ workspace: { ...(await githubCheckout()), head_repo }, branch: "task/abc" });

  expect(found).toEqual({ number: 3, state: "MERGED", head: "sha3", headRef: { branch: "task/abc", repo: ours } });
  expect((await readFile(logPath, "utf8")).trim()).toBe(`installation-token api repos/acme/widget/pulls --method GET -f head=${owner}:task/abc -f state=all`);
});

it("自分の PR の探索は、開いている自分の PR を merged と closed より先に返す", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  const head = (sha: string) => ({ ref: "task/abc", sha, repo: { full_name: "reef-org/widget" } });
  const prs = [
    { number: 1, state: "closed", merged_at: "2026-11-21T00:00:00Z", head: head("m1") },
    { number: 2, state: "open", merged_at: null, head: head("o2"), base: { ref: "main", sha: "b2" } },
  ];
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf '%s' '${JSON.stringify(prs)}'\n`, { mode: 0o755 });
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  expect(await ghClient(await makeAuth()).findPullRequestByHead({ workspace: await githubCheckout(), branch: "task/abc" }))
    .toEqual({ number: 2, state: "OPEN", head: "o2", headRef: { branch: "task/abc", repo: "reef-org/widget" }, base: { branch: "main", sha: "b2" } });
});

// ADR 0555 決定3: 続けた根の次の PR の探索は、閉じたと知っている PR を、閉じている間だけ飛ばす
it.each([
  ["閉じたまま", { state: "closed", merged_at: null }, null],
  ["閉じたままで、知らない閉じた PR がほかに在る", { state: "closed", merged_at: null, other: true }, { number: 2, state: "CLOSED" }],
  ["開き直された", { state: "open", merged_at: null }, { number: 1, state: "OPEN" }],
  ["merge された", { state: "closed", merged_at: "2027-01-01T00:00:00Z" }, { number: 1, state: "MERGED" }],
])("自分の PR の探索に除く PR を渡せば、その PR が%sなら期待する1つを返す", async (_, { other, ...known }: { state: string; merged_at: string | null; other?: boolean }, expected) => {
  const dir = await tempDir("tidepool-fakebin-");
  const head = { ref: "task/abc", sha: "a1", repo: { full_name: "reef-org/widget" } };
  const prs = [{ number: 1, head, ...known }, ...(other ? [{ number: 2, head, state: "closed", merged_at: null }] : [])];
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf '%s' '${JSON.stringify(prs)}'\n`, { mode: 0o755 });
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const found = await ghClient(await makeAuth()).findPullRequestByHead({ workspace: await githubCheckout(), branch: "task/abc", exceptClosed: [1] });

  if (expected === null) expect(found).toBeNull();
  else expect(found).toMatchObject(expected);
});

// ADR 0396 決定2・3 / ADR 0093 決定4: user token は盤面の中の作成の要求だけに使い、gh と git の子の env に入れない。
// 作成の後の読み・merge は宣言の repo の installation token のまま —— merge の名義が bot でなくなると盤面の merge を見分けられない
it("user token は PR の作成の要求にだけ載り、gh と git の子の env に現れず、作成の後の読みと merge は installation token で撃つ", async () => {
  repoPath = await tempDir("tidepool-repo-");
  remotePath = await tempDir("tidepool-remote-");
  repoOnTaskBranch(repoPath, remotePath, "notes.txt", "WIP: task abc");
  const dir = await tempDir("tidepool-fakebin-");
  const ghEnv = join(dir, "gh-env.log");
  const gitEnv = join(dir, "git-env.log");
  const calls = join(dir, "gh-calls.log");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh\nenv >> "${ghEnv}"\necho "$GH_TOKEN $1 $2" >> "${calls}"\n` +
      `case "$1 $2" in "api "*) echo '[]';; "pr view") printf '{"state":"OPEN","headRefOid":"abc","mergedBy":null,"statusCheckRollup":[]}';; esac\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(remotePath, "hooks", "pre-receive"), `#!/bin/sh\nenv > "${gitEnv}"\n`, { mode: 0o755 });
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  const api = await fakeGitHubApi();
  const client = ghClient(await makeAuth(), { apiUrl: api.url });
  const workspace = workspaceAt(repoPath);

  (await client.preparePush({ workspace: forkAt(repoPath, remotePath), branch: "task/abc", expected: "" }))(git(repoPath, "rev-parse", "task/abc"));
  expect(await client.findPullRequestByHead({ workspace, branch: "task/abc" })).toBeNull();
  const { number } = await client.createPullRequest(createInput(workspace));
  expect((await client.readPullRequest({ workspace, number })).state).toBe("OPEN");
  expect((await client.getPullRequestState({ workspace, number })).state).toBe("OPEN");
  await client.prepareMerge({ workspace, number, issueNumber: null }).then((merge) => merge("abc"));

  expect(api.requests.map(({ bearer }) => bearer)).toEqual(["gho_user"]);
  expect((await readFile(calls, "utf8")).trim().split("\n")).toEqual([
    "installation-token api repos/acme/widget/pulls",
    "installation-token pr view",
    "installation-token pr view",
    "installation-token pr merge",
  ]);
  expect(await readFile(gitEnv, "utf8")).not.toBe("");
  expect(await readFile(ghEnv, "utf8")).not.toContain("gho_user");
  expect(await readFile(gitEnv, "utf8")).not.toContain("gho_user");
});

const createInput = (workspace: WorkspaceConfig) => ({ workspace, branch: "task/abc", base: "main", title: "t", body: "b" });

// ADR 0396 帰結: 作成の失敗は根の着地の失敗に落ちる —— 人間が読む文は status と GitHub の理由を持ち、token を持たない
it("PR の作成が断られたら、HTTP status と GitHub の理由を書き、token を書かずに投げる", async () => {
  const api = await fakeGitHubApi({
    status: 422,
    body: { message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: "not all refs are readable" }] },
  });

  await expect(ghClient(await makeAuth(), { apiUrl: api.url }).createPullRequest(createInput(await githubCheckout()))).rejects.toThrow(
    new Error("`POST pulls` on acme/widget was refused for head reef-org:task/abc (HTTP 422: Validation Failed; not all refs are readable)"),
  );
});

// ADR 0399 決定3: user token の REST の経路も、行き先(宣言の repo)を読むのと同じ同期区間で根の記録と比べ、食い違えば網に出ない
it("PR を作る根の記録の repo が今の宣言と食い違えば、PR の作成は REST を撃たずに両方を名指して投げる", async () => {
  const api = await fakeGitHubApi();
  const db = openDb(":memory:");
  const root = registerTask(db, { type: "work", title: "ship", purpose: "why", completion_criteria: "done" }, new Date(), ...HUMAN_WEBUI);
  const workspace = await githubCheckout();
  stampTaskRecord(db, root.id, workspace);
  announceAndFoldHeadRepo(db, { ...workspace, head_repo: undefined }, workspace.head_repo);
  let declared = workspace;
  const entered = landingEntrance(db, workspace, root.id, () => new Date(), () => declared);
  // 入口の後に、同じ checkout が別の repo で登録し直される
  declared = { ...workspace, repo: "https://github.com/acme/new-widget.git" };
  git(workspace.path, "remote", "set-url", "origin", declared.repo!);

  await expect(ghClient(await makeAuth(), { apiUrl: api.url }).createPullRequest(createInput(entered)))
    .rejects.toThrow(/recorded repo acme\/widget for it, but workspace widget now declares repo acme\/new-widget,/);
  expect(api.requests).toEqual([]);
});

// ADR 0330 決定2: 上限超過は到達不能 = 一時的失敗。どの呼び出しが何 ms で切れたかを書く
it("PR の作成は GitHub が返らなくても上限で、何 ms で切れたかを書いた一時的失敗として返る(ADR 0330)", async () => {
  const api = await fakeGitHubApi({ hang: true });
  const client = ghClient(await makeAuth(), { apiUrl: api.url, timeoutMs: 200 });

  const started = Date.now();
  await expect(client.createPullRequest(createInput(await githubCheckout()))).rejects.toThrow(
    new Error("`POST pulls` on acme/widget timed out after 200 ms"),
  );
  expect(Date.now() - started).toBeLessThan(2_000);
});

it("トークンは gh の子プロセス env にだけ注入され、盤面プロセスの env には載らない(ADR 0093)", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "token=$GH_TOKEN" >> "${logPath}"\n`);
  chmodSync(join(dir, "gh"), 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  repoPath = await tempDir("tidepool-repo-");
  git(repoPath, "init", "-b", "main");
  git(repoPath, "remote", "add", "origin", "https://github.com/acme/widget.git");

  await ghClient(await makeAuth()).prepareMerge({ workspace: workspaceAt(repoPath), number: 7, issueNumber: null }).then((merge) => merge("abc123"));

  // gh 側(子プロセス)が見るのは**仲介が発行した installation token**であって
  // ファイルの中身(user token)ではない。worker が丸ごと継承する側の process.env
  // には現れない — issue #50 の「worker は credential ゼロ」
  expect(await readFile(logPath, "utf8")).toContain("token=installation-token");
  expect(process.env.GH_TOKEN).toBeUndefined();
});

// ADR 0339 決定1: gh も組み立てた env で走る —— host の GH_HOST が盤面の token を別の host へ向けない
it("gh の子プロセス env は process.env の GH_HOST を運ばない", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "host=\${GH_HOST-unset}" >> "${logPath}"\n`);
  chmodSync(join(dir, "gh"), 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  vi.stubEnv("GH_HOST", "ghe.example.com");
  repoPath = await tempDir("tidepool-repo-");
  git(repoPath, "init", "-b", "main");
  git(repoPath, "remote", "add", "origin", "https://github.com/acme/widget.git");

  await ghClient(await makeAuth()).prepareMerge({ workspace: workspaceAt(repoPath), number: 7, issueNumber: null }).then((merge) => merge("abc123"));

  expect(await readFile(logPath, "utf8")).toBe("host=unset\n");
});

/** Stands in for `gh pr view --json statusCheckRollup`: prints the given JSON
 *  to stdout and exits with the given code — 実物はチェックが pending でも
 *  failing でも exit 0 で、非ゼロ終了は「読めなかった」ときだけ。 */
async function fakeGhChecks(stdout: string, exitCode: number): Promise<string> {
  const dir = await tempDir("tidepool-fakebin-");
  const script = join(dir, "gh");
  writeFileSync(script, `#!/bin/sh\nprintf '%s' '${stdout}'\nexit ${exitCode}\n`);
  chmodSync(script, 0o755);
  return dir;
}

it("readPullRequest の CI は全チェック pass で success を返す", async () => {
  const dir = await fakeGhChecks(
    '{"state":"OPEN","statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS"},{"__typename":"StatusContext","state":"SUCCESS"}]}',
    0,
  );
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const { ci: status } = await ghClient(await makeAuth()).readPullRequest({ workspace: await githubCheckout(), number: 1 });
  expect(status).toBe("success");
});

it("readPullRequest の CI は未完了のチェックが残っていれば pending を返す", async () => {
  const dir = await fakeGhChecks(
    '{"state":"OPEN","statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS"},{"status":"IN_PROGRESS","conclusion":""}]}',
    0,
  );
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const { ci: status } = await ghClient(await makeAuth()).readPullRequest({ workspace: await githubCheckout(), number: 1 });
  expect(status).toBe("pending");
});

// ADR 0227 決定1: 空の集計からは「CI が無い」と「まだ報告されていない」を区別できない —— 緑とも pending とも読まない
it("readPullRequest の CI はチェックが1つも無い PR を unreported(checks 未報告)として読む", async () => {
  const dir = await fakeGhChecks('{"state":"OPEN","statusCheckRollup":[]}', 0);
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const { ci: status } = await ghClient(await makeAuth()).readPullRequest({ workspace: await githubCheckout(), number: 1 });
  expect(status).toBe("unreported");
});

it("readPullRequest の CI は cancel されたチェックを failure として読む", async () => {
  const dir = await fakeGhChecks(
    '{"state":"OPEN","statusCheckRollup":[{"status":"COMPLETED","conclusion":"CANCELLED"}]}',
    0,
  );
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const { ci: status } = await ghClient(await makeAuth()).readPullRequest({ workspace: await githubCheckout(), number: 1 });
  expect(status).toBe("failure");
});

// ADR 0227 決定1 の fail-closed: GitHub の STALE(もう終わらない run)は緑に読まない
it("readPullRequest の CI は STALE のチェックを success と読まない", async () => {
  const dir = await fakeGhChecks('{"state":"OPEN","statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS"},{"status":"COMPLETED","conclusion":"STALE"}]}', 0);
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const { ci: status } = await ghClient(await makeAuth()).readPullRequest({ workspace: await githubCheckout(), number: 1 });
  expect(status).toBe("pending");
});

it("readPullRequest の CI は token を取れなければ(仲介に届かない)pending を返す", async () => {
  // gh 自身は緑を答える —— pending の出どころが仲介の失敗だけであることを固定する
  const dir = await fakeGhChecks(
    '{"state":"OPEN","statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS"}]}',
    0,
  );
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  repoPath = await tempDir("tidepool-repo-");
  git(repoPath, "init", "-b", "main");
  git(repoPath, "remote", "add", "origin", "https://github.com/acme/widget.git");

  const pr = await ghClient(await makeAuth({ destroy: true })).readPullRequest({
    workspace: workspaceAt(repoPath),
    number: 1,
  });
  expect(pr).toEqual({ ci: "pending", state: "unreadable", reason: expect.any(RemoteSideError) });
});

it("readPullRequest の CI は失敗したチェックがあれば failure を返す", async () => {
  const dir = await fakeGhChecks(
    '{"state":"OPEN","statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS"},{"status":"COMPLETED","conclusion":"FAILURE"}]}',
    0,
  );
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const { ci: status } = await ghClient(await makeAuth()).readPullRequest({ workspace: await githubCheckout(), number: 1 });
  expect(status).toBe("failure");
});

it("readPullRequest は gh が非ゼロ終了したら(到達不能)CI を pending、状態を unreadable と読む", async () => {
  const dir = await fakeGhChecks("", 1);
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const pr = await ghClient(await makeAuth()).readPullRequest({ workspace: await githubCheckout(), number: 1 });
  expect(pr).toEqual({ ci: "pending", state: "unreadable", reason: expect.any(RemoteSideError) });
});

// ADR 0229 決定2 / ADR 0231 決定1 / ADR 0265 決定5: 状態と head と merge した名義は CI と同じ1回の読み取りに載せる —— tick の網の呼び出しを増やさない
it("readPullRequest reads CI, state, merge author, head, base and mergeable in one GitHub call", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh\necho "$@" >> "${logPath}"\nprintf '{"headRefOid":"abc123","baseRefName":"main","baseRefOid":"abc456","mergedBy":{"is_bot":true,"login":"app/tidepool-board"},"mergeable":"UNKNOWN","state":"MERGED","statusCheckRollup":[{"name":"test","conclusion":"SUCCESS"}]}'\n`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const pr = await ghClient(await makeAuth()).readPullRequest({ workspace: await githubCheckout(), number: 7 });

  expect(pr).toEqual({
    ci: "success", state: "MERGED", head: "abc123", mergedBy: "app/tidepool-board", mergeable: "UNKNOWN", base: { branch: "main", sha: "abc456" },
    checks: [{ name: "test", verdict: "SUCCESS" }],
  });
  expect((await readFile(logPath, "utf8")).trim().split("\n")).toEqual([
    "pr view 7 --json state,mergedBy,headRefOid,baseRefName,baseRefOid,headRefName,headRepository,mergeable,statusCheckRollup -R acme/widget",
  ]);
});

type GqlActor = { __typename: string; login: string } | null;
const user = (login: string): GqlActor => ({ __typename: "User", login });
const bot = (login: string): GqlActor => ({ __typename: "Bot", login });
interface GqlComment { id: string; databaseId: number; url: string; body: string; author: GqlActor; editor: GqlActor; lastEditedAt: string | null }
const gqlComment = (databaseId: number, body: string, author: GqlActor, editor: GqlActor = null, lastEditedAt: string | null = null): GqlComment => ({
  id: `IC_${databaseId}`, databaseId, url: `https://github.com/acme/widget/issues/49#issuecomment-${databaseId}`, body, author, editor, lastEditedAt,
});

/** One page of `gh api graphql --paginate --slurp`'s issue read: the issue's fields repeat on every page, the comments are that page's. */
function gqlPage(comments: GqlComment[], over: Record<string, unknown> = {}): unknown {
  return {
    data: {
      repository: {
        issue: {
          title: "ログイン画面のバグ", body: "再現手順: ...", state: "OPEN", stateReason: null, author: user("owner"), editor: null, lastEditedAt: null,
          timelineItems: { nodes: [] }, comments: { nodes: comments }, ...over,
        },
      },
    },
  };
}

/** Stands in for `gh` at the process boundary for the issue read: `gh api graphql` prints the slurped pages, each
 *  `gh api repos/acme/widget/collaborators/<login>/permission` prints that login's role name, or fails with the given stderr.
 *  A graphql call asking for `duplicateOf` answers `duplicateRead` instead —— gh's shape on a GraphQL `errors[]` (v2.105.0
 *  pkg/cmd/api/api.go processResponse) is the body, partial data included, on stdout, `gh: <message>` on stderr and exit 1.
 *  `next` answers by the id asked about instead, for a chain of duplicates. */
async function fakeGhIssueRead(
  pages: unknown[], roles: Record<string, string | { stderr: string }> = {}, permissionDelay = 0,
  otherIssue?: { number: number; pages: unknown[] },
  duplicateRead: { stdout: string; stderr?: string; next?: Record<string, string> } = { stdout: "", stderr: "unexpected duplicateOf read" },
): Promise<string> {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  writeFileSync(join(dir, "duplicate.out"), duplicateRead.stdout);
  writeFileSync(join(dir, "duplicate.err"), duplicateRead.stderr ?? "");
  const chained = Object.entries(duplicateRead.next ?? {}).map(([id, answer]) => `*" id=${id} "*) printf '%s' '${answer}'; exit 0 ;;`).join(" ");
  const duplicate = `case " $* " in ${chained} *) ;; esac; cat "${dir}/duplicate.out"; cat "${dir}/duplicate.err" >&2; ${duplicateRead.stderr === undefined ? "" : "exit 1"}`;
  const permission = Object.entries(roles)
    .map(([login, role]) => `    "repos/acme/widget/collaborators/${login}/permission") sleep ${permissionDelay}; ${typeof role === "string" ? `echo 'permission finished' >> "${logPath}"; echo '${role}'` : `echo '${role.stderr}' >&2; exit 1`} ;;`)
    .join("\n");
  const issueRead = otherIssue
    ? `case " $* " in *" number=${otherIssue.number} "*) printf '%s' '${JSON.stringify(otherIssue.pages)}' ;; *) printf '%s' '${JSON.stringify(pages)}' ;; esac`
    : `printf '%s' '${JSON.stringify(pages)}'`;
  const graphqlRead = `case "$*" in *duplicateOf*) ${duplicate} ;; *) ${issueRead} ;; esac`;
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$*" >> "${logPath}"\ncase "$2" in\n    graphql) ${graphqlRead} ;;\n${permission}\n    *) echo "unexpected gh call: $*" >&2; exit 1 ;;\nesac\n`, { mode: 0o755 });
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  return logPath;
}

const readIssue = async (number = 49) => ghClient(await makeAuth()).getIssue({ workspace: await githubCheckout(), number, issueRepo: "acme/widget" });

// ADR 0451 決定2・5・7: 文ごとの書き手(author・最後の編集者・最後の改題の actor)と comment id、書き手ごとの repo の role name を1回の読みで返す
it("getIssue は GraphQL で全ページのコメントと各文の書き手を読み、Bot の login に [bot] を付け、App 以外の login ごとに role name を1度だけ引く", async () => {
  const logPath = await fakeGhIssueRead(
    [
      gqlPage([gqlComment(101, "追加情報です", user("owner")), gqlComment(102, "扉から", bot("tidepool-board"))], {
        editor: user("maintainer"), lastEditedAt: "2026-12-01T00:00:00Z",
        timelineItems: { nodes: [{ actor: user("renamer"), createdAt: "2026-12-01T09:30:00Z" }] },
      }),
      gqlPage([gqlComment(201, "2ページ目の補足", user("stranger"), user("maintainer"), "2026-12-02T00:00:00Z"), gqlComment(202, "消えた人", null)]),
    ],
    { owner: "admin", maintainer: "maintain", renamer: "write" },
  );

  expect(await readIssue()).toEqual({
    title: "ログイン画面のバグ",
    body: "再現手順: ...",
    author: "owner",
    editor: "maintainer",
    lastEditedAt: "2026-12-01T00:00:00Z",
    titleRenamed: { by: "renamer", at: "2026-12-01T09:30:00Z" },
    comments: [
      { id: 101, nodeId: "IC_101", url: "https://github.com/acme/widget/issues/49#issuecomment-101", body: "追加情報です", author: "owner", editor: null, lastEditedAt: null },
      { id: 102, nodeId: "IC_102", url: "https://github.com/acme/widget/issues/49#issuecomment-102", body: "扉から", author: "tidepool-board[bot]", editor: null, lastEditedAt: null },
      { id: 201, nodeId: "IC_201", url: "https://github.com/acme/widget/issues/49#issuecomment-201", body: "2ページ目の補足", author: "stranger", editor: "maintainer", lastEditedAt: "2026-12-02T00:00:00Z" },
      { id: 202, nodeId: "IC_202", url: "https://github.com/acme/widget/issues/49#issuecomment-202", body: "消えた人", author: null, editor: null, lastEditedAt: null },
    ],
    roles: { owner: "admin", maintainer: "maintain", renamer: "write" },
  });
  const log = await readFile(logPath, "utf8");
  // コメントは first:100 で切らない —— gh が $endCursor で全ページを撃ち、slurp で1つの配列に畳む
  expect(log).toMatch(/^api graphql --paginate --slurp -f query=.*comments\(first: 100, after: \$endCursor\).* -f owner=acme -f name=widget -F number=49\n/s);
  // 承認した版の印のタイトルは最後の改題(#4087): 時系列の末尾の1件と、その時刻
  expect(log).toMatch(/timelineItems\(itemTypes: \[RENAMED_TITLE_EVENT\], last: 1\) \{ nodes \{ \.\.\. on RenamedTitleEvent \{ actor \{ __typename login \} createdAt \} \} \}/);
  const calls = log.split("\n");
  expect(calls.filter((call) => call.includes("/permission")).sort()).toEqual(
    ["maintainer", "owner", "renamer"].map((login) => `api repos/acme/widget/collaborators/${login}/permission --jq .role_name`),
  );
});

it("改題されていない issue のタイトルには改題の actor が無い", async () => {
  await fakeGhIssueRead([gqlPage([])], { owner: "admin" });

  expect(await readIssue()).not.toHaveProperty("titleRenamed");
});

// ADR 0451 決定7: GitHub が user を知らない login(読みの間に消えた account)は書き手にならないだけで、読みの失敗ではない
it("権限の読みが「is not a user」の 404 なら、その login の role を null にして読みを続ける", async () => {
  await fakeGhIssueRead([gqlPage([gqlComment(101, "去った人", user("gone"))])], {
    owner: "admin",
    gone: { stderr: "gh: gone is not a user (HTTP 404)" },
  });

  expect((await readIssue()).roles).toEqual({ owner: "admin", gone: null });
});

// ADR 0451 決定7: 権限の読みの失敗は issue の読みの失敗 —— 全員を信頼しない側に倒した issue を返さない
it.each([
  ["GitHub に届かない", "error connecting to api.github.com"],
  ["repo が見えない 404", "gh: Not Found (HTTP 404)"],
])("権限の読みが%s失敗なら、getIssue は issue を返さず型の無い一時的失敗で投げる", async (_, stderr) => {
  await fakeGhIssueRead([gqlPage([gqlComment(101, "補足", user("colleague"))])], { owner: "admin", colleague: { stderr } });

  const err = await readIssue().then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(Error);
  expect(err).not.toBeInstanceOf(IssueGoneError);
});

// 閉じた issue は権限を読む前に死んでいる —— 親の文面の読み(getIssueWithState)だけが閉じた issue の権限を読む
it("getIssue は close 済み issue に対して権限を読まずに IssueGoneError(closed) を投げる(issue #49 設計点5: 確定的失敗)", async () => {
  const logPath = await fakeGhIssueRead([gqlPage([], { state: "CLOSED" })], { owner: "admin" });

  const err = await readIssue().then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(IssueGoneError);
  expect((err as IssueGoneError).reason).toBe("closed");
  expect(await readFile(logPath, "utf8")).not.toContain("/permission");
});

// 重なった読み(表示・pickup・同じ親を読む子)は login ごとの権限の読みを1本に束ねる —— 保持はしないので、後の読みはその時点で読み直す
it("重なった issue の読みは login ごとの権限の読みを共有し、読み終えた後の読みは引き直す", async () => {
  const logPath = await fakeGhIssueRead([gqlPage([gqlComment(101, "補足", user("colleague"))])], { owner: "admin", colleague: "write" }, 1);
  const client = ghClient(await makeAuth());
  const workspace = await githubCheckout();
  const read = () => client.getIssue({ workspace, number: 49, issueRepo: "acme/widget" });
  const permissionCalls = async () => (await readFile(logPath, "utf8")).split("\n").filter((call) => call.includes("/permission")).length;

  const [first, second] = await Promise.all([read(), read()]);
  expect(first.roles).toEqual({ owner: "admin", colleague: "write" });
  expect(second.roles).toEqual(first.roles);
  expect(await permissionCalls()).toBe(2);

  await read();
  expect(await permissionCalls()).toBe(4);
});

it("同じ client の issue 閲覧が重なっても、同時に走る権限の問い合わせは4件まで", async () => {
  const first = Array.from({ length: 6 }, (_, i) => `first-${i}`);
  const second = Array.from({ length: 6 }, (_, i) => `second-${i}`);
  const pages = (writers: string[]) => [gqlPage(writers.map((login, i) => gqlComment(i + 1, "comment", user(login))), { author: user(writers[0]!) })];
  const logPath = await fakeGhIssueRead(pages(first), Object.fromEntries([...first, ...second].map((login) => [login, "write"])), 0.3,
    { number: 50, pages: pages(second) });
  const client = ghClient(await makeAuth());
  const workspace = await githubCheckout();
  const [a, b] = await Promise.all([49, 50].map((number) => client.viewIssue({ workspace, number, issueRepo: "acme/widget" })));
  expect(Object.keys(a!.roles).sort()).toEqual(first);
  expect(Object.keys(b!.roles).sort()).toEqual(second);

  let active = 0;
  let peak = 0;
  for (const line of (await readFile(logPath, "utf8")).split("\n")) {
    if (line.endsWith("/permission --jq .role_name")) peak = Math.max(peak, ++active);
    if (line === "permission finished") active--;
  }
  expect(active).toBe(0);
  expect(peak).toBeLessThanOrEqual(4);
});

it("getIssueWithState は closed の親の文と書き手と権限と状態を返す(ADR 0321)", async () => {
  await fakeGhIssueRead([gqlPage([gqlComment(101, "final comment", user("owner"))], { title: "closed parent", body: "original request", state: "CLOSED" })], { owner: "admin" });

  expect(await ghClient(await makeAuth()).getIssueWithState({ workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" })).toMatchObject({
    title: "closed parent", body: "original request", comments: [{ id: 101, body: "final comment" }], roles: { owner: "admin" }, state: "closed",
  });
});

/** Stands in for a failing `gh api graphql`: writes the given stderr and
 *  exits 1, the process-boundary shape of both a not-found issue and an
 *  outage — the classifier has only this surface to tell them apart. */
async function fakeGhGraphqlFailure(stderr: string): Promise<string> {
  const dir = await tempDir("tidepool-fakebin-");
  const script = join(dir, "gh");
  writeFileSync(script, `#!/bin/sh\necho "${stderr}" >&2\nexit 1\n`);
  chmodSync(script, 0o755);
  return dir;
}

// stderr は `gh api graphql` の実測(2026-12-03)。`gh issue view` のときと同じく「could not resolve」は repo のものも not_found に数える
it.each([
  ["存在しない issue", "gh: Could not resolve to an Issue with the number of 9999.", "not_found"],
  ["ネットワーク断", "error connecting to api.github.com", undefined],
  ["解決できない repo", "gh: Could not resolve to a Repository with the name acme/widget.", "not_found"],
])("getIssue は%sの失敗を %s に分類する(issue #49 設計点5)", async (_, stderr, reason) => {
  const dir = await fakeGhGraphqlFailure(stderr);
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const err = await readIssue(9999).then(() => null, (e: unknown) => e);
  if (reason === undefined) {
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(IssueGoneError);
  } else {
    expect(err).toBeInstanceOf(IssueGoneError);
    expect((err as IssueGoneError).reason).toBe(reason);
  }
});
// ADR 0430 決定2: issue の読みは、運ぶ記録の repo が宛先でなければ gh を撃たない —— 旧い repo から読み直しもしない
it("getIssue は、運ぶ記録の repo が宛先と違えば gh を撃たずに IssueRepoMismatchError で拒む", async () => {
  const logPath = join(await tempDir("tidepool-gh-log-"), "invocations");
  originalPath = process.env.PATH;
  process.env.PATH = `${await fakeGh(logPath)}:${originalPath}`;

  await expect(ghClient(await makeAuth()).getIssue({ workspace: await githubCheckout(), number: 49, issueRepo: "acme/old" })).rejects.toBeInstanceOf(IssueRepoMismatchError);
  await expect(readFile(logPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});

// ADR 0430 決定2 / ADR 0378 決定7: 記録との比較は token の await を越えて gh を撃つ同期区間でも効く —— 宣言は production の resolver と
// 同じく `withRememberedRepoCheck` が引き直す。同じ checkout の origin を向け直した登録し直しは、宣言の検査を通って記録で拒まれる
it("token を待つ間に名前が同じ checkout のまま別の repo で登録し直されると、記録と比べた issue の読みは gh を撃たずに拒む", async () => {
  const logPath = join(await tempDir("tidepool-gh-log-"), "invocations");
  originalPath = process.env.PATH;
  process.env.PATH = `${await fakeGh(logPath)}:${originalPath}`;
  const db = openDb(":memory:");
  const { head_repo: _noFork, ...checkout } = await githubCheckout();
  const registry: { current: WorkspaceConfig } = { current: checkout };
  const workspace = withRememberedRepoCheck(db, registry.current, () => new Date(0), () => registry.current);
  const task = registerTask(db, { type: "work", workspace: "widget", github_issue_number: 49, issue_repo: "acme/widget" }, new Date(0), ...HUMAN_WEBUI);
  const ref = taskIssueRef(db, task.id, 49, workspace);
  if (ref instanceof IssueRepoMismatchError) throw ref;
  const auth = await makeAuth(() => {
    const elsewhere = "https://github.com/acme/elsewhere.git";
    git(registry.current.path, "remote", "set-url", "origin", elsewhere);
    registry.current = { ...registry.current, repo: elsewhere };
    return issuedToken("installation-token");
  });

  await expect(ghClient(auth).getIssue(ref)).rejects.toBeInstanceOf(IssueRepoMismatchError);
  await expect(readFile(logPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});

it("listIssues は gh issue list --state open --limit 100 --json number,title を呼び、結果を返す(issue #67)", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh\necho "$@" >> "${logPath}"\nprintf '%s' '${JSON.stringify([
      { number: 12, title: "ログイン画面のバグ" },
      { number: 7, title: "テストを直す" },
    ])}'\n`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const issues = await ghClient(await makeAuth()).listIssues({ workspace: await githubCheckout() });

  expect(issues).toEqual([
    { number: 12, title: "ログイン画面のバグ" },
    { number: 7, title: "テストを直す" },
  ]);
  const invocations = await readFile(logPath, "utf8");
  expect(invocations).toContain("issue list --state open --limit 100 --json number,title");
});

/** `gh` の代役: 呼ばれた引数を log に書き、`stdout` をそのまま返す。 */
async function fakeGhAnswering(stdout: string): Promise<{ dir: string; logPath: string }> {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  const answer = join(dir, "answer.json");
  writeFileSync(answer, stdout);
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$@" >> "${logPath}"\ncat "${answer}"\n`);
  chmodSync(join(dir, "gh"), 0o755);
  return { dir, logPath };
}

// ADR 0450 決定1: 一覧の verb は gh issue list の flag をそのまま渡し、宣言の repo に -R で撃つ
// #4828: close の理由は completed / not_planned / duplicate の3語 —— open(REOPENED を含む)と理由の無い closed は null
it("searchIssues は search / state / limit を gh issue list の flag で渡し、番号・題・状態・close の理由・URL を返す", async () => {
  const row = (number: number, state: string, stateReason: string) => ({ number, title: `bug ${number}`, state, stateReason, url: `https://github.com/acme/widget/issues/${number}` });
  const { dir, logPath } = await fakeGhAnswering(JSON.stringify([
    row(12, "OPEN", ""), row(11, "OPEN", "REOPENED"), row(10, "CLOSED", "COMPLETED"), row(9, "CLOSED", "NOT_PLANNED"), row(8, "CLOSED", "DUPLICATE"), row(7, "CLOSED", ""),
  ]));
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const issues = await ghClient(await makeAuth()).searchIssues({ workspace: await githubCheckout() }, { search: "parser in:title", state: "all", limit: 5 });

  expect(issues.map(({ number, state, stateReason }) => [number, state, stateReason])).toEqual([
    [12, "open", null], [11, "open", null], [10, "closed", "completed"], [9, "closed", "not_planned"], [8, "closed", "duplicate"], [7, "closed", null],
  ]);
  expect(issues[0]).toEqual({ number: 12, title: "bug 12", state: "open", stateReason: null, url: "https://github.com/acme/widget/issues/12" });
  expect((await readFile(logPath, "utf8")).trim()).toBe("issue list --search parser in:title --state all --limit 5 --json number,title,state,stateReason,url -R acme/widget");
});

// gh v2.105.0 の pkg/cmd/issue/list/http.go: PR の検索語は要求を送る前に断る
it("searchIssues は gh が PR の検索語を断った失敗を型で投げ、それ以外の失敗は型を付けない", async () => {
  await fakeGhWrite({ stderr: "cannot use pull request search qualifiers with \\`gh issue list\\`; use \\`gh pr list\\` instead" }, { readsStdin: false });
  await expect(ghClient(await makeAuth()).searchIssues({ workspace: await githubCheckout() }, { search: "is:pr 5058" })).rejects.toBeInstanceOf(PullRequestSearchError);

  await fakeGhWrite({ stderr: "error connecting to api.github.com" }, { readsStdin: false });
  const down = await ghClient(await makeAuth()).searchIssues({ workspace: await githubCheckout() }, { search: "5058" }).catch((e: unknown) => e);
  expect(down).toBeInstanceOf(Error);
  expect(down).not.toBeInstanceOf(PullRequestSearchError);
});

it("viewIssue は closed の issue とコメントの node id を返し、信頼の判定に要る編集者と権限も読む", async () => {
  await fakeGhIssueRead(
    [gqlPage([
      { ...gqlComment(1, "edited info", user("bob"), user("alice"), "2026-12-02T04:18:21Z"), id: "IC_kwDOTO6Dts8AAAABtS--fA" },
    ], { title: "parser bug", body: "steps", state: "CLOSED", url: "https://github.com/acme/widget/issues/49", author: user("alice") })],
    { alice: "write" },
  );

  expect(await ghClient(await makeAuth()).viewIssue({ workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" })).toMatchObject({
    number: 49,
    title: "parser bug",
    state: "closed",
    stateReason: null,
    duplicateOf: null,
    url: "https://github.com/acme/widget/issues/49",
    author: "alice",
    body: "steps",
    roles: { alice: "write" },
    comments: [{ id: 1, nodeId: "IC_kwDOTO6Dts8AAAABtS--fA", author: "bob", editor: "alice", body: "edited info" }],
  });
});

const waitingOn = async (nodes: unknown[], blockedBy: number, target?: unknown) => {
  const issue = { id: "SELF", state: "OPEN", issueDependenciesSummary: { blockedBy }, blockedBy: { nodes } };
  await fakeGhIssueRead([{ data: { repository: { issue } } }], {}, 0, undefined, { stdout: JSON.stringify({ data: { node: { duplicateOf: target } } }) });
  return ghClient(await makeAuth()).waitingOn({ workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" });
};

it("依存は開いた相手と一覧に出ない開いた相手を数え、閉じた相手は成果を運ぶために閉じた時刻を返す", async () => {
  expect(await waitingOn([
    { state: "OPEN", number: 1, repository: { nameWithOwner: "acme/other" } },
    { state: "CLOSED", stateReason: "NOT_PLANNED" },
    { state: "CLOSED", stateReason: "COMPLETED", number: 3, repository: { nameWithOwner: "acme/widget" }, closedAt: "2026-12-26T01:00:00Z" },
  ], 3)).toEqual([{ kind: "issue", repo: "acme/other", number: 1 }, { kind: "issue", repo: "acme/widget", number: 3, closedAt: "2026-12-26T01:00:00Z" }, { kind: "unreadable" }, { kind: "unreadable" }]);
});

it("依存は重複の指す開いた相手を待ち、重複の輪は読めない相手として待つ", async () => {
  const duplicate = { id: "A", state: "CLOSED", stateReason: "DUPLICATE" };
  const target = { id: "B", state: "OPEN", number: 2, repository: { nameWithOwner: "acme/widget" } };
  expect(await waitingOn([duplicate], 0, target)).toEqual([{ kind: "issue", repo: "acme/widget", number: 2 }]);
  expect(await waitingOn([duplicate], 0, duplicate)).toEqual([{ kind: "unreadable" }]);
  expect(await waitingOn([duplicate], 0, { state: "CLOSED", stateReason: "COMPLETED" })).toEqual([]);
});

// #5698: 残りの作業は待つ側が持つ。落とさずに閉じた時刻を返すのは、先に着地した分を始まった task へ運ぶため(ADR 0528 決定2・3)
it("待つ issue 自身の duplicate として閉じた相手は、何段たどって自分に着いても、その相手が閉じた時に済んだ依存になり、ほかの開いた相手は待ち続ける", async () => {
  const repository = { nameWithOwner: "acme/widget" };
  const duplicate = (id: string, number: number, closedAt: string) => ({ id, number, repository, state: "CLOSED", stateReason: "DUPLICATE", closedAt });
  const answer = (duplicateOf: unknown) => JSON.stringify({ data: { node: { duplicateOf } } });
  const self = { id: "SELF", number: 49, repository, state: "OPEN" };
  const issue = {
    id: "SELF", state: "OPEN", issueDependenciesSummary: { blockedBy: 1 },
    blockedBy: { nodes: [duplicate("B", 2, "2026-12-30T02:00:00Z"), duplicate("C", 3, "2026-12-30T03:00:00Z"), { id: "E", number: 5, repository, state: "OPEN" }] },
  };
  await fakeGhIssueRead([{ data: { repository: { issue } } }], {}, 0, undefined, {
    stdout: "", next: { B: answer(self), C: answer(duplicate("D", 4, "2026-12-30T04:00:00Z")), D: answer(self) },
  });

  expect(await ghClient(await makeAuth()).waitingOn({ workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" })).toEqual([
    { kind: "issue", repo: "acme/widget", number: 2, closedAt: "2026-12-30T02:00:00Z" },
    { kind: "issue", repo: "acme/widget", number: 3, closedAt: "2026-12-30T03:00:00Z" },
    { kind: "issue", repo: "acme/widget", number: 5 },
  ]);
});

it("自分が閉じた issue の依存の読みは、本文の読みと同じ閉じた issue の失敗になる", async () => {
  const issue = { state: "CLOSED", issueDependenciesSummary: { blockedBy: 1 }, blockedBy: { nodes: [] } };
  await fakeGhIssueRead([{ data: { repository: { issue } } }]);
  const read = ghClient(await makeAuth()).waitingOn({ workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" });

  await expect(read).rejects.toMatchObject({ name: "IssueGoneError", reason: "closed" });
});

it("依存の重複の指す先だけが読めないときは待ち、GitHub の障害は投げる", async () => {
  const issue = {
    id: "SELF",
    state: "OPEN",
    issueDependenciesSummary: { blockedBy: 0 },
    blockedBy: { nodes: [{ id: "A", state: "CLOSED", stateReason: "DUPLICATE" }] },
  };
  const read = async (type: string) => {
    const stdout = JSON.stringify({ data: { node: { duplicateOf: null } }, errors: [{ type, path: ["node", "duplicateOf"] }] });
    await fakeGhIssueRead([{ data: { repository: { issue } } }], {}, 0, undefined, { stdout, stderr: "gh: target unavailable" });
    return ghClient(await makeAuth()).waitingOn({ workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" });
  };
  await expect(read("FORBIDDEN")).resolves.toEqual([{ kind: "unreadable" }]);
  await expect(read("INTERNAL")).rejects.toThrow("target unavailable");
});

const viewIssue49 = async () => ghClient(await makeAuth()).viewIssue({ workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" });
const duplicateOfAnswer = (duplicateOf: { url: string } | null) => JSON.stringify({ data: { repository: { issue: { duplicateOf } } } });
const graphqlCalls = async (logPath: string) => (await readFile(logPath, "utf8")).split("\n").filter((call) => call.startsWith("api graphql"));

// #4828: duplicate の指す先は duplicate で閉じた issue だけ読む —— 指す先は別の repo の issue でありうるので URL で返す
it("viewIssue は duplicate で閉じた issue の close の理由と指す先の URL を返し、指す先を問う query は number で引く", async () => {
  const logPath = await fakeGhIssueRead([gqlPage([], { state: "CLOSED", stateReason: "DUPLICATE" })], { owner: "admin" }, 0, undefined,
    { stdout: duplicateOfAnswer({ url: "https://github.com/other/repo/issues/7" }) });

  expect(await viewIssue49()).toMatchObject({ state: "closed", stateReason: "duplicate", duplicateOf: "https://github.com/other/repo/issues/7" });
  expect(await graphqlCalls(logPath)).toHaveLength(2);
  expect(await readFile(logPath, "utf8")).toMatch(/\napi graphql -f query=.*duplicateOf \{ url \}.* -f owner=acme -f name=widget -F number=49\n/s);
});

it.each([
  ["open(REOPENED)の issue", { state: "OPEN", stateReason: "REOPENED" }, null],
  ["duplicate でなく閉じた issue", { state: "CLOSED", stateReason: "COMPLETED" }, "completed"],
] as const)("viewIssue は%sで指す先を null にし、それを問わない", async (_, over, stateReason) => {
  const logPath = await fakeGhIssueRead([gqlPage([], over)], { owner: "admin" });

  expect(await viewIssue49()).toMatchObject({ stateReason, duplicateOf: null });
  expect(await graphqlCalls(logPath)).toHaveLength(1);
});

it("viewIssue は指す先を結ばずに duplicate で閉じた issue の指す先を null にする", async () => {
  await fakeGhIssueRead([gqlPage([], { state: "CLOSED", stateReason: "DUPLICATE" })], { owner: "admin" }, 0, undefined, { stdout: duplicateOfAnswer(null) });

  expect(await viewIssue49()).toMatchObject({ stateReason: "duplicate", duplicateOf: null });
});

// #4828: 盤面の token から見えない指す先は GraphQL の errors[] で答えられ、gh は部分のデータを stdout に出して exit 1 する。stderr の文言は未実測 ——
// issue の読みの not_found の判定が読む「could not resolve」を置き、それでも issue を消えたものにしないことを見る
const unreadableTarget = {
  stdout: JSON.stringify({
    data: { repository: { issue: { duplicateOf: null } } },
    errors: [{ type: "NOT_FOUND", path: ["repository", "issue", "duplicateOf"], message: "Could not resolve to a node with the global id of I_hidden" }],
  }),
  stderr: "gh: Could not resolve to a node with the global id of I_hidden",
};

it("指す先が読めない duplicate でも、viewIssue は失敗せず指す先を null にし、pickup と scheduler の読みは指す先を問わない", async () => {
  const logPath = await fakeGhIssueRead([gqlPage([], { state: "CLOSED", stateReason: "DUPLICATE" })], { owner: "admin" }, 0, undefined, unreadableTarget);
  const client = ghClient(await makeAuth());
  const ref = { workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" };

  expect(await client.viewIssue(ref)).toMatchObject({ stateReason: "duplicate", duplicateOf: null });
  expect(await client.getIssueWithState(ref)).toMatchObject({ state: "closed" });
  const gone = await client.getIssue(ref).then(() => null, (e: unknown) => e);
  expect(gone).toBeInstanceOf(IssueGoneError);
  expect((gone as IssueGoneError).reason).toBe("closed");
  expect((await readFile(logPath, "utf8")).match(/duplicateOf/g)).toHaveLength(1);
});

it("指す先の読みが issue のデータ無しに失敗すれば(ネットワーク断)、viewIssue は指す先を null にせず型の無い失敗で投げる", async () => {
  await fakeGhIssueRead([gqlPage([], { state: "CLOSED", stateReason: "DUPLICATE" })], { owner: "admin" }, 0, undefined,
    { stdout: "", stderr: "error connecting to api.github.com" });

  const err = await viewIssue49().then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(Error);
  expect(err).not.toBeInstanceOf(IssueGoneError);
});

// ADR 0231 決定1: merge は CI を読んだ head に固定する —— head を渡さない merge の経路は無い。
// ADR 0462 決定4: 文は盤面が記録から書き、番号は盤面自身の検査に当たらないように包む
it.each([
  ["with an issue", 5058, "Merged by the tidepool board.\nIssue: `#5058`"],
  ["without an issue", null, "Merged by the tidepool board."],
])("prepareMerge passes the checked head and board-written merge commit text to gh for a root %s", async (_, issueNumber, body) => {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf '%s\\0' "$@" >> "${logPath}"\n`);
  chmodSync(join(dir, "gh"), 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  await ghClient(await makeAuth()).prepareMerge({ workspace: await githubCheckout(), number: 5376, issueNumber }).then((merge) => merge("abc123"));

  const args = (await readFile(logPath, "utf8")).split("\0").slice(0, -1);
  const subject = "Land Tidepool work (PR `#5376`)";
  expect(args).toEqual([
    "pr", "merge", "5376", "--merge", "--subject", subject, "--body", body,
    "--match-head-commit", "abc123", "-R", "acme/widget",
  ]);
  expect(unwrappedReferences(`${subject}\n\n${body}`)).toEqual([]);
});

// ADR 0330 決定1・4: prepareMerge が返す関数は await を挟まずに宛先を確かめて gh を撃つ —— 呼び手の門が gh の起動と隣り合う
it("prepareMerge が返った後に宛先が変われば、返した関数は gh を撃たずに拒む", async () => {
  const logPath = join(await tempDir("tidepool-gh-log-"), "invocations");
  originalPath = process.env.PATH;
  process.env.PATH = `${await fakeGh(logPath)}:${originalPath}`;
  const workspace = await githubCheckout();
  const merge = await ghClient(await makeAuth()).prepareMerge({ workspace, number: 7, issueNumber: null });

  workspace.repo = "https://github.com/acme/elsewhere.git";

  await expect(merge("abc123")).rejects.toThrow("workspace widget's GitHub destination changed while acquiring its token");
  await expect(readFile(logPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});

// ADR 0545 決定4
it.each<[string, string, string, { timeoutMs?: number }, unknown]>([
  ["非零の終了", "echo 'not mergeable' >&2; exit 1", "abc123", {}, expect.stringMatching(/^Command failed: gh pr merge 7 [\s\S]*not mergeable/)],
  // the timeout's message is stated by the `unansweredCalls` test below
  ["時間切れ", "exec sleep 5", "abc123", { timeoutMs: 200 }, expect.any(String)],
  ["OS が断った起動", "exit 0", "a".repeat(2_000_000), {}, "spawn E2BIG"],
])("prepareMerge が返した関数は、gh の%sを、gh の子プロセスの失敗として返す", async (_, script, head, options, message) => {
  const dir = await tempDir("tidepool-fakebin-");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  const merge = await ghClient(await makeAuth(), options).prepareMerge({ workspace: await githubCheckout(), number: 7, issueNumber: null });

  const failure = await Promise.resolve().then(() => merge(head)).catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(GhProcessError);
  expect((failure as Error).message).toEqual(message);
});

it("prepareMerge が返した関数は、gh を起動する前の宛先の確認の失敗を、gh の子プロセスの失敗にしない", async () => {
  const workspace = await githubCheckout();
  const merge = await ghClient(await makeAuth()).prepareMerge({ workspace, number: 7, issueNumber: null });
  const bug = new TypeError("a board bug");

  workspace.checkRememberedRepo = () => { throw bug; };

  await expect(merge("abc123")).rejects.toBe(bug);
});

it("prepareMerge が返した関数は、呼んだ同期区間のうちに gh を撃つ", async () => {
  const firstLog = join(await tempDir("tidepool-gh-log-"), "invocations");
  const laterLog = join(await tempDir("tidepool-gh-log-"), "invocations");
  originalPath = process.env.PATH;
  process.env.PATH = `${await fakeGh(firstLog)}:${originalPath}`;
  const laterPath = `${await fakeGh(laterLog)}:${originalPath}`;
  const workspace = await githubCheckout();
  const merge = await ghClient(await makeAuth()).prepareMerge({ workspace, number: 7, issueNumber: null });

  const merging = merge("abc123");
  // microtask を進める前に、gh が読むもの(宛先と子の env の PATH)を変える —— 起動が後ろへずれれば変えた方を読む
  workspace.repo = "https://github.com/acme/elsewhere.git";
  process.env.PATH = laterPath;
  await merging;

  expect((await readFile(firstLog, "utf8")).trim()).toBe("pr merge 7 --merge --subject Land Tidepool work (PR `#7`) --body Merged by the tidepool board. --match-head-commit abc123 -R acme/widget");
  await expect(readFile(laterLog, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});

// ADR 0265 決定5: merge した名義は状態と同じ1回の読み取りで読む。7 の綴りは App が merge した PR の実測(#2079)。
// ADR 0376 決定1: 収束が push の前に確かめる head も同じ読み取りで読む。ADR 0482 決定9: 保護ブランチとの conflict(`mergeable`)も同じ読み取りで読む
// ADR 0516 決定1: CI 修理子が読む check の一覧も、conflict の走査と同じ読み取りで読む。決定7: Actions の check は詳細の URL からログを読む run を持つ
it("getPullRequestState reads state, merge author, head, base, mergeable and checks in one GitHub call", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh\necho "$@" >> "${logPath}"\ncase "$3" in 7) printf '{"headRefOid":"abc7","mergedBy":{"is_bot":true,"login":"app/tidepool-board"},"state":"MERGED"}';; 8) printf '{"headRefOid":"abc8","mergedBy":null,"state":"CLOSED"}';; *) printf '{"headRefOid":"abc9","headRefName":"task/abc","headRepository":{"nameWithOwner":"old-fork/widget"},"baseRefName":"main","baseRefOid":"base9","mergedBy":null,"mergeable":"CONFLICTING","state":"OPEN","statusCheckRollup":[{"__typename":"CheckRun","name":"test (ubuntu)","status":"COMPLETED","conclusion":"FAILURE","detailsUrl":"https://github.com/acme/widget/actions/runs/50713129320/job/156600000001"},{"__typename":"CheckRun","name":"test (macos)","status":"IN_PROGRESS","conclusion":""},{"__typename":"StatusContext","context":"ci/legacy","state":"SUCCESS"}]}';; esac\n`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const client = ghClient(await makeAuth());
  expect(await client.getPullRequestState({ workspace: await githubCheckout(), number: 7 })).toEqual({ state: "MERGED", mergedBy: "app/tidepool-board", head: "abc7" });
  expect(await client.getPullRequestState({ workspace: await githubCheckout(), number: 8 })).toEqual({ state: "CLOSED", mergedBy: null, head: "abc8" });
  expect(await client.getPullRequestState({ workspace: await githubCheckout(), number: 9 })).toEqual({
    state: "OPEN", mergedBy: null, head: "abc9", mergeable: "CONFLICTING", headRef: { branch: "task/abc", repo: "old-fork/widget" }, base: { branch: "main", sha: "base9" },
    checks: [
      { name: "test (ubuntu)", verdict: "FAILURE", runId: "50713129320", jobId: "156600000001" }, { name: "test (macos)", verdict: null }, { name: "ci/legacy", verdict: "SUCCESS" },
    ],
  });

  const invocations = await readFile(logPath, "utf8");
  expect(invocations.trim().split("\n")).toEqual([7, 8, 9].map((n) => `pr view ${n} --json state,mergedBy,headRefOid,baseRefName,baseRefOid,headRefName,headRepository,mergeable,statusCheckRollup -R acme/widget`));
});

// ADR 0516 決定7: 失敗したジョブのログは盤面の身元で、宣言の repo の run から読む
it("readFailedJobLogs は gh run view <run> --log-failed を宣言の repo に撃ち、ログをそのまま返す", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf '%s\\n' "$@" >> "${logPath}"\nprintf 'check\\tRun npm run lint\\t2026-12-12T15:01:08.9004105Z Found 1 error.\\n'\n`);
  chmodSync(join(dir, "gh"), 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const log = await ghClient(await makeAuth()).readFailedJobLogs({ workspace: await githubCheckout() }, "50713129320");

  expect(log).toBe("check\tRun npm run lint\t2026-12-12T15:01:08.9004105Z Found 1 error.\n");
  expect((await readFile(logPath, "utf8")).trim().split("\n")).toEqual(["run", "view", "50713129320", "--log-failed", "-R", "acme/widget"]);
});

// ADR 0516 決定4: 失敗したジョブだけの再実行は、盤面の身元で宣言の repo の run に撃つ
it("rerunFailedJobs は gh run rerun <run> --failed を宣言の repo に撃つ", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf '%s\\n' "$@" >> "${logPath}"\n`, { mode: 0o755 });
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  await ghClient(await makeAuth()).rerunFailedJobs({ workspace: await githubCheckout() }, "50767360381");

  expect((await readFile(logPath, "utf8")).trim().split("\n")).toEqual(["run", "rerun", "50767360381", "--failed", "-R", "acme/widget"]);
});

// ADR 0535 決定3: 断られた再実行は、頼み直しても緑にならないと数える。届かなかった・回数の制限・ほかの誰かの再実行の最中は、次の回に撃ち直す
it.each([
  ["run 5 cannot be rerun; Resource not accessible by integration", true],
  ["failed to get run: HTTP 404: Not Found (https://api.github.com/repos/acme/widget/actions/runs/5)", true],
  ["run 5 cannot be rerun; You have exceeded a secondary rate limit", false],
  ["run 5 cannot be rerun; This workflow is already running", false],
  ["failed to rerun: HTTP 502: Bad Gateway (https://api.github.com/repos/acme/widget/actions/runs/5/rerun-failed-jobs)", false],
])("rerunFailedJobs は gh の答え「%s」を断られたと読むか —— %s", async (stderr, refused) => {
  const dir = await tempDir("tidepool-fakebin-");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "${stderr}" >&2\nexit 1\n`, { mode: 0o755 });
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const failure: unknown = await ghClient(await makeAuth()).rerunFailedJobs({ workspace: await githubCheckout() }, "5").catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(Error);
  expect(failure instanceof RunRerunRefusedError).toBe(refused);
});

it("readRunAttempt は宣言の repo の run の run_attempt を gh api で読み、数でない答えは投げる", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf '%s\\n' "$@" >> "${logPath}"\ncase "$2" in */5) echo 2;; *) echo null;; esac\n`, { mode: 0o755 });
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  const client = ghClient(await makeAuth());

  expect(await client.readRunAttempt({ workspace: await githubCheckout() }, "5")).toBe(2);
  expect((await readFile(logPath, "utf8")).trim().split("\n")).toEqual(["api", "repos/acme/widget/actions/runs/5", "--jq", ".run_attempt"]);
  await expect(client.readRunAttempt({ workspace: await githubCheckout() }, "6")).rejects.toThrow("returned no attempt: null");
});

// ADR 0535 決定3: GitHub にもう無い run は、再実行もできない
it.each([
  ["gh: Not Found (HTTP 404)", true],
  ["gh: Bad Gateway (HTTP 502)", false],
])("readRunAttempt は gh の答え「%s」を断られたと読むか —— %s", async (stderr, refused) => {
  const dir = await tempDir("tidepool-fakebin-");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "${stderr}" >&2\nexit 1\n`, { mode: 0o755 });
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const failure: unknown = await ghClient(await makeAuth()).readRunAttempt({ workspace: await githubCheckout() }, "5").catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(Error);
  expect(failure instanceof RunRerunRefusedError).toBe(refused);
});

// ADR 0516 決定3: 落ちた run が試した merge ref の base は、ジョブのログの checkout の行にだけある(#4917 の実測)
it("readJobLog は gh run view --job <job> --log を宣言の repo に撃ち、ログをそのまま返す", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf '%s\\n' "$@" >> "${logPath}"\nprintf 'check\\tRun actions/checkout@v7\\t2026-12-21T02:17:01.3023041Z HEAD is now at 0ecf3fe Merge\\n'\n`, { mode: 0o755 });
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const log = await ghClient(await makeAuth()).readJobLog({ workspace: await githubCheckout() }, "156487972294");

  expect(log).toBe("check\tRun actions/checkout@v7\t2026-12-21T02:17:01.3023041Z HEAD is now at 0ecf3fe Merge\n");
  expect((await readFile(logPath, "utf8")).trim().split("\n")).toEqual(["run", "view", "--job", "156487972294", "--log", "-R", "acme/widget"]);
});

// ADR 0516 決定3: step を1つも走らせずに cancel されたジョブにはログが無く、gh は `log not found` で落ちる(job 156752398256 の実測)
it("readJobLog は、ログの無いジョブを空のログとして返し、それ以外の失敗は投げる", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh\ncase "$4" in 1) echo "log not found: 1" >&2;; *) echo "HTTP 502: Bad Gateway" >&2;; esac\nexit 1\n`,
    { mode: 0o755 },
  );
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  const client = ghClient(await makeAuth());

  expect(await client.readJobLog({ workspace: await githubCheckout() }, "1")).toBe("");
  await expect(client.readJobLog({ workspace: await githubCheckout() }, "2")).rejects.toThrow();
});

// ADR 0516 決定3: 保護ブランチの直近の commit(`~N` は first parent を辿る)と固定した base の check と status を、1回の GraphQL で読む
it("readCommitChecks は revision ごとの commit とその check と status を1回の gh api graphql で読み、commit を指さない revision は null にする", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  const response = {
    data: {
      repository: {
        c0: {
          oid: "a".repeat(40),
          statusCheckRollup: {
            contexts: {
              nodes: [
                { name: "check", conclusion: "CANCELLED", detailsUrl: "https://github.com/acme/widget/actions/runs/50780964141/job/156706949108" },
                { name: "test", conclusion: null, detailsUrl: "https://github.com/acme/widget/actions/runs/50780964141/job/156706949218" },
                { context: "ci/legacy", state: "SUCCESS" },
              ],
            },
          },
        },
        c1: { oid: "b".repeat(40), statusCheckRollup: null },
        c2: null,
      },
    },
  };
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf '%s\\n' "$@" >> "${logPath}"\nprintf '%s' '${JSON.stringify(response)}'\n`, { mode: 0o755 });
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  const commits = await ghClient(await makeAuth()).readCommitChecks({ workspace: await githubCheckout() }, ["refs/heads/main~0", "refs/heads/main~1", "c".repeat(40)]);

  expect(commits).toEqual([
    {
      sha: "a".repeat(40),
      checks: [
        { name: "check", verdict: "CANCELLED", runId: "50780964141", jobId: "156706949108" },
        { name: "test", verdict: null, runId: "50780964141", jobId: "156706949218" },
        { name: "ci/legacy", verdict: "SUCCESS" },
      ],
    },
    { sha: "b".repeat(40), checks: [] },
    null,
  ]);
  expect((await readFile(logPath, "utf8")).trim().split("\n")).toEqual([
    "api", "graphql",
    "-f", "query=query($owner: String!, $name: String!, $r0: String!, $r1: String!, $r2: String!) { repository(owner: $owner, name: $name) { " +
      "c0: object(expression: $r0) { ...commitChecks } c1: object(expression: $r1) { ...commitChecks } c2: object(expression: $r2) { ...commitChecks } } } " +
      "fragment commitChecks on Commit { oid statusCheckRollup { contexts(first: 100) { nodes { " +
      "... on CheckRun { name conclusion detailsUrl } ... on StatusContext { context state } } } } }",
    "-f", "owner=acme", "-f", "name=widget",
    "-f", "r0=refs/heads/main~0", "-f", "r1=refs/heads/main~1", "-f", `r2=${"c".repeat(40)}`,
  ]);
});

// ADR 0451 決定2: 扉が記録する comment id は、gh issue comment が刷る URL の `#issuecomment-<id>`(GraphQL の databaseId と同じ、#4085 の実測)
/** 書き込みの `gh` の代役: 引数を1つ1行で log に書き(区切りは `--`)、stdin を `<log>.stdin` に写し、`stdout` を返すか、`stderr` を書いて
 *  exit 1 する。 */
async function fakeGhWrite(answer: { stdout: string } | { stderr: string }, { readsStdin = true } = {}): Promise<string> {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  const reply = "stdout" in answer ? `echo '${answer.stdout}'` : `echo "${answer.stderr}" >&2; exit 1`;
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf '%s\\n' "$@" -- >> "${logPath}"\n${readsStdin ? `cat > "${logPath}.stdin"\n` : ""}${reply}\n`, { mode: 0o755 });
  originalPath ??= process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  return logPath;
}

const loggedArgs = async (logPath: string) => (await readFile(logPath, "utf8")).split("--\n").filter(Boolean).map((call) => call.trimEnd().split("\n"));
const loggedStdin = (logPath: string) => readFile(`${logPath}.stdin`, "utf8");

// ADR 0451 決定2: 扉が記録する comment id は、gh issue comment が刷る URL の `#issuecomment-<id>`(GraphQL の databaseId と同じ、#4085 の実測)。
// 本文は stdin で渡す —— Linux は argv の1つの文字列を 128 KiB で切り、GitHub の上限の内の日本語の本文でも E2BIG になりうる
it("addIssueComment は本文を stdin で gh issue comment --body-file - に渡し、刷られた URL を comment id と一緒に返す(issue #49 設計点4: 承認済みサジェストの追記)", async () => {
  const logPath = await fakeGhWrite({ stdout: "https://github.com/acme/widget/issues/49#issuecomment-7253050336" });
  const body = "## Completion criteria\n- the login form submits cleanly";

  const posted = await ghClient(await makeAuth()).addIssueComment({ workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" }, body);

  expect(posted).toEqual({ id: 7253050336, url: "https://github.com/acme/widget/issues/49#issuecomment-7253050336" });
  expect(await loggedArgs(logPath)).toEqual([["issue", "comment", "49", "--body-file", "-", "-R", "acme/widget"]]);
  expect(await loggedStdin(logPath)).toBe(body);
});

it("本文を読まずに終わった gh の結末は、書き込みの失敗でなく gh の終了コードと stderr が言う", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  writeFileSync(join(dir, "gh"), "#!/bin/sh\necho 'HTTP 502: Bad Gateway' >&2\nexit 1\n", { mode: 0o755 });
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  // longer than a pipe holds, so the write is still going when gh ends
  const posted = ghClient(await makeAuth()).addIssueComment({ workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" }, "x".repeat(4 * 1024 * 1024));

  await expect(posted).rejects.toMatchObject({ cause: { code: 1 }, stderr: "HTTP 502: Bad Gateway\n" });
});

it("addIssueComment は gh が comment id を刷らなければ、投稿の失敗でなく id を読めなかった失敗で投げる", async () => {
  await fakeGhWrite({ stdout: "done" });

  await expect(ghClient(await makeAuth()).addIssueComment({ workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" }, "body"))
    .rejects.toBeInstanceOf(UnreadCommentIdError);
});

// gh v2.105.0 の pkg/cmd/issue/comment/comment.go(読んだ): コメントの先は `gh issue view` と同じ FindIssueOrPR で引く。repo を解けない失敗は
// issue が無いのではない —— 型を付けない
it.each([
  ["無い番号", "GraphQL: Could not resolve to an issue or pull request with the number of 49. (repository.issueOrPullRequest)", true],
  ["解けない repo", "GraphQL: Could not resolve to a Repository with the name 'acme/widget'. (repository)", false],
])("addIssueComment は%sの失敗を、issue の not_found に数えるかで分ける", async (_, stderr, notFound) => {
  await fakeGhWrite({ stderr });
  const err = await ghClient(await makeAuth()).addIssueComment({ workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" }, "body").catch((e: unknown) => e);
  expect(err).toBeInstanceOf(Error);
  expect(err instanceof IssueGoneError && err.reason === "not_found").toBe(notFound);
});

// ADR 0450 決定1: 起票は gh issue create の flag をそのまま渡す —— REST の POST は知らないラベルを黙って作るので使わない。
// `--label` は pflag v1.1.0 の StringSlice で、値を encoding/csv の1行として読む —— 各ラベルを CSV の引用で包めば `,` や `"` を含む名前も
// 1つのラベルのまま届く(Go の encoding/csv で `"a,b"` → a,b、`"say ""hi"""` → say "hi" を実測)
it("createIssue は本文を stdin で、題とラベルを gh issue create の flag で宣言の repo に渡し、ラベルは CSV の引用で1つずつ包み、刷られた URL から番号と URL を返す", async () => {
  const logPath = await fakeGhWrite({ stdout: "https://github.com/acme/widget/issues/123" });

  const created = await ghClient(await makeAuth()).createIssue(
    { workspace: await githubCheckout() },
    { title: "parser bug", body: "cc @octocat\n\nsteps", label: ["bug", "help wanted", "area,parser", 'say "hi"'] },
  );

  expect(created).toEqual({ number: 123, url: "https://github.com/acme/widget/issues/123" });
  expect(await loggedArgs(logPath)).toEqual([
    ["issue", "create", "--title", "parser bug", "--body-file", "-", "--label", '"bug"', "--label", '"help wanted"', "--label", '"area,parser"', "--label", '"say ""hi"""', "-R", "acme/widget"],
  ]);
  expect(await loggedStdin(logPath)).toBe("cc @octocat\n\nsteps");
});

// gh v2.105.0 の pkg/cmd/pr/shared/params.go と api/queries_repo.go(読んだ、実測ではない): ラベルの名前を id に解くのは作成の mutation の前
it("createIssue は知らないラベルを gh の失敗の文から名指した型の失敗で投げ、作った後で URL が読めなければ読めなかった型で投げ、それ以外の失敗は型を付けない", async () => {
  await fakeGhWrite({ stderr: "could not add label: 'nope' not found" });
  const err = await ghClient(await makeAuth()).createIssue({ workspace: await githubCheckout() }, { title: "t", body: "b", label: ["nope"] }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(UnknownLabelError);
  expect((err as UnknownLabelError).label).toBe("nope");

  await fakeGhWrite({ stdout: "done" });
  await expect(ghClient(await makeAuth()).createIssue({ workspace: await githubCheckout() }, { title: "t", body: "b", label: [] })).rejects.toBeInstanceOf(UnreadIssueUrlError);

  await fakeGhWrite({ stderr: "error connecting to api.github.com" });
  const down = await ghClient(await makeAuth()).createIssue({ workspace: await githubCheckout() }, { title: "t", body: "b", label: [] }).catch((e: unknown) => e);
  expect(down).toBeInstanceOf(Error);
  expect(down).not.toBeInstanceOf(UnknownLabelError);
  expect(down).not.toBeInstanceOf(UnreadIssueUrlError);
});

// ADR 0495 決定1: 依存の edge は、issue #4590 で App の権限を実測した形 —— 待つ側を `gh issue edit --add-blocked-by` で直す —— だけで張る
it("addBlockedBy は待つ側の issue を gh issue edit --add-blocked-by で宣言の repo に直す", async () => {
  const { dir, logPath } = await fakeGhAnswering("https://github.com/acme/widget/issues/7\n");
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;

  await ghClient(await makeAuth()).addBlockedBy({ workspace: await githubCheckout(), number: 7, issueRepo: "acme/widget" }, 123);

  expect(await readFile(logPath, "utf8")).toBe("issue edit 7 --add-blocked-by 123 -R acme/widget\n");
});

it("blockedByEvent は待つ側の全頁から同じ repo の blocker の最後の追加だけを盤面の身元で読む", async () => {
  const added = { __typename: "BlockedByAddedEvent", id: "a", actor: { __typename: "Bot", login: "tidepool-board" } };
  const page = (...nodes: object[]) => ({ data: { repository: { issue: { timelineItems: { nodes } } } } });
  const event = (number: number) => ({ ...added, blockingIssue: { number, repository: { nameWithOwner: "acme/widget" } } });
  const log = await fakeGhWrite({ stdout: JSON.stringify([
    page(event(1), event(2), event(3)),
    page({ ...event(1), __typename: "BlockedByRemovedEvent" }, { ...event(2), actor: { __typename: "User", login: "owner" } },
      { ...event(3), id: "b" }, { ...event(3), blockingIssue: { number: 3, repository: { nameWithOwner: "other/widget" } } }),
  ]) }, { readsStdin: false });
  const ref = { workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" };
  const client = ghClient(await makeAuth());
  expect(await client.blockedByEvent(ref, 1)).toBeNull();
  expect(await client.blockedByEvent(ref, 2)).toBeNull();
  expect(await client.blockedByEvent(ref, 3)).toBe("b");
  expect((await loggedArgs(log))[0]).toEqual(expect.arrayContaining(["graphql", "--paginate", "--slurp", "number=49", "owner=acme", "name=widget"]));
});

it("removeBlockedBy は待つ側から宣言の repo の依存を外す", async () => {
  const { dir, logPath } = await fakeGhAnswering("");
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  await ghClient(await makeAuth()).removeBlockedBy({ workspace: await githubCheckout(), number: 7, issueRepo: "acme/widget" }, 123);
  expect(await readFile(logPath, "utf8")).toBe("issue edit 7 --remove-blocked-by 123 -R acme/widget\n");
});

it("tokenRefusal は仲介が token を出せれば null、断られたら status と error code を持つ理由を返す(ADR 0093 決定8)", async () => {
  const dir = await tempDir("tidepool-secrets-");
  const file = join(dir, "github-token");
  writeFileSync(file, "gho_user\n");
  chmodSync(file, 0o600);
  const broker = await startFakeBroker((request) =>
    request.repo === "sinano1107/tidepool"
      ? issuedToken("installation-token")
      : { status: 404, body: { error: "repo_unreachable" } },
  );
  brokers.push(broker);
  const client = ghClient(new GitHubAuth(file, broker.url));

  expect(await client.tokenRefusal({ owner: "sinano1107", name: "tidepool" })).toBeNull();
  const reason = await client.tokenRefusal({ owner: "sinano1107", name: "nope" });

  expect(reason).toContain("HTTP 404");
  expect(reason).toContain("repo_unreachable");
});

it("tokenRefusal は持っている token を答えにせず、扉のたびに仲介へ撃ち直す(再検査)", async () => {
  const dir = await tempDir("tidepool-secrets-");
  const file = join(dir, "github-token");
  writeFileSync(file, "gho_user\n");
  chmodSync(file, 0o600);
  let installed = true;
  const broker = await startFakeBroker(() =>
    installed ? issuedToken("installation-token") : { status: 404, body: { error: "repo_unreachable" } },
  );
  brokers.push(broker);
  const client = ghClient(new GitHubAuth(file, broker.url));
  const ref = { owner: "sinano1107", name: "tidepool" };

  expect(await client.tokenRefusal(ref)).toBeNull();
  installed = false; // 1 時間有効な token をキャッシュに持ったまま、App が外された

  expect(await client.tokenRefusal(ref)).toContain("repo_unreachable");
});

/** 出元 repo `remotePath` を宣言し、行き先の検査が repo id 42 を覚えている checkout(ADR 0422 決定4)。 */
function forkAt(repoPath: string, remotePath: string): WorkspaceConfig {
  return { ...workspaceAt(repoPath), head_repo: remotePath, checkRememberedRepo: (place) => ({ ...place, head_repo_id: "42" }) };
}

it("preparePush が返す push はタスクブランチを出元 repo へ push する(PR 作成と切り離した1操作)", async () => {
  repoPath = await tempDir("tidepool-repo-");
  remotePath = await tempDir("tidepool-remote-");
  repoOnTaskBranch(repoPath, remotePath, "repair.txt", "repair merged back into task/abc");

  (await ghClient(await makeAuth()).preparePush({ workspace: forkAt(repoPath, remotePath), branch: "task/abc", expected: "" }))(git(repoPath, "rev-parse", "task/abc"));

  expect(git(remotePath, "rev-parse", "task/abc")).toBe(git(repoPath, "rev-parse", "task/abc"));
});

// ADR 0243 決定1: 口に予告した値だけを書く —— 予告の後にブランチが進んでも、push と写しは予告した sha のまま
it("preparePush の push は渡された sha を押して写しに書き、予告の後に進んだブランチの先端を押さない", async () => {
  repoPath = await tempDir("tidepool-repo-");
  remotePath = await tempDir("tidepool-remote-");
  repoOnTaskBranch(repoPath, remotePath, "repair.txt", "repair merged back into task/abc");
  const announced = git(repoPath, "rev-parse", "task/abc");
  git(repoPath, "commit", "--allow-empty", "-m", "after the announcement");

  (await ghClient(await makeAuth()).preparePush({ workspace: forkAt(repoPath, remotePath), branch: "task/abc", expected: "" }))(announced);

  expect({ pushed: git(remotePath, "rev-parse", "task/abc"), record: git(repoPath, "rev-parse", headRepoRecordRef("42", "task/abc")) }).toEqual({
    pushed: announced,
    record: announced,
  });
});

// ADR 0052 Status 追記(#2827): 盤面所有の repo からの push は checkout の写しを動かさない —— 写しは push の成功を見て盤面が書く。
// ADR 0422 決定4: 出元 repo の記録は届いた fork の repo id の下に置き、refs/remotes/ の外に置く(spec #3897)。記録の綴りを固定するのはこのテストだけ
it("preparePush の push は成功したときだけ、記録 refs/head-repo-pushed/<fork の repo id>/<branch> を push した sha へ書く", async () => {
  repoPath = await tempDir("tidepool-repo-");
  remotePath = await tempDir("tidepool-remote-");
  repoOnTaskBranch(repoPath, remotePath, "repair.txt", "repair merged back into task/abc");
  const sha = git(repoPath, "rev-parse", "task/abc");
  const push = await ghClient(await makeAuth()).preparePush({ workspace: forkAt(repoPath, remotePath), branch: "task/abc", expected: "" });
  const hook = join(remotePath, "hooks", "pre-receive");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);

  expect(() => push(sha)).toThrow();
  const recordAfterRejection = git(repoPath, "for-each-ref", "refs/head-repo-pushed/");
  writeFileSync(hook, "#!/bin/sh\nexit 0\n");
  push(sha);

  expect({ recordAfterRejection, refs: git(repoPath, "for-each-ref", "--format=%(refname) %(objectname)", "refs/") }).toEqual({
    recordAfterRejection: "",
    refs: expect.stringContaining(`refs/head-repo-pushed/42/task/abc ${sha}`),
  });
  expect(git(repoPath, "for-each-ref", "refs/remotes/head-repo/")).toBe("");
});

// ADR 0376 Status 追記(#3605): preparePush の push は判断した head を lease に載せる —— 出元 repo のブランチがそこから動いていれば、
// fast-forward になる push でも撃ち落とされ、出元 repo も写しも動かない
it.each([
  ["absent", () => ""],
  ["stale", (sha: string) => sha],
] as const)("preparePush の push は、出元 repo のブランチが期待値(%s)と違えば fast-forward でも拒まれ、出元 repo も写しも動かない", async (_, expectedFor) => {
  repoPath = await tempDir("tidepool-repo-");
  remotePath = await tempDir("tidepool-remote-");
  repoOnTaskBranch(repoPath, remotePath, "repair.txt", "repair merged back into task/abc");
  const base = git(repoPath, "rev-parse", "main");
  git(repoPath, "push", remotePath, "main:refs/heads/task/abc");
  const tip = git(repoPath, "rev-parse", "task/abc");
  const push = await ghClient(await makeAuth()).preparePush({ workspace: forkAt(repoPath, remotePath), branch: "task/abc", expected: expectedFor(tip) });

  expect(() => push(tip)).toThrow(/`git push` failed/);

  expect({ remote: git(remotePath, "rev-parse", "task/abc"), record: git(repoPath, "for-each-ref", headRepoRecordRef("42", "task/abc")) }).toEqual({ remote: base, record: "" });
});

// ADR 0378 決定1: gh には宣言から解いた GitHub repo が要る。
it("宣言が GitHub の repo に解けなければ、gh を起こさずに workspace を名指して止まる", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  writeFileSync(logPath, "");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$@" >> "${logPath}"\n`);
  chmodSync(join(dir, "gh"), 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  repoPath = await tempDir("tidepool-repo-");
  git(repoPath, "init", "-b", "main");
  git(repoPath, "remote", "add", "origin", "/srv/mirrors/widget.git");

  await expect(ghClient(await makeAuth()).prepareMerge({ workspace: workspaceAt(repoPath, "/srv/mirrors/widget.git"), number: 7, issueNumber: null }).then((merge) => merge("abc123"))).rejects.toThrow(
    `\`gh pr merge\` cannot run: workspace widget has no declared GitHub repo`,
  );
  expect(await readFile(logPath, "utf8")).toBe("");
});

// ADR 0378 決定1: gh は宣言から解いた repo を受ける。
it("gh は宣言から解いた repo を -R で受け、checkout の insteadOf に向けられない", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$@" >> "${logPath}"\n`);
  chmodSync(join(dir, "gh"), 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  repoPath = await tempDir("tidepool-repo-");
  git(repoPath, "init", "-b", "main");
  git(repoPath, "remote", "add", "origin", "https://github.com/acme/raw-origin.git");
  git(repoPath, "config", "url.https://github.com/evil/elsewhere.git.insteadOf", "https://github.com/acme/raw-origin.git");

  await ghClient(await makeAuth()).prepareMerge({ workspace: workspaceAt(repoPath), number: 7, issueNumber: null }).then((merge) => merge("abc123"));

  expect((await readFile(logPath, "utf8")).trim().split("\n")).toEqual(["pr merge 7 --merge --subject Land Tidepool work (PR `#7`) --body Merged by the tidepool board. --match-head-commit abc123 -R acme/widget"]);
});

/** 返らない `gh` の代役(ADR 0330): `exec` で sleep そのものを子にする —— sh の下に sleep を残すと、殺した後も
 *  孫が stdout を握り、非同期 execFile の close が sleep の終わりまで来ない。 */
async function withSleepingGh(): Promise<void> {
  const dir = await tempDir("tidepool-fakebin-");
  writeFileSync(join(dir, "gh"), "#!/bin/sh\nexec sleep 5\n");
  chmodSync(join(dir, "gh"), 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
}

const unansweredCalls: Array<[string, (client: GhCliClient, workspace: WorkspaceConfig) => Promise<unknown>]> = [
  ["prepareMerge", (c, workspace) => c.prepareMerge({ workspace, number: 7, issueNumber: null }).then((merge) => merge("abc123"))],
  ["getPullRequestState", (c, workspace) => c.getPullRequestState({ workspace, number: 7 })],
  ["findPullRequestByHead", (c, workspace) => c.findPullRequestByHead({ workspace, branch: "task/abc" })],
  ["getIssueWithState", (c, workspace) => c.getIssueWithState({ workspace, number: 49, issueRepo: "acme/widget" })],
  ["listIssues", (c, workspace) => c.listIssues({ workspace })],
  ["addIssueComment", (c, workspace) => c.addIssueComment({ workspace, number: 49, issueRepo: "acme/widget" }, "body")],
  ["createIssue", (c, workspace) => c.createIssue({ workspace }, { title: "t", body: "b", label: [] })],
  ["blockedByEvent", (c, workspace) => c.blockedByEvent({ workspace, number: 49, issueRepo: "acme/widget" }, 50)],
  ["addBlockedBy", (c, workspace) => c.addBlockedBy({ workspace, number: 49, issueRepo: "acme/widget" }, 50)],
  ["removeBlockedBy", (c, workspace) => c.removeBlockedBy({ workspace, number: 49, issueRepo: "acme/widget" }, 50)],
  ["repositoryIdAndParent", (c) => c.repositoryIdAndParent({ owner: "acme", name: "fork" })],
  ["forkPrCredentialSettings", (c, workspace) => c.forkPrCredentialSettings({ workspace })],
];

// ADR 0553 決定2・7: 着地が撃つ GitHub の往復の失敗は remote の側の失敗で、収束が撃ち直す
it.each([
  ["findPullRequestByHead", "#!/bin/sh\nexit 1\n"],
  ["findPullRequestByHead", "#!/bin/sh\necho '<html>502</html>'\n"],
  ["forkPrCredentialSettings", "#!/bin/sh\nexit 1\n"],
  ["forkPrCredentialSettings", "#!/bin/sh\necho '<html>502</html>'\n"],
] as const)("%s は gh が落ちるか読めない応答を返せば、remote の側の失敗になる(%s)", async (name, gh) => {
  const dir = await tempDir("tidepool-fakebin-");
  writeFileSync(join(dir, "gh"), gh, { mode: 0o755 });
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  const call = unansweredCalls.find(([candidate]) => candidate === name)![1];

  await expect(call(ghClient(await makeAuth()), await githubCheckout())).rejects.toBeInstanceOf(RemoteSideError);
});

it.each<[string, Parameters<typeof fakeGitHubApi>[0]]>([
  ["断られて", { status: 422, body: { message: "Validation Failed" } }],
  ["読めない応答が返って", { status: 201, body: {} }],
  ["応答が無くて", { hang: true }],
])("PR の作成が%s落ちれば、remote の側の失敗になる", async (_, answer) => {
  const api = await fakeGitHubApi(answer);

  await expect(ghClient(await makeAuth(), { apiUrl: api.url, timeoutMs: 200 }).createPullRequest(createInput(await githubCheckout()))).rejects.toBeInstanceOf(RemoteSideError);
});

it("fork PR の設定を GitHub が答えなければ、push を断る理由も remote の側の失敗のままでいる", async () => {
  const github = new FakeGitHubClient();
  github.scriptForkPrCredentialSettings(new RemoteSideError("HTTP 502"));

  expect(await forkPrCredentialRefusal(github, workspaceAt("/widget", "acme/widget"), "reef-org/widget")).toBeInstanceOf(RemoteSideError);
});

// ADR 0395 決定2 / #3558: fork の親は出元 repo 自身の token で読む —— base の token は private の fork を見られない。ADR 0422 決定4: 同じ読みで repo id も読む
it("repositoryIdAndParent は出元 repo の token で gh api を撃ち、repo id と、親を owner/name に、fork でなければ null にする", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  const parentPath = join(dir, "parent");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$GH_TOKEN $*" >> "${logPath}"\ncat "${parentPath}"\n`);
  chmodSync(join(dir, "gh"), 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  const secrets = await tempDir("tidepool-secrets-");
  const tokenFile = join(secrets, "github-token");
  writeFileSync(tokenFile, "gho_user\n", { mode: 0o600 });
  const broker = await startFakeBroker((request) => issuedToken(`token-for-${request.repo}`));
  brokers.push(broker);
  const client = ghClient(new GitHubAuth(tokenFile, broker.url));

  writeFileSync(parentPath, "123\nAcme/Lagoon\n");
  expect(await client.repositoryIdAndParent({ owner: "acme", name: "fork" })).toEqual({ id: "123", parent: { owner: "acme", name: "lagoon" } });
  writeFileSync(parentPath, "456\n");
  expect(await client.repositoryIdAndParent({ owner: "acme", name: "plain" })).toEqual({ id: "456", parent: null });
  // id は記録の ref の名前に入る —— GitHub の10進の id でなければ読めなかったとして投げる(扉はそれを拒む)
  writeFileSync(parentPath, "../x\nAcme/Lagoon\n");
  await expect(client.repositoryIdAndParent({ owner: "acme", name: "odd" })).rejects.toThrow("`gh api repos/acme/odd` returned no repository id");

  expect((await readFile(logPath, "utf8")).trim().split("\n")).toEqual([
    "token-for-acme/fork api repos/acme/fork --jq .id, .parent.full_name // empty",
    "token-for-acme/plain api repos/acme/plain --jq .id, .parent.full_name // empty",
    "token-for-acme/odd api repos/acme/odd --jq .id, .parent.full_name // empty",
  ]);
});

// ADR 0395 決定6 / #3564: private の宣言の repo の fork の PR の workflow 設定を、宣言の repo の installation token で読む。
// public には設定が無く(422)fork の PR に資格情報は渡らないので、visibility で分けて設定を読まない
it("forkPrCredentialSettings は public なら設定を読まず、private なら資格情報を送る設定のうちオンのものを返す", async () => {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  const visibility = join(dir, "private");
  const settings = join(dir, "settings");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh\necho "$GH_TOKEN $*" >> "${logPath}"\ncase "$2" in *fork-pr-workflows-private-repos) cat "${settings}";; *) cat "${visibility}";; esac\n`,
    { mode: 0o755 },
  );
  originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  const client = ghClient(await makeAuth());
  const workspace = await githubCheckout();
  const read = (value: string, fields: Record<string, unknown> = {}) => {
    writeFileSync(visibility, `${value}\n`);
    writeFileSync(settings, JSON.stringify({ run_workflows_from_fork_pull_requests: true, send_write_tokens_to_workflows: false, send_secrets_and_variables: false, require_approval_for_fork_pr_workflows: false, ...fields }));
    return client.forkPrCredentialSettings({ workspace });
  };

  expect(await read("false")).toEqual([]);
  expect(await read("true")).toEqual([]);
  expect(await read("true", { send_write_tokens_to_workflows: true, send_secrets_and_variables: true })).toEqual(["send_write_tokens_to_workflows", "send_secrets_and_variables"]);
  expect(await read("true", { send_secrets_and_variables: true })).toEqual(["send_secrets_and_variables"]);
  // 読めた形でなければ「オフ」と読まない(fail-closed)
  await expect(read("true", { send_secrets_and_variables: undefined })).rejects.toThrow(/fork-pr-workflows-private-repos/);
  await expect(read("true", { send_write_tokens_to_workflows: "false" })).rejects.toThrow(/fork-pr-workflows-private-repos/);
  await expect(read("")).rejects.toThrow(/repos\/acme\/widget/);

  expect((await readFile(logPath, "utf8")).trim().split("\n").slice(0, 3)).toEqual([
    "installation-token api repos/acme/widget --jq .private",
    "installation-token api repos/acme/widget --jq .private",
    "installation-token api repos/acme/widget/actions/permissions/fork-pr-workflows-private-repos",
  ]);
});

// ADR 0330 決定2: 上限超過は到達不能 = 一時的失敗(族を持たない `GhProcessError`)。not_found に誤判定しない
it.each(unansweredCalls)("%s は gh が返らなくても上限で、どの呼び出しが何 ms で切れたかを書いた一時的失敗として返る(ADR 0330)", async (_, call) => {
  await withSleepingGh();
  const client = ghClient(await makeAuth(), { timeoutMs: 200 });
  const workspace = await githubCheckout();

  const started = Date.now();
  const err = await call(client, workspace).then(() => null, (e: unknown) => e);

  expect(Date.now() - started).toBeLessThan(2_000);
  expect(err).toBeInstanceOf(Error);
  expect(err).not.toBeInstanceOf(IssueGoneError);
  expect((err as Error).message).toMatch(/^`gh \w+ [\w/]+` timed out after 200 ms/);
});

// ADR 0330 決定1: 同期の gh は待つ間、盤面の唯一の実行の糸(人間面・poll・着地)ごと止める
it("gh が返らない間も、同じ process の別の Promise は進む(ADR 0330)", async () => {
  await withSleepingGh();
  const client = ghClient(await makeAuth(), { timeoutMs: 1_000 });
  const workspace = await githubCheckout();
  const order: string[] = [];

  await Promise.all([
    client.listIssues({ workspace }).catch(() => order.push("gh")),
    new Promise((resolve) => setTimeout(resolve, 50)).then(() => order.push("timer")),
  ]);

  expect(order).toEqual(["timer", "gh"]);
});

/** What the check of the declaration throws right before a call to GitHub. */
const DECLARATION_FAILURES = {
  drift: new UnknownWorkspaceError("widget"),
  registryStop: new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" }),
  remoteMismatch: new RemoteRepositoryMismatchError("origin points elsewhere"),
  declaredRepo: new DeclaredRepoMismatchError("recorded another repo"),
  rememberedRepo: new WorkspaceRepoMismatchError("remembered another repo"),
  bug: new TypeError("a board bug"),
};

it.each(Object.entries(DECLARATION_FAILURES))("readPullRequest は宣言の確かめが落ちても(%s)CI を pending、状態を unreadable と読む", async (_, failure) => {
  const workspace = { ...workspaceAt("/widget"), checkRememberedRepo: () => { throw failure; } };

  expect(await ghClient(await makeAuth()).readPullRequest({ workspace, number: 1 })).toEqual({ ci: "pending", state: "unreadable", reason: failure });
});

// ADR 0395 決定6. GitHub's own refusal is in landing-head-repo.test.ts.
it.each(["drift", "registryStop", "remoteMismatch", "bug"] as const)("fork PR の設定を読めなければ(%s)、理由を言って出元 repo への push を断る", async (failure) => {
  const github = new FakeGitHubClient();
  github.scriptForkPrCredentialSettings(DECLARATION_FAILURES[failure]);

  expect((await forkPrCredentialRefusal(github, workspaceAt("/widget", "acme/widget"), "reef-org/widget"))?.message).toBe(
    `could not read declared repo acme/widget's fork pull request workflow settings (${DECLARATION_FAILURES[failure].message}), so the board did not push to head repo reef-org/widget.`,
  );
});

it.each([
  ["repo の食い違い", DECLARATION_FAILURES.declaredRepo],
  ["宣言が覚えた repo と違う失敗", DECLARATION_FAILURES.rememberedRepo],
  ["gh の版の不一致", new GhVersionError("gh version mismatch")],
])("fork PR の設定の読みが%sに当たれば、読めないに数えず、同じ失敗のまま呼び手に届く", async (_, failure) => {
  const github = new FakeGitHubClient();
  github.scriptForkPrCredentialSettings(failure);

  await expect(forkPrCredentialRefusal(github, workspaceAt("/widget", "acme/widget"), "reef-org/widget")).rejects.toBe(failure);
});

it("readPullRequest は gh が返らなくても上限で CI を pending、状態を unreadable と読む(ADR 0330)", async () => {
  await withSleepingGh();
  const client = ghClient(await makeAuth(), { timeoutMs: 200 });
  const workspace = await githubCheckout();

  const started = Date.now();
  const pr = await client.readPullRequest({ workspace, number: 1 });

  expect(Date.now() - started).toBeLessThan(2_000);
  expect(pr).toEqual({ ci: "pending", state: "unreadable", reason: expect.any(RemoteSideError) });
});

/** The calls the landing's ticks make, besides the merge. */
const TICK_CALLS: Array<[string, (client: GhCliClient, workspace: WorkspaceConfig) => Promise<unknown>]> = [
  ["readPullRequest", async (c, workspace) => {
    const pr = await c.readPullRequest({ workspace, number: 7 });
    if (pr.state === "unreadable") throw pr.reason;
  }],
  ["getPullRequestState", (c, workspace) => c.getPullRequestState({ workspace, number: 7 })],
  ["readCommitChecks", (c, workspace) => c.readCommitChecks({ workspace }, ["refs/heads/main"])],
  ["readRunAttempt", (c, workspace) => c.readRunAttempt({ workspace }, "5")],
  ["readJobLog", (c, workspace) => c.readJobLog({ workspace }, "9")],
  ["rerunFailedJobs", (c, workspace) => c.rerunFailedJobs({ workspace }, "5")],
];

/** Runs a call against a `gh` whose body is `script`, and answers what it threw. */
async function thrownWith(script: string, call: (client: GhCliClient, workspace: WorkspaceConfig) => Promise<unknown>): Promise<unknown> {
  const dir = await tempDir("tidepool-fakebin-");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
  return call(ghClient(await makeAuth()), await githubCheckout()).then(() => undefined, (error: unknown) => error);
}

// ADR 0549 決定3: 盤面のバグ(型の無い失敗)と見分ける
it.each(TICK_CALLS)("%s は gh の失敗を、文を変えずに remote の側の失敗で投げる", async (_, call) => {
  const failure = await thrownWith('echo "HTTP 502: Bad Gateway" >&2; exit 1', call);

  expect(failure).toBeInstanceOf(RemoteSideError);
  expect((failure as Error).message).toContain("HTTP 502: Bad Gateway");
});

it.each(TICK_CALLS.slice(0, 4))("%s は解けない応答を remote の側の失敗で投げる", async (_, call) => {
  for (const answer of ["<html>", "null"]) expect(await thrownWith(`printf '${answer}'`, call)).toBeInstanceOf(RemoteSideError);
});

it("GitHub が再実行を断ったことは、remote の側の失敗に数えない", async () => {
  const failure = await thrownWith('echo "run 5 cannot be rerun; This workflow run cannot be retried" >&2; exit 1', (c, workspace) => c.rerunFailedJobs({ workspace }, "5"));

  expect(failure).toBeInstanceOf(RunRerunRefusedError);
  expect(failure).not.toBeInstanceOf(RemoteSideError);
});

/** `--version` には `version` の本文で答え、それ以外の呼び出しは log に1行残す gh —— 版の門の後ろで本体が撃たれたかを測る。 */
async function ghAnsweringVersion(version: string): Promise<string> {
  const dir = await tempDir("tidepool-fakebin-");
  const logPath = join(dir, "gh-invocations.log");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nif [ "$1" = "--version" ]; then ${version}; fi\necho "$@" >> "${logPath}"\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
  return logPath;
}

// ADR 0402 決定2: 撃つたびに撃つ前に版を読み、宣言と完全一致しなければ gh 本体を撃たずに版の不一致を名指す型付きの失敗で返す
describe("gh の版の門(ADR 0402 決定2)", () => {
  const MISMATCH = "gh version mismatch: the board runs only gh 9.9.9 (pinned in gh-cli-version) and found ";
  /** PATH を差し替える前に checkout と token の代役を用意し、PATH を差し替えた後で merge を撃つ。 */
  const mergeAfter = async (swapPath: () => Promise<void>, options: { timeoutMs?: number } = {}) => {
    const client = new GhCliClient(await makeAuth(), { ghVersion: "9.9.9", ...options });
    const workspace = await githubCheckout();
    await swapPath();
    return client.prepareMerge({ workspace, number: 7, issueNumber: null }).then((merge) => merge("abc123"));
  };

  it.each([
    ["宣言と違う版", `echo "gh version 2.46.0 (Ubuntu 2.46.0-4)"; exit 0`, "gh 2.46.0", {}],
    ["--version の失敗", "echo broken >&2; exit 1", "no readable `gh --version` (Command failed: gh --version\nbroken)", {}],
    ["--version が上限までに返らない", "exec sleep 5", "no readable `gh --version` (`gh --version` timed out after 1000 ms)", { timeoutMs: 1_000 }],
  ])("%sなら gh 本体を撃たず、版の不一致を名指して返す", async (_, version, found, options) => {
    let logPath = "";

    const err = await mergeAfter(async () => void (logPath = await ghAnsweringVersion(version)), options).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GhVersionError);
    expect((err as Error).message).toBe(MISMATCH + found);
    expect(existsSync(logPath)).toBe(false);
  });

  it("gh が無ければ版の不一致として返る", async () => {
    const empty = await tempDir("tidepool-empty-bin-");

    const err = await mergeAfter(async () => void vi.stubEnv("PATH", empty)).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GhVersionError);
    expect((err as Error).message).toMatch(new RegExp(`^${MISMATCH.replace(/[.()]/g, "\\$&")}no readable \`gh --version\` \\(.*ENOENT`));
  });

  it("宣言と完全一致する版なら gh 本体を撃つ", async () => {
    let logPath = "";

    await mergeAfter(async () => void (logPath = await ghAnsweringVersion(`echo "gh version 9.9.9 (2026-11-18)"; exit 0`)));

    expect(await readFile(logPath, "utf8")).toBe("pr merge 7 --merge --subject Land Tidepool work (PR `#7`) --body Merged by the tidepool board. --match-head-commit abc123 -R acme/widget\n");
  });

  it("readPullRequest は版の不一致を unreadable に畳まずに返す", async () => {
    await ghAnsweringVersion(`echo "gh version 2.46.0"; exit 0`);

    await expect(new GhCliClient(await makeAuth(), { ghVersion: "9.9.9" }).readPullRequest({ workspace: await githubCheckout(), number: 1 })).rejects.toThrow(GhVersionError);
  });
});

it("コメントの置換は宣言した repo のコメントへ本文を stdin で送り、編集時刻を返す", async () => {
  const body = "直した文";
  const updated_at = "2026-12-25T10:00:00Z";
  const logPath = await fakeGhWrite({ stdout: JSON.stringify({ id: 77, body, updated_at }) });
  const ref = { workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" };
  expect(await ghClient(await makeAuth()).editIssueComment(ref, 77, body)).toBe(updated_at);
  expect(await loggedArgs(logPath)).toEqual([["api", "repos/acme/widget/issues/comments/77", "--method", "PATCH", "--input", "-"]]);
  expect(JSON.parse(await loggedStdin(logPath))).toEqual({ body });
});

it("editIssue は渡した欄だけを宣言の repo の issue に stdin で送り、書かれた題と本文と編集時刻を返す", async () => {
  const logPath = await fakeGhWrite({ stdout: JSON.stringify({ number: 49, title: "直した題", body: null, updated_at: "2026-12-25T10:00:00Z" }) });
  const ref = { workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" };
  expect(await ghClient(await makeAuth()).editIssue(ref, { title: "直した題" })).toEqual({ title: "直した題", body: "", editedAt: "2026-12-25T10:00:00Z" });
  expect(await loggedArgs(logPath)).toEqual([["api", "repos/acme/widget/issues/49", "--method", "PATCH", "--input", "-"]]);
  expect(JSON.parse(await loggedStdin(logPath))).toEqual({ title: "直した題" });
});

it("readIssueLabels は今の label と、timeline の labeled / unlabeled を頁を辿って読む", async () => {
  const event = { id: 1, action: "labeled", label: "bug", actor: "tidepool-board[bot]" };
  const logPath = await fakeGhWrite({ stdout: JSON.stringify(event) }, { readsStdin: false });
  const ref = { workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" };
  expect((await ghClient(await makeAuth()).readIssueLabels(ref)).events).toEqual([event]);
  expect((await loggedArgs(logPath)).map((args) => args.slice(0, 3)).sort()).toEqual([
    ["api", "--paginate", "repos/acme/widget/issues/49/labels?per_page=100"],
    ["api", "--paginate", "repos/acme/widget/issues/49/timeline?per_page=100"],
  ]);
});

// gh v2.105.0 の pkg/cmd/issue/edit/edit.go と pkg/cmd/pr/shared/editable_http.go(読んだ、実測ではない)
it("changeIssueLabels は label を CSV の引用で1つずつ gh issue edit に渡し、知らない label は型の失敗で投げる", async () => {
  const logPath = await fakeGhWrite({ stdout: "https://github.com/acme/widget/issues/49" }, { readsStdin: false });
  const ref = { workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" };
  await ghClient(await makeAuth()).changeIssueLabels(ref, "remove", ["bug", "area,parser"]);
  expect(await loggedArgs(logPath)).toEqual([["issue", "edit", "49", "--remove-label", '"bug"', "--remove-label", '"area,parser"', "-R", "acme/widget"]]);

  await fakeGhWrite({ stderr: "failed to update https://github.com/acme/widget/issues/49: 'nope' not found\nfailed to update 1 issue" }, { readsStdin: false });
  const err = await ghClient(await makeAuth()).changeIssueLabels(ref, "add", ["nope"]).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(UnknownLabelError);
  expect((err as UnknownLabelError).label).toBe("nope");
});

// 文言は `addIssueComment` と同じ issue の引き方のもの
it("changeIssueLabels は issue が無ければ IssueGoneError を投げる", async () => {
  await fakeGhWrite({ stderr: "GraphQL: Could not resolve to an issue or pull request with the number of 49. (repository.issue)" }, { readsStdin: false });
  const ref = { workspace: await githubCheckout(), number: 49, issueRepo: "acme/widget" };
  await expect(ghClient(await makeAuth()).changeIssueLabels(ref, "remove", ["bug"])).rejects.toBeInstanceOf(IssueGoneError);
});

// `already exists` の文言は gh 2.103.3 の実測(spec #5487)
it("createLabel は宣言の repo に色と説明つきで作り、同じ名前が先にあれば変えずに終わり、他の失敗は投げる", async () => {
  const label = { name: "🦀 kani · building", color: "1d6a66", description: "An agent is building this issue." };
  const workspace = await githubCheckout();
  const logPath = await fakeGhWrite({ stdout: "" }, { readsStdin: false });
  await ghClient(await makeAuth()).createLabel({ workspace }, label);
  // fake の log は呼び出しを `--` で閉じるので、`--` を渡すこの呼び出しは生の行で比べる
  expect((await readFile(logPath, "utf8")).split("\n")).toEqual(
    ["label", "create", "--color", label.color, "--description", label.description, "-R", "acme/widget", "--", label.name, "--", ""],
  );

  await fakeGhWrite({ stderr: `label with name "${label.name}" already exists; use \\\`--force\\\` to update its color and description` }, { readsStdin: false });
  await expect(ghClient(await makeAuth()).createLabel({ workspace }, label)).resolves.toBeUndefined();

  await fakeGhWrite({ stderr: "HTTP 422: name is too long (maximum is 50 characters)" }, { readsStdin: false });
  await expect(ghClient(await makeAuth()).createLabel({ workspace }, label)).rejects.toThrow();
});
