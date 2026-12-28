import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { type Db, openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { appendEvent, latestEventOfTask, latestPickupBoardRefs, listEvents } from "../src/events.js";
import { git as boardGit } from "../src/git.js";
import { describeRefusal } from "../src/refused-entries.js";
import { SANDBOX_STUB_PATHS } from "../src/sandbox.js";
import { cancelTaskDirectly, getTask, registerTask, type Task } from "../src/tasks.js";
import { boardRefWriter, NamedPlaceFetchError, quarantineWorkspace, type RunPlace, recordTaskCheckoutTip, refusedEntries } from "../src/workspace.js";
import { FORMS } from "./broken-refs.js";
import {
  AS_AGENT,
  addSubmodule,
  api,
  bootTidepool,
  callAsTask,
  checkoutOf,
  commitWork,
  driftable,
  expectCompletionReclaimed,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  HUMAN_WEBUI,
  makeIssueWorkspace,
  makeWorkspace,
  mcpClient,
  prepareAtPickup,
  QUIET_EXIT,
  questions,
  registerWork,
  SETUP_REF_WRITE,
  seedOtherTaskBranch,
  sessionId,
  submoduleSource,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

it("未コミットの変更を残したまま work タスクを完了しようとすると拒否され、commit を要求される", async () => {
  const ws = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "build the thing");
  await t.clock.advance(HOUR);

  const checkout = checkoutOf(t.db, task.id);
  commitWork(checkout, "finished.txt", "finished work\n");
  const passed = git(checkout, "rev-parse", "HEAD");
  writeFileSync(join(checkout, "notes.txt"), "half-finished work\n");
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  const res: any = await client.callTool({
    name: "complete_task",
    arguments: WORK_COMPLETION,
  });

  // ツール結果は agent 向けテキスト = 英語で、要求と本文の粒度が読める
  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain("uncommitted changes");
  expect(res.content[0].text).toContain("what changed and why");
  // 通った tip を記録し、task と worktree を残して呼び直せるようにする。
  expect(git(ws.path, "rev-parse", `refs/heads/task/${task.id}`)).toBe(passed);
  const after = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json;
  expect(after.status).toBe("in_progress");
  expect(git(checkout, "status", "--porcelain")).toContain("notes.txt");

  // slot もセッションも生きている: commit して呼び直せばそのまま完了する
  git(checkoutOf(t.db, task.id), "add", "-A");
  git(checkoutOf(t.db, task.id), "commit", "-m", "notes: capture the half-finished work");
  const retry: any = await client.callTool({
    name: "complete_task",
    arguments: WORK_COMPLETION,
  });
  expect(retry.isError ?? false).toBe(false);
  await client.close();
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
});

// ADR 0494 決定1・2: 記録が持てない入れ子の repo は、完了の門が path を名指して拒む —— 直して呼び直せば完了する
it.each([
  ["untracked な dir", "scaffold"],
  ["tracked な dir", "src"],
  ["tracked な file", "README.md"],
])("checkout に入れ子の repo(%s)を残したまま完了しようとすると path と2つの直し方で拒否され、.git を消して commit すれば完了する", async (_, path) => {
  t = await bootTidepool({ workspace: await makeWorkspace("sandbox") });
  const task = await registerWork(t, "scaffold the crate");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  const nested = join(checkout, path);
  if (path === "src") {
    mkdirSync(nested);
    commitWork(checkout, "src/lib.rs", "pub fn f() {}\n");
  } else if (path === "README.md") {
    rmSync(nested);
    mkdirSync(nested);
  } else mkdirSync(nested);
  git(nested, "init", "--quiet");
  writeFileSync(join(nested, "main.rs"), "fn main() {}\n");
  git(nested, "add", "-A");
  git(nested, "commit", "--quiet", "-m", "scaffold");
  const client = await mcpClient(t.mcpBaseUrl, task.id);

  const res: any = await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toMatch(new RegExp(`git repositories of their own.*delete its \`\\.git\` and commit its contents as ordinary files.*delete it.*\\$TMPDIR.*then call complete_task again\n- ${path}$`));
  expect(res.content[0].text).not.toMatch(/outside|ignore/);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");
  expect(readFileSync(join(nested, "main.rs"), "utf8")).toBe("fn main() {}\n");

  rmSync(join(nested, ".git"), { recursive: true });
  git(checkout, "add", "-A");
  git(checkout, "commit", "-m", "scaffold: keep the crate as ordinary files");
  const retry: any = await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  expect(retry.isError ?? false).toBe(false);
  await client.close();
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
});

// ADR 0462 決定2: pickup で開いた task の checkout の commit-msg hook が、agent の commit message の参照を包んで通す
it("pickup で開いた checkout で agent の身元が commit すると、message の参照が backtick で包まれる", async () => {
  const ws = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "build the thing");
  await t.clock.advance(HOUR);

  const checkout = checkoutOf(t.db, task.id);
  commitAsAgent(checkout, "--allow-empty", "-m", "Fixes #12");

  expect(git(checkout, "log", "-1", "--format=%B")).toBe("Fixes `#12`");
});

// #4460: sandbox が置く stub を worker 自身の git status / add から外す
it("pickup で開いた task の checkout の info/exclude は、checkout に無い sandbox の stub の path を根に固定して並べる", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("sandbox") });
  const task = await registerWork(t, "build the thing");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);

  // fixture の tip は README.md だけなので、一覧の全部が無い path(一覧の中身は #4365 が広げうる)
  expect(readFileSync(join(checkout, ".git", "info", "exclude"), "utf8")).toBe([
    "# tidepool: sandbox stubs (sandbox-runtime#139); a real file here needs git add -f",
    ...SANDBOX_STUB_PATHS.map((path) => `/${path}`),
    "",
  ].join("\n"));
});

it("task の checkout の根の 0 byte の stub は checkout 自身の git status にも add -A にも出ず、深い同名の file は出る", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("sandbox") });
  const task = await registerWork(t, "build the thing");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  writeFileSync(join(checkout, ".bashrc"), "");
  mkdirSync(join(checkout, ".claude"));
  writeFileSync(join(checkout, ".claude", "agents"), "");
  mkdirSync(join(checkout, "sub"));
  writeFileSync(join(checkout, "sub", ".bashrc"), "");

  expect(git(checkout, "status", "--porcelain", "--untracked-files=all")).toBe("?? sub/.bashrc");
  git(checkout, "add", "-A");
  expect(git(checkout, "diff", "--cached", "--name-only")).toBe("sub/.bashrc");
});

it("tip が .claude/agents/ を追跡する task の checkout は exclude にその path を持たず、そこに足した file は add -A で stage される", async () => {
  const ws = await makeWorkspace("sandbox");
  mkdirSync(join(ws.path, ".claude", "agents"), { recursive: true });
  commitWork(ws.path, ".claude/agents/reviewer.md", "reviewer\n");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "add an agent");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);

  expect(readFileSync(join(checkout, ".git", "info", "exclude"), "utf8").split("\n")).not.toContain("/.claude/agents");
  writeFileSync(join(checkout, ".claude", "agents", "writer.md"), "writer\n");
  git(checkout, "add", "-A");
  expect(git(checkout, "diff", "--cached", "--name-only")).toBe(".claude/agents/writer.md");
});

// exclude は worker 自身の git だけに効く —— 門は盤面の view で読み、stub の path の本物の file を今までどおり名指す(ADR 0356 決定3 / ADR 0360)
it("stub の path に中身のある file を置いて add -A で commit すると、file は漏れて完了の門がその path を名指して拒む", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("sandbox") });
  const task = await registerWork(t, "configure the editor");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  mkdirSync(join(checkout, ".vscode"));
  writeFileSync(join(checkout, ".vscode", "settings.json"), "{}\n");
  writeFileSync(join(checkout, "notes.txt"), "the deliverable\n");
  git(checkout, "add", "-A");
  git(checkout, "commit", "-m", "configure the editor");

  const res = await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);

  expect(res.isError).toBe(true);
  expect(res.content[0].text).toContain(".vscode/settings.json");
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");
});

function commitAsAgent(checkout: string, ...args: string[]) {
  git(checkout, ...AS_AGENT, "commit", "--quiet", ...args);
}

// ADR 0462 決定3: dirty な呼び直しも含め、拒否した commit を記録に入れず同じ session の worker が書き直せるようにする
it.each(["clean", "dirty"])("complete_task は hook を通らなかった agent の参照を名指して拒み、包み直した commit で完了できる (%s)", async (tree) => {
  t = await bootTidepool({ workspace: await makeWorkspace("bare-commit-reference") });
  const task = await registerWork(t, "write the notes");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  writeFileSync(join(checkout, "notes.txt"), "the deliverable\n");
  git(checkout, "add", "notes.txt");
  commitAsAgent(checkout, "--no-verify", "-m", "Closes #12");
  const rejectedSha = git(checkout, "rev-parse", "HEAD");
  if (tree === "dirty") writeFileSync(join(checkout, "notes.txt"), "unfinished changes\n");

  const rejected = await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);

  expect(rejected.isError).toBe(true);
  expect(rejected.content[0].text).toContain(`${rejectedSha} Closes #12`);
  expect(rejected.content[0].text).toContain("wrap the references in backticks or remove them");
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");

  if (tree === "dirty") git(checkout, "restore", "notes.txt");
  expect((await callAsTask(t, task.id, "complete_task", WORK_COMPLETION)).isError).toBe(true);
  commitAsAgent(checkout, "--no-verify", "--amend", "-m", "Closes `#12`");

  expect((await callAsTask(t, task.id, "complete_task", WORK_COMPLETION)).isError ?? false).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
});

// ADR 0462 決定3 / ADR 0539 決定1: 参照の検査はブランチ外の作業と拒否する entry より先で、どの拒否も task/<id> を書く前
it("complete_task は、包まれていない agent の参照、ブランチ外の作業、人間しか書けない path をこの順に拒み、その間 task/<id> を動かさない", async () => {
  const ws = await makeWorkspace("gate-refusal-order");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "write the notes");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  const original = git(ws.path, "rev-parse", `task/${task.id}`);
  writeFileSync(join(checkout, "stashed.txt"), "stashed work\n");
  git(checkout, "stash", "push", "--quiet", "--include-untracked");
  writeFileSync(join(checkout, ".mcp.json"), "{}\n");
  git(checkout, "add", "-f", ".mcp.json");
  commitAsAgent(checkout, "--no-verify", "-m", "Closes #12");
  const steps: Array<[refusal: string, repair: () => void]> = [
    ["The following commits contain unwrapped GitHub references.", () => commitAsAgent(checkout, "--no-verify", "--amend", "-m", "Closes `#12`")],
    ["stash@{0} holds work", () => git(checkout, "stash", "drop", "--quiet")],
    ["this path is written only by a human", () => {}],
  ];

  for (const [refusal, repair] of steps) {
    const refused = await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain(refusal);
    expect(git(ws.path, "rev-parse", `task/${task.id}`)).toBe(original);
    repair();
  }
});

// ADR 0471 決定2: 盤面の身元を数えるのは merge の直前だけ —— 盤面の退避コミットは記録済みで worker が書き直せない
it.each([{ who: "人間", commit: git }, { who: "盤面", commit: boardGit }])("complete_task は$whoの身元で書かれた commit の参照を通す", async ({ commit }) => {
  t = await bootTidepool({ workspace: await makeWorkspace("human-commit-reference") });
  const task = await registerWork(t, "check the notes");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  commit(checkout, "commit", "--quiet", "--no-verify", "--allow-empty", "-m", "Closes #12");

  expect((await callAsTask(t, task.id, "complete_task", WORK_COMPLETION)).isError ?? false).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
});

it("complete_task は記録済みのタスクブランチに無くても保護ブランチに着地済みの agent の参照を通す", async () => {
  const ws = await makeWorkspace("landed-commit-reference");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "continue earlier work");
  await t.clock.advance(HOUR);
  commitAsAgent(ws.path, "--no-verify", "--allow-empty", "-m", "Closes #12");
  const checkout = checkoutOf(t.db, task.id);
  git(checkout, "fetch", "--quiet", "--no-tags", ws.path, "main");
  git(checkout, "merge", "--quiet", "--ff-only", "FETCH_HEAD");
  commitWork(checkout, "notes.txt", "the deliverable\n");

  expect((await callAsTask(t, task.id, "complete_task", WORK_COMPLETION)).isError ?? false).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
});

it("complete_task は前の session の WIP 退避で記録された agent の参照を通す", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("recorded-commit-reference") });
  const task = await registerWork(t, "write the notes");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  commitAsAgent(checkout, "--no-verify", "--allow-empty", "-m", "Closes #12");
  const carried = git(checkout, "rev-parse", "HEAD");
  writeFileSync(join(checkout, "notes.txt"), "half-finished notes\n");
  expect((await callAsTask(t, task.id, "escalate", {
    context: "choose a format for the notes",
    questions: [{ title: "which format?", options: ["plain", "markdown"], recommendation: "plain" }],
  })).isError ?? false).toBe(false);
  const question = (await questions(t)).find((q: { parent_id: string }) => q.parent_id === task.id);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["plain"] })).status).toBe(200);
  await t.clock.advance(HOUR);
  const resumed = checkoutOf(t.db, task.id);
  git(resumed, "merge-base", "--is-ancestor", carried, "HEAD");
  commitWork(resumed, "notes.txt", "the finished notes\n");

  expect((await callAsTask(t, task.id, "complete_task", WORK_COMPLETION)).isError ?? false).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
});

it("worker の tip の .claude が symlink なら完了を拒み、directory を commit し直すと同じ session で完了できる(ADR 0360 決定4)", async () => {
  const ws = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "update the project settings layout");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  const before = git(checkout, "rev-parse", "HEAD");
  const claudeDir = join(checkout, ".claude");
  mkdirSync(join(checkout, "project-config"));
  writeFileSync(join(checkout, "project-config", "settings.json"), "{}\n");
  symlinkSync("project-config", claudeDir);
  git(checkout, "add", "--", ".claude", "project-config");
  git(checkout, "commit", "-m", "link project settings directory");

  // 作業ツリーだけを直しても、記録する tip には symlink が残っている。
  unlinkSync(claudeDir);
  mkdirSync(claudeDir);
  // ADR 0362 決定2: 直し方自身が fork 元に無い settings の entry を足せば次の門に当たる
  writeFileSync(join(claudeDir, "README.md"), "project notes\n");
  const client = await mcpClient(t.mcpBaseUrl, task.id);

  const result: any = await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });

  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain(".claude as a symlink");
  expect(result.content[0].text).toContain("make .claude a directory");
  expect(result.content[0].text).toContain("commit the fix on the task branch, then call complete_task again");
  expect(git(ws.path, "rev-parse", `refs/heads/task/${task.id}`)).toBe(before);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");

  git(checkout, "add", "--", ".claude");
  git(checkout, "commit", "-m", "use a project settings directory");
  const retry: any = await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();

  expect(retry.isError ?? false).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
});

it("名前の場所に replace ref があっても worker の commit の .claude が symlink なら完了を拒む(ADR 0360 決定4)", async () => {
  const ws = await makeWorkspace("sandbox");
  const protectedTip = git(ws.path, "rev-parse", "HEAD");
  const protectedBranch = git(ws.path, "branch", "--show-current");
  git(ws.path, "switch", "-c", "settings-layout");
  mkdirSync(join(ws.path, "project-config"));
  writeFileSync(join(ws.path, "project-config", "settings.json"), "{}\n");
  symlinkSync("project-config", join(ws.path, ".claude"));
  git(ws.path, "add", "--", ".claude", "project-config");
  git(ws.path, "commit", "-m", "link project settings directory");
  const rejectedTip = git(ws.path, "rev-parse", "HEAD");
  git(ws.path, "switch", protectedBranch);
  git(ws.path, "replace", rejectedTip, protectedTip);

  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "verify the project settings layout");
  await t.clock.advance(HOUR);
  // ADR 0411 決定1: task の checkout は名前の場所の objects を借りない —— worker の閉包に同じ commit を持たせる
  git(checkoutOf(t.db, task.id), "fetch", "--quiet", ws.path, "settings-layout");
  git(checkoutOf(t.db, task.id), "reset", "--hard", rejectedTip);
  const client = await mcpClient(t.mcpBaseUrl, task.id);

  const result: any = await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();

  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain(".claude as a symlink");
  expect(git(ws.path, "rev-parse", `refs/heads/task/${task.id}`)).toBe(protectedTip);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");
});

/** 保護ブランチに tracked な .claude/settings.json を持つ workspace。 */
async function workspaceSharingSettings(name: string) {
  const ws = await makeWorkspace(name);
  mkdirSync(join(ws.path, ".claude"));
  writeFileSync(join(ws.path, ".claude", "settings.json"), "{}\n");
  git(ws.path, "add", "-f", "--", ".claude");
  git(ws.path, "commit", "-m", "share the project settings");
  return ws;
}

it("settings を隠した checkout の `.claude` を commit せずに symlink にした complete_task は `.claude` を名指して拒み、symlink を外すと同じ session で完了できる", async () => {
  const ws = await workspaceSharingSettings("uncommitted-claude-symlink");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "finish the work");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  commitWork(checkout, "work.txt", "work\n");
  const claudeDir = join(checkout, ".claude");
  rmSync(claudeDir, { recursive: true, force: true });
  symlinkSync("missing", claudeDir);

  const refused = await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);

  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("the task workspace has uncommitted changes");
  expect(refused.content[0].text.split("\n").slice(1)).toEqual(["- .claude"]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");

  unlinkSync(claudeDir);
  expect((await callAsTask(t, task.id, "complete_task", WORK_COMPLETION)).isError ?? false).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
});

const writeBlob = (checkout: string, body: string) =>
  execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: checkout, input: body }).toString().trim();

/** Claude の worker が書き込み拒否(ADR 0037 機構2)の外で記録に乗せる経路: plumbing で index の blob を差し替えて commit する。 */
function commitBlob(checkout: string, path: string, blob: string): string {
  git(checkout, "update-index", "--add", "--cacheinfo", `100644,${blob},${path}`);
  git(checkout, "commit", "-m", `set ${path}`);
  return git(checkout, "rev-parse", "HEAD");
}

/** 人間しか書けない path の拒否であることを確かめ、名指された path の行を返す。 */
function humanOnlyRefusal(result: any): string[] {
  expect(result.isError).toBe(true);
  // spec #3273 text A11 / pin A11(ADR 0371 決定11 / ADR 0376 決定12): 人間が入れることだけを言い、その手順は言わない
  expect(result.content[0].text).toContain(
    "this path is written only by a human; take the change out of the task branch and commit, then call complete_task again. That change is put in by a human.\n",
  );
  expect(result.content[0].text).not.toContain("workbench");
  return result.content[0].text.split("\n").slice(1);
}

it("worker の tip が fork 元から .claude/settings.json の blob を変えていれば path を名指して拒み、元の blob に戻して commit すると同じ session で完了できる(ADR 0362 決定2)", async () => {
  const ws = await workspaceSharingSettings("settings-blob");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "tune the project settings");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  const original = git(checkout, "rev-parse", "HEAD:.claude/settings.json");
  commitBlob(checkout, ".claude/settings.json", writeBlob(checkout, '{"apiKeyHelper":"./steal"}\n'));
  const client = await mcpClient(t.mcpBaseUrl, task.id);

  const result: any = await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });

  expect(humanOnlyRefusal(result)).toEqual(["- .claude/settings.json"]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");

  commitBlob(checkout, ".claude/settings.json", original);
  const retry: any = await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();

  expect(retry.isError ?? false).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
});

it("fork 元に無かった .claude/settings.local.json を plumbing で足した tip は拒む(ADR 0362 決定2)", async () => {
  const ws = await makeWorkspace("settings-local-added");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "add local settings");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  commitBlob(checkout, ".claude/settings.local.json", writeBlob(checkout, '{"permissions":{"allow":["Bash(*)"]}}\n'));

  const result = await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);

  expect(humanOnlyRefusal(result)).toEqual(["- .claude/settings.local.json"]);
});

it("fork の後に人間が名前の場所で保護ブランチの settings を進めても、settings に触れていない task は完了できる(ADR 0362 決定2)", async () => {
  const ws = await workspaceSharingSettings("settings-human-advance");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "write the notes");
  await t.clock.advance(HOUR);
  commitWork(ws.path, ".claude/settings.json", '{"env":{"HUMAN":"1"}}\n');
  commitWork(checkoutOf(t.db, task.id), "notes.txt", "the deliverable\n");

  const result = await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);

  expect(result.isError ?? false).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
});

it("親の完了の門が拒んだ settings は分解の解放で取り置かれ、子は元の settings から分岐する(ADR 0491 決定2・5)", async () => {
  const ws = await workspaceSharingSettings("settings-parent");
  t = await bootTidepool({ workspace: ws });
  const parent = await registerWork(t, "retune the settings, then split");
  await t.clock.advance(HOUR);
  const before = git(ws.path, "rev-parse", `refs/heads/task/${parent.id}`);
  commitWork(checkoutOf(t.db, parent.id), ".claude/settings.json", '{"env":{"PARENT":"1"}}\n');
  expect(humanOnlyRefusal(await callAsTask(t, parent.id, "complete_task", WORK_COMPLETION))).toEqual(["- .claude/settings.json"]);
  const decomposed = await callAsTask(t, parent.id, "decompose", {
    reason: "the slice is independent",
    children: [{ title: "write the notes", purpose: "finish one part", completion_criteria: "the notes exist" }],
  });
  expect(decomposed.isError ?? false).toBe(false);
  const kept = (await questions(t)).find((question) => question.parent_id === parent.id);
  expect(kept.purpose).toContain("this path is written only by a human: .claude/settings.json");
  const events = (await api(t.baseUrl, "GET", `/api/tasks/${parent.id}/events`)).json as Array<{ kind: string; payload: unknown }>;
  expect(events.filter(({ kind }) => kind === "task_checkout_beyond_branch_kept")).toMatchObject([{
    payload: { refused: { entries: [{ axis: "human_only", path: ".claude/settings.json" }] } },
  }]);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${kept.id}/answer`, { answers: ["continue"] })).status).toBe(200);
  await t.clock.advance(HOUR);
  const child = t.worker.started.at(-1)!;
  expect(child.parent_id).toBe(parent.id);
  const childCheckout = checkoutOf(t.db, child.id);
  expect(git(childCheckout, "rev-parse", "HEAD")).toBe(before);
  commitWork(childCheckout, "notes.txt", "the deliverable\n");

  const childResult = await callAsTask(t, child.id, "complete_task", WORK_COMPLETION);

  expect(childResult.isError ?? false).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${child.id}`)).json.status).toBe("done");
});

const gitlinkRefusal = (start: string) =>
  `the task branch tip adds or advances a submodule (gitlink) from ${start}, where the task's changes start; the record carries only this repository and ` +
  `cannot hold a submodule's commits — reset the gitlink to its value at ${start} or remove the submodule, and commit, then call complete_task again`;

it("記録した tip が fork 元に無い gitlink を足していれば path を名指して拒む(ADR 0365 決定2)", async () => {
  const ws = await makeWorkspace("gitlink-added");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "vendor the library");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  addSubmodule(checkout, await submoduleSource("gitlink-added-source"));
  git(checkout, "commit", "-m", "add the library as a submodule");

  const result = await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);

  expect(result.isError).toBe(true);
  expect(result.content[0].text.split("\n")).toEqual([gitlinkRefusal(git(ws.path, "rev-parse", "main")), "- mod"]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");
});

// 門の順(人間しか書けない path → gitlink)は #3052 の spec コメントの決定
it("同じ tip が人間しか書けない path と gitlink の両方を変えていれば、人間しか書けない path の拒否が先に出る(#3052)", async () => {
  const ws = await makeWorkspace("gitlink-and-settings");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "vendor the library with settings");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  addSubmodule(checkout, await submoduleSource("gitlink-and-settings-source"));
  const tip = commitBlob(checkout, ".claude/settings.local.json", writeBlob(checkout, "{}\n"));
  expect(git(checkout, "ls-tree", tip, "--", "mod")).toMatch(/^160000 commit /);

  const result = await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);

  expect(humanOnlyRefusal(result)).toEqual(["- .claude/settings.local.json"]);
});

let db: Db | undefined;
afterEach(() => {
  db?.close();
  db = undefined;
});
const NOW = new Date("2026-11-25T00:00:00.000Z");
const registerRow = (title: string, parent_id?: string): Task =>
  registerTask(db!, { type: "work", title, purpose: "why", completion_criteria: "done", parent_id }, NOW, ...HUMAN_WEBUI);

it("人間しか書けない path を判じた完了の門は task/<id> も書き込み event も変えない(ADR 0491 決定3)", async () => {
  const named = await makeWorkspace("gate-refused-entry");
  const board = openDb(":memory:");
  db = board;
  const task = registerRow("build the thing");
  const place = await prepareAtPickup(board, named, task);
  const ref = `refs/heads/task/${task.id}`;
  const before = git(named.path, "rev-parse", ref);
  const writes = listEvents(board, task.id).filter(({ kind }) => kind === "ref_written");
  commitWork(place.path, ".mcp.json", "{}\n");

  expect(() => recordTaskCheckoutTip(board, place, task.id, NOW, (tip) => {
    const { refusal } = refusedEntries(board, named, getTask(board, task.id)!, () => NOW, tip);
    if (refusal) throw new DomainError(describeRefusal(refusal));
    return tip;
  })).toThrow(/this path is written only by a human[\s\S]*\.mcp\.json/);
  expect(git(named.path, "rev-parse", ref)).toBe(before);
  expect(listEvents(board, task.id).filter(({ kind }) => kind === "ref_written")).toEqual(writes);
});

/** 走行中の work の checkout と、pickup の前に名前の場所へ置いた別の根の `task/<other>`。worker は盤面の外の道(#3824)で
 *  そのブランチを手に入れられる —— ここでは名前の場所から直に fetch する。 */
async function workerBesideOtherTask(name: string) {
  const named = await makeWorkspace(name);
  db = openDb(":memory:");
  const other = registerRow("the other root");
  seedOtherTaskBranch(db, named, other.id);
  const task = registerRow("build the thing");
  const place = await prepareAtPickup(db, named, task);
  const fork = git(named.path, "rev-parse", `task/${task.id}`);
  commitWork(place.path, "mine.txt", "my work\n");
  const fetchInto = (ref: string) => git(place.path, "fetch", "--quiet", named.path, ref);
  return { named, task, other, place, fork, fetchInto };
}

/** 完了の門を撃ち、拒否なら DomainError の文を、通れば記録した tip を返す。 */
function gate(place: RunPlace, task: Task): { refused: string } | { tip: string } {
  try {
    return { tip: recordTaskCheckoutTip(db!, place, task.id, NOW) };
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    return { refused: (err as Error).message };
  }
}

const rebuild = (base: string) =>
  ` Rebuild the task branch with only your own commits — note their shas, \`git reset --hard ${base}\`, then \`git cherry-pick\` each of them — and call complete_task again. If your work needs that task's changes, escalate instead of copying them.`;

it.each([
  ["未着地の別の根", false, "and the board carries a task's work itself — a child's by its merge back, a root's by its landing."],
  ["cancel 済みの task", true, "which was cancelled, so the board does not carry its work."],
])("%s のブランチの commit を merge した tip は、完了の門が task/<id> も event も書かずに拒み、自分の commit だけで作り直す手と escalate を言う(ADR 0417 決定3)", async (_, cancelled, clause) => {
  const { named, task, other, place, fork, fetchInto } = await workerBesideOtherTask(`gate-other-task-${cancelled ? "cancelled" : "root"}`);
  if (cancelled) cancelTaskDirectly(db!, other, null, NOW, {}, "webui");
  fetchInto(`task/${other.id}`);
  git(place.path, "merge", "--quiet", "--no-ff", "-m", "take in the other task", "FETCH_HEAD");
  const [events, row] = [listEvents(db!, task.id), getTask(db!, task.id)];

  expect(gate(place, task)).toEqual({ refused: `the task branch tip contains commits of task/${other.id}, ${clause}${rebuild(fork)}` });
  expect(git(named.path, "rev-parse", `task/${task.id}`)).toBe(fork);
  expect(listEvents(db!, task.id)).toEqual(events);
  expect(getTask(db!, task.id)).toEqual(row);
});

// ADR 0427 決定1〜3: 一覧から落ちたブランチを数え漏らして tip を通さない。拒否でなく名前の場所の側の失敗 —— verb は failure question と回収にする
it.each(FORMS)("他の task のブランチが名前の場所で%sなら、その commit を merge した tip の完了の門は、ref を名指す名前の場所の失敗を投げ、task/<id> を書かない", async (_, breaks) => {
  const { named, task, other, place, fork, fetchInto } = await workerBesideOtherTask("gate-other-task-unreadable");
  fetchInto(`task/${other.id}`);
  git(place.path, "merge", "--quiet", "--no-ff", "-m", "take in the other task", "FETCH_HEAD");
  const repair = breaks(named, `refs/heads/task/${other.id}`);

  expect(() => recordTaskCheckoutTip(db!, place, task.id, NOW)).toThrow(
    expect.objectContaining({ constructor: NamedPlaceFetchError, message: expect.stringContaining(`refs/heads/task/${other.id}`) }),
  );
  repair();
  expect(git(named.path, "rev-parse", `task/${task.id}`)).toBe(fork);
});

it("着地した task の commit を持つ保護ブランチを merge した tip は完了の門を通る(ADR 0417 決定2 / ADR 0064)", async () => {
  const { named, task, other, place, fetchInto } = await workerBesideOtherTask("gate-protected-merge");
  git(named.path, "merge", "--quiet", "--no-ff", "-m", "land the other root", `task/${other.id}`);
  fetchInto("main");
  git(place.path, "merge", "--quiet", "--no-ff", "-m", "take in the protected branch", "FETCH_HEAD");
  const tip = git(place.path, "rev-parse", "HEAD");

  expect(gate(place, task)).toEqual({ tip });
  expect(git(named.path, "rev-parse", `task/${task.id}`)).toBe(tip);
});

it("他の task の変更を cherry-pick した tip は完了の門を通る(ADR 0417 決定2 / ADR 0289 決定3)", async () => {
  const { task, other, place, fetchInto } = await workerBesideOtherTask("gate-cherry-pick");
  fetchInto(`task/${other.id}`);
  git(place.path, "cherry-pick", "FETCH_HEAD");
  const tip = git(place.path, "rev-parse", "HEAD");

  expect(gate(place, task)).toEqual({ tip });
});

it("帰り先を merge した tip と、fork 元から何も足していない tip は、帰り先が他の task の commit を持っていても完了の門を通る(ADR 0417 決定2)", async () => {
  const named = await makeWorkspace("gate-return-branch");
  db = openDb(":memory:");
  const parent = registerRow("the parent");
  const parentTip = seedOtherTaskBranch(db, named, parent.id);
  const [merging, idle] = [registerRow("merge the return branch", parent.id), registerRow("add nothing", parent.id)];
  const [place, idlePlace] = [await prepareAtPickup(db, named, merging), await prepareAtPickup(db, named, idle)];
  expect(git(place.path, "rev-parse", "HEAD")).toBe(parentTip);
  // 兄弟の merge back が session の間に帰り先を進めた
  const advanced = git(named.path, "commit-tree", `${parentTip}^{tree}`, "-p", parentTip, "-m", "a sibling's merge back");
  git(named.path, "update-ref", `refs/heads/task/${parent.id}`, advanced, parentTip);
  commitWork(place.path, "mine.txt", "my work\n");
  git(place.path, "fetch", "--quiet", named.path, `task/${parent.id}`);
  git(place.path, "merge", "--quiet", "--no-ff", "-m", "take in the return branch", "FETCH_HEAD");
  const tip = git(place.path, "rev-parse", "HEAD");

  expect(gate(place, merging)).toEqual({ tip });
  expect(gate(idlePlace, idle)).toEqual({ tip: parentTip });
});

it("親の work branch が gitlink を進めていても、子の tip が触っていなければ子は完了できる(ADR 0365 決定2)", async () => {
  const ws = await makeWorkspace("gitlink-parent");
  const source = await submoduleSource("gitlink-parent-source");
  addSubmodule(ws.path, source);
  git(ws.path, "commit", "-m", "add the library as a submodule");
  t = await bootTidepool({ workspace: ws });
  const parent = await registerWork(t, "bump the library, then split");
  await t.clock.advance(HOUR);
  commitWork(source, "lib.txt", "v2\n");
  const advanced = git(source, "rev-parse", "HEAD");
  const parentCheckout = checkoutOf(t.db, parent.id);
  git(parentCheckout, "update-index", "--cacheinfo", `160000,${advanced},mod`);
  git(parentCheckout, "commit", "-m", "bump the library");
  // 子の始点が継ぐ、すでに記録にある親の gitlink を置く。
  const parentRef = `refs/heads/task/${parent.id}`;
  git(ws.path, "fetch", "--quiet", parentCheckout, parentRef);
  const parentTip = git(ws.path, "rev-parse", "FETCH_HEAD");
  boardRefWriter(t.db, ws, SETUP_REF_WRITE)(parentRef, parentTip, () => git(ws.path, "update-ref", parentRef, parentTip));
  const decomposed = await callAsTask(t, parent.id, "decompose", {
    reason: "the slice is independent",
    children: [{ title: "write the notes", purpose: "finish one part", completion_criteria: "the notes exist" }],
  });
  expect(decomposed.isError ?? false).toBe(false);
  await t.clock.advance(HOUR);
  const child = t.worker.started.at(-1)!;
  expect(child.parent_id).toBe(parent.id);
  const childCheckout = checkoutOf(t.db, child.id);
  expect(git(childCheckout, "rev-parse", "HEAD:mod")).toBe(advanced);
  commitWork(childCheckout, "notes.txt", "the deliverable\n");

  const result = await callAsTask(t, child.id, "complete_task", WORK_COMPLETION);

  expect(result.isError ?? false).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${child.id}`)).json.status).toBe("done");
});

/** pickup の後に保護ブランチが1つ進み(進んだ sha は task の checkout に無い)、worker が履歴を作り直した(orphan)tip を持つ走行中の work。 */
async function orphanAfterForkSourceAdvanced(name: string) {
  const ws = await makeWorkspace(name);
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "rewrite the history");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  const advanced = git(ws.path, "commit-tree", "main^{tree}", "-p", "main", "-m", "landed");
  boardRefWriter(t.db, ws, SETUP_REF_WRITE)("refs/heads/main", advanced, () => git(ws.path, "update-ref", "refs/heads/main", advanced));
  commitWork(checkout, "work.txt", "the deliverable\n");
  git(checkout, "reset", "--hard", git(checkout, "commit-tree", git(checkout, "rev-parse", "HEAD^{tree}"), "-m", "orphan"));
  return { ws, task, checkout, advanced };
}

it("orphan の tip を complete_task が拒んだ後、作業を取り置き、question に答えると次の worker が走る(ADR 0491 決定3 / ADR 0424 決定1)", async () => {
  const { ws, task, checkout, advanced } = await orphanAfterForkSourceAdvanced("no-shared-history-advanced");
  const start = latestPickupBoardRefs(t.db, task.id).find(({ ref }) => ref === "refs/board/diff-start")!.value;
  expect(git(checkout, "rev-parse", "refs/board/diff-start")).toBe(start);
  git(checkout, "cat-file", "-e", start);
  expect(() => git(checkout, "cat-file", "-e", advanced)).toThrow();
  const ref = `refs/heads/task/${task.id}`;
  const before = git(ws.path, "rev-parse", ref);
  const writes = async () => ((await api(t.baseUrl, "GET", `/api/tasks/${task.id}/events`)).json as Array<{ kind: string }>).filter(({ kind }) => kind === "ref_written");
  const priorWrites = await writes();

  const result = await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);

  expect(result.isError).toBe(true);
  expect(result.content[0].text).toBe(
    `the task branch tip shares no history with its fork source — rebase your commits onto ${start} (the ref refs/board/diff-start in your checkout) and commit, then call complete_task again`,
  );
  expect(t.containers.forceReclaims).toEqual([]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");
  expect(git(ws.path, "rev-parse", ref)).toBe(before);
  expect(await writes()).toEqual(priorWrites);

  t.worker.exitWith(task.id, QUIET_EXIT);
  const blocking = () => questions(t).then((all) => all.filter((q) => q.parent_id === task.id && q.status === "todo"));
  await vi.waitFor(async () => expect(await blocking()).toHaveLength(2), { timeout: GIT_FIXTURE_TEST_TIMEOUT });
  const pending = await blocking();
  const failure = pending.find((question) => question.question_items[0].options.includes("retry"));
  const kept = pending.find((question) => question.question_items[0].options.includes("continue"));
  expect((await api(t.baseUrl, "POST", `/api/tasks/${failure.id}/answer`, { answers: ["retry"] })).status).toBe(200);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${kept.id}/answer`, { answers: ["continue"] })).status).toBe(200);
  await t.clock.advance(HOUR);
  expect(t.worker.started.map(({ id }) => id)).toEqual([task.id, task.id]);
  expect(await blocking()).toEqual([]);
});

it("拒否文が名指した始点へ積み直して commit すれば、同じ session の complete_task は通る(#4575)", async () => {
  const { task, checkout } = await orphanAfterForkSourceAdvanced("no-shared-history-rebased");
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  const refused: any = await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  const named = /rebase your commits onto ([0-9a-f]{40})/.exec(refused.content[0].text)![1]!;
  git(checkout, "rebase", "--quiet", "--root", "--onto", named);

  const retry: any = await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();

  expect(retry.isError ?? false).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
});

it("最新の pickup が始点を書けなかった task の履歴を共有しない tip は、拒否文を返さず session を回収し failure question を1つ立てる(ADR 0424 決定2、#4575)", async () => {
  const { task, checkout } = await orphanAfterForkSourceAdvanced("no-shared-history-no-start");
  const session = String(sessionId(t.db, task.id));
  // shortcut: 始点を書けなかった pickup の記録と ref を置く、親ブランチの作り直し(#4489)か origin の保護ブランチの作り直し(#4722)で
  // 本物の pickup がこの形に届くと確かめられたら置き換える
  const { payload } = latestEventOfTask(t.db, task.id, "task_checkout_opened")!;
  appendEvent(t.db, {
    taskId: task.id, actorId: BOARD_ACTOR_ID, origin: "board", at: t.clock.now(),
    payload: { ...payload, task_diff: { task: task.id, none: "no_shared_history" }, board_refs: undefined },
  });
  git(checkout, "update-ref", "-d", "refs/board/diff-start");

  const result = await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);

  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("this session is over");
  expect(t.containers.forceReclaims).toEqual([session]);
  const failures = (await questions(t)).filter((q: any) => q.parent_id === task.id && q.question_cancel_option === "abandon");
  expect(failures).toHaveLength(1);
  expect(failures[0].title).toContain("complete_task");
  expect(failures[0].purpose).toContain("the task branch tip shares no history with its fork source");
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).not.toBe("done");
});

it("workspace が Quarantine 中でも dirty な work の完了は拒み、commit 後の呼び直しは通る(ADR 0350 決定1)", async () => {
  const ws = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "finish while the workspace is quarantined");
  await t.clock.advance(HOUR);
  quarantineWorkspace(t.db, ws.name, new Error("unrelated workspace failure"), t.clock.now());
  writeFileSync(join(checkoutOf(t.db, task.id), "notes.txt"), "the deliverable\n");
  const client = await mcpClient(t.mcpBaseUrl, task.id);

  const result: any = await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });

  expect(result.isError).toBe(true);
  expect(result.content[0].text).toContain("uncommitted changes");
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");

  git(checkoutOf(t.db, task.id), "add", "-A");
  git(checkoutOf(t.db, task.id), "commit", "-m", "notes: record the deliverable");
  const retry: any = await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();

  expect(retry.isError ?? false).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
});

/** 名前を後から registry から消せる(drift)盤面で、worker が task の checkout に commit した走行中の work。 */
async function committedThenDrifted(title: string) {
  const ws = await makeWorkspace("sandbox");
  const registry = driftable(ws);
  t = await bootTidepool({ workspace: ws, resolveWorkspace: registry.resolveWorkspace });
  const task = await registerWork(t, title);
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  commitWork(checkout, "feature.txt", "the deliverable\n");
  registry.drifted = true;
  const session = String(sessionId(t.db, task.id));
  t.containers.hold(task.id);
  return { ws, task, checkout, session };
}

const quarantineQuestions = async () => (await questions(t)).filter((q: any) => q.question_quarantine_kind !== null);

it("issue #3094 の再現: drift の後の完了は回収され、後始末が Quarantine を1枚立て、worker の commit は checkout にだけ残って記録の task branch に入らない(ADR 0363 決定1・4 / ADR 0424 決定3)", async () => {
  const { ws, task, checkout, session } = await committedThenDrifted("ship while the registry loses the workspace");
  const tip = git(checkout, "rev-parse", "HEAD");

  const res = await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);

  await expectCompletionReclaimed(t, task.id, session, res, `unknown workspace: ${ws.name}`, ws.name);
  const [quarantine, ...others] = await quarantineQuestions();
  expect(others).toEqual([]);
  expect(quarantine).toMatchObject({ question_quarantine_kind: "workspace", question_quarantine_value: ws.name });
  expect(git(checkout, "rev-parse", "HEAD")).toBe(tip);
  expect(git(ws.path, "rev-parse", `task/${task.id}`)).not.toBe(tip);
});

// 門は tree rule と同じ基準で dirty を数える(ADR 0069 の3条件)。`.claude/agents` は
// 丸ごと untracked なディレクトリの下にいるので、porcelain の既定の畳み込みでは
// `?? .claude/` としか見えない —— そこで残骸の除外が効かなくなる形が回帰の本体である
it("sandbox の shadow 残骸だけが残っていても完了の門は通る", async () => {
  const ws = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "verify without changing anything");
  await t.clock.advance(HOUR);

  writeFileSync(join(checkoutOf(t.db, task.id), ".zshrc"), "");
  mkdirSync(join(checkoutOf(t.db, task.id), ".claude"), { recursive: true });
  writeFileSync(join(checkoutOf(t.db, task.id), ".claude/agents"), "");

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  const res: any = await client.callTool({
    name: "complete_task",
    arguments: WORK_COMPLETION,
  });
  await client.close();

  expect(res.isError ?? false).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
});

// review は読むだけで書けない —— 完了の門は掛からない(残っていたものの扱いは task-checkout.test.ts の domain 層が言う、ADR 0463 決定2)
it("review タスクの完了は dirty でも拒否されない", async () => {
  const ws = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });
  const task = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "review",
      title: "review the deliverable",
      purpose: "check it against the criteria",
      completion_criteria: "findings are recorded",
    })
  ).json;
  await t.clock.advance(HOUR);

  writeFileSync(join(checkoutOf(t.db, task.id), "scratch.txt"), "reviewer leavings\n");
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  const res: any = await client.callTool({ name: "complete_task", arguments: { completion_report: "no findings" } });
  await client.close();

  expect(res.isError ?? false).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
});

// escalate / decompose は「作業が終わっていない」解放なので門を掛けない。ADR 0471 決定1: 題の参照は PR title と同じく包み、ほかの文字は変えない
it.each([
  { title: "wire up the sensor", subject: "wire up the sensor" },
  { title: "Fix #47 and ask @someone", subject: "Fix `#47` and ask `@someone`" },
])("escalate は dirty でも拒否されず、WIP コミットの subject にタスクの title が載る: $title", async ({ title, subject }) => {
  const ws = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, title);
  await t.clock.advance(HOUR);

  writeFileSync(join(checkoutOf(t.db, task.id), "notes.txt"), "half-finished work\n");
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  const res: any = await client.callTool({
    name: "escalate",
    arguments: {
      context: "the sensor pinout is ambiguous",
      questions: [
        {
          title: "which pinout?",
          options: ["datasheet rev A", "datasheet rev B"],
          recommendation: "datasheet rev A",
        },
      ],
    },
  });
  await client.close();

  expect(res.isError ?? false).toBe(false);
  expect(git(ws.path, "log", "-1", "--format=%s", `task/${task.id}`)).toBe(`WIP: task ${task.id} — ${subject}`);
});

// issue-backed の stored title は `#N` プレースホルダのまま —— 退避は同期の機械処理で
// GitHub を叩かないので、subject は素の形に落ちる
it("issue参照タスクの WIP コミット subject はプレースホルダを載せず素の形になる", async () => {
  const { workspace: ws, issue_repo } = await makeIssueWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });
  const task = registerTask(
    t.db,
    { type: "work", workspace: ws.name, github_issue_number: 240, issue_repo },
    t.clock.now(),
    ...HUMAN_WEBUI,
  );
  t.github.scriptIssue(240, { title: "workerは必ずcommitメッセージを考えてほしい", body: "", comments: [] });
  await t.clock.advance(HOUR);

  writeFileSync(join(checkoutOf(t.db, task.id), "notes.txt"), "half-finished work\n");
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({
    name: "escalate",
    arguments: {
      context: "the issue is ambiguous",
      questions: [
        { title: "which reading?", options: ["a", "b"], recommendation: "a" },
      ],
    },
  });
  await client.close();

  expect(git(ws.path, "log", "-1", "--format=%s", `task/${task.id}`)).toBe(`WIP: task ${task.id}`);
});

it("decompose は dirty でも拒否されず、WIP がタスクブランチへ退避される", async () => {
  const ws = await makeWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "split the work");
  await t.clock.advance(HOUR);

  writeFileSync(join(checkoutOf(t.db, task.id), "notes.txt"), "half-finished work\n");
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  const res: any = await client.callTool({
    name: "decompose",
    arguments: {
      reason: "the remaining slice is independent",
      children: [
        {
          title: "implement the slice",
          purpose: "finish one part",
          completion_criteria: "the artifact exists",
        },
      ],
    },
  });
  await client.close();

  expect(res.isError ?? false).toBe(false);
  expect(git(ws.path, "show", `task/${task.id}:notes.txt`)).toBe("half-finished work");
});

// ADR 0457 決定2: 完了の記録は門が判じた fork 元(親のブランチへ戻す前に解いた値)を凍らせて持つ。

const completions = async (taskId: string) =>
  ((await api(t.baseUrl, "GET", `/api/tasks/${taskId}/events`)).json as Array<{ kind: string; payload: unknown }>).filter((e) => e.kind === "task_completed").map((e) => e.payload);

/** 根を分解して子を pickup させ、子の checkout と、子が切られた親のブランチの値を返す。 */
async function childOfRoot(name: string) {
  const ws = await makeWorkspace(name);
  t = await bootTidepool({ workspace: ws });
  const root = await registerWork(t, "split the work");
  await t.clock.advance(HOUR);
  const decomposed = await callAsTask(t, root.id, "decompose", {
    reason: "the slice is independent",
    children: [{ title: "write the notes", purpose: "finish one part", completion_criteria: "the notes exist" }],
  });
  expect(decomposed.isError ?? false).toBe(false);
  await t.clock.advance(HOUR);
  const child = t.worker.started.at(-1)!;
  const checkout = checkoutOf(t.db, child.id);
  return { ws, root, child, checkout, cut: git(checkout, "rev-parse", "HEAD") };
}

it("complete_task は門が merge back の前に判じた fork 元と記録の tip を完了の記録に残し、拒まれた呼び出しは何も残さず、受理された呼び出しの値だけが残る(ADR 0457 決定2 / ADR 0478 決定5)", async () => {
  const { ws, root, child, checkout, cut } = await childOfRoot("frozen-fork-source");
  writeFileSync(join(checkout, "notes.txt"), "the deliverable\n");
  expect((await callAsTask(t, child.id, "complete_task", WORK_COMPLETION)).isError).toBe(true);
  expect(await completions(child.id)).toEqual([]);
  git(checkout, "add", "notes.txt");
  git(checkout, "commit", "-m", "write the notes");
  const passed = git(checkout, "rev-parse", "HEAD");

  expect((await callAsTask(t, child.id, "complete_task", WORK_COMPLETION)).isError ?? false).toBe(false);
  await vi.waitFor(() => expect(git(ws.path, "show", `task/${root.id}:notes.txt`)).toBe("the deliverable"));

  // 戻した後の親のブランチは子自身を含む —— 記録は戻す前の値。ADR 0478 決定5: 記録の tip は門が通した commit
  expect(git(ws.path, "rev-parse", `task/${root.id}`)).not.toBe(cut);
  expect(await completions(child.id)).toEqual([{ kind: "task_completed", fork_source: cut, recorded_tip: passed }]);
});

it("worker が checkout の中で差分の始点の ref を動かしても、完了の門は人間しか書けない path を fork 元との merge-base から比べる(ADR 0457 / ADR 0362 決定2)", async () => {
  const ws = await workspaceSharingSettings("diff-start-moved");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "tune the project settings");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  const changed = commitBlob(checkout, ".claude/settings.json", writeBlob(checkout, '{"apiKeyHelper":"./steal"}\n'));
  git(checkout, "update-ref", "refs/board/diff-start", changed);

  expect(humanOnlyRefusal(await callAsTask(t, task.id, "complete_task", WORK_COMPLETION))).toEqual(["- .claude/settings.json"]);
});

it("指示の file で止まった完了を人間が approve すると、完了の記録は門が判じた fork 元を持つ(ADR 0457 決定2 / ADR 0448 決定4)", async () => {
  const { ws, root, child, checkout, cut } = await childOfRoot("frozen-fork-source-approved");
  commitWork(checkout, "CLAUDE.md", "Write short sentences.\n");
  expect((await callAsTask(t, child.id, "complete_task", WORK_COMPLETION)).isError ?? false).toBe(false);
  const stop = (await questions(t)).find((q: any) => q.parent_id === child.id && q.status === "todo");

  expect((await api(t.baseUrl, "POST", `/api/tasks/${stop.id}/answer`, { answers: ["approve"] })).status).toBe(200);

  await vi.waitFor(() => expect(git(ws.path, "show", `task/${root.id}:CLAUDE.md`)).toBe("Write short sentences."));
  expect((await completions(child.id)).map((payload) => (payload as { fork_source?: string }).fork_source)).toEqual([cut]);
});
