import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { issueRepoOf, registerTask, type Task } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { deleteWorkspace, listWorkspaceViews, updateWorkspace } from "../src/workspace-create.js";
import {
  api,
  bootTidepool,
  checkoutOf,
  commitWork,
  completeIntegrationReviews,
  completeViaMcp,
  GIT_FIXTURE_TEST_TIMEOUT,
  HOUR,
  HUMAN_WEBUI,
  makeLandingWorkspace,
  managementMcpClient,
  markPickedUp,
  type Tidepool,
} from "./harness.js";
import { makeRegistry, setWorkspaceEntry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0546: 盤面が委任された issue に状態の label を付け、記録に揃える。サーバー境界の釘(ADR 0107): 時計を進め、偽の GitHub の issue に残る label を見る。
// どの状態でどの label になるかは tests/issue-state-labels-domain.test.ts が言う。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const MINUTE = 60_000;
const POOL = "🌊 in the pool";
const CI = "⏳ waiting for CI";
const BUILDING = "🦀 fake-worker · building";
const REVIEWING = "🐡 fugu · reviewing";

let t: Tidepool;
let declared: WorkspaceConfig;
/** 登録したときに読んだ repo。宣言を替えても動かない。 */
let issueRepo: string;
let unreadable: boolean;
afterEach(async () => {
  await t?.stop();
});

beforeEach(async () => {
  unreadable = false;
  const { workspace } = await makeLandingWorkspace("reef");
  declared = { ...workspace, issue_state_labels: true };
  issueRepo = issueRepoOf(workspace)!;
});


async function boot(options: Parameters<typeof bootTidepool>[0] = {}): Promise<void> {
  t = await bootTidepool({
    resolveWorkspace: () => {
      if (unreadable) throw new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "workspaces.yaml does not parse" });
      return declared;
    },
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }),
    registryCandidates: { assignees: ["fake-worker"], builtIns: [], workspaces: ["reef"], icons: { "fake-worker": "🦀", fugu: "🐡" } },
    ...options,
  });
}

/** 宣言した repo の issue `number` を委任する。issue には人間の label が1枚付いている。 */
function delegate(number = 7, under: { parent_id?: string; decompose_reason?: string } = {}): Task {
  t.github.scriptIssue(number, { title: "fix login", body: "Fix it.", comments: [] });
  t.github.scriptLabelChange(number, "labeled", "ready-for-agent");
  return registerTask(t.db, { type: "work", workspace: "reef", github_issue_number: number, issue_repo: issueRepo, ...under }, t.clock.now(), ...HUMAN_WEBUI);
}

/** 次の pickup まで時計を進める。label の回もその間に回る。 */
const pickUp = () => t.clock.advance(HOUR);

/** 盤面の label の回を1つ進め、issue に人間の label と `names` だけが残っていることを確かめる。 */
async function expectLabels(names: string[], number = 7): Promise<void> {
  await t.clock.advance(MINUTE);
  await vi.waitFor(() => expect(t.github.labelsOn(number).sort()).toEqual([...names, "ready-for-agent"].sort()));
}

const labelEvents = async (taskId: string) =>
  (await api(t.baseUrl, "GET", `/api/tasks/${taskId}/events`)).json.map(({ payload }: any) => payload).filter(({ kind }: any) => kind.startsWith("issue_labels_"));

const openQuestions = async () => (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((task: any) => task.type === "question" && task.status === "todo");

it("宣言の無い workspace では、task が走っても label を作らず、issue の label も変えない", async () => {
  declared = { ...declared, issue_state_labels: undefined };
  await boot();
  delegate();
  await pickUp();
  expect(t.worker.started).toHaveLength(1);
  await expectLabels([]);
  expect(t.github.labelCalls).toEqual([]);
});

it("実装 → レビュー → CI 待ち → 着地で label が替わって外れ、足してから外し、差が無い回は GitHub に書かない", async () => {
  await boot();
  t.github.scriptCiStatus("pending");
  const root = delegate();
  await expectLabels([POOL]);
  await pickUp();
  await expectLabels([BUILDING]);
  const written = [...t.github.labelCalls];
  await expectLabels([BUILDING]);
  expect(t.github.labelCalls).toEqual(written);

  commitWork(checkoutOf(t.db, root.id), "login.txt", "fixed\n");
  await completeViaMcp(t, root.id);
  await pickUp();
  await expectLabels([REVIEWING]);
  // repo に無い label の add は1度断られ、作ってからもう一度撃つ
  expect(t.github.labelCalls).toEqual([
    `add ${POOL}`, `create ${POOL}`, `add ${POOL}`,
    `add ${BUILDING}`, `create ${BUILDING}`, `add ${BUILDING}`, `remove ${POOL}`,
    `add ${REVIEWING}`, `create ${REVIEWING}`, `add ${REVIEWING}`, `remove ${BUILDING}`,
  ]);

  await completeIntegrationReviews(t, root.id);
  await expectLabels([CI]);
  t.github.scriptCiStatus("success");
  await t.clock.advance(MINUTE);
  await expectLabels([]);
});

it("repo に無い label は決めた色と説明で作り、先にある同名の label はそのまま使い、人間が repo から消した label は要るときに作り直す", async () => {
  await boot();
  const mine = { name: BUILDING, color: "000000", description: "mine" };
  t.github.scriptRepoLabel(mine);
  delegate();
  await pickUp();
  await expectLabels([BUILDING]);
  expect(t.github.repoLabel(BUILDING)).toEqual(mine);

  const second = delegate(8);
  await expectLabels([POOL], 8);
  const pool = { name: POOL, color: "b9dedb", description: expect.stringContaining("tidepool board") };
  expect(t.github.repoLabel(POOL)).toEqual(pool);
  t.github.scriptRepoLabelDeleted(POOL);
  await api(t.baseUrl, "POST", `/api/tasks/${second.id}/cancel`, {});
  await expectLabels([], 8);
  expect(await labelEvents(second.id)).toEqual([]);
  delegate(9);
  await expectLabels([POOL], 9);
  expect(t.github.repoLabel(POOL)).toEqual(pool);
});

it("GitHub に書けなければ task の event に1回だけ残して task も question も動かさず、書けるようになった回で追いついて戻ったと残す", async () => {
  await boot();
  t.github.scriptLabelFailure(new Error("HTTP 403: Resource not accessible by integration"));
  const root = delegate();
  await pickUp();
  await expectLabels([]);

  const failed = { kind: "issue_labels_failed", issue_number: 7, reason: "HTTP 403: Resource not accessible by integration" };
  expect(await labelEvents(root.id)).toEqual([failed]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${root.id}`)).json.status).toBe("in_progress");
  expect(await openQuestions()).toEqual([]);

  t.github.scriptLabelFailure(null);
  await expectLabels([BUILDING]);
  expect(await labelEvents(root.id)).toEqual([failed, { kind: "issue_labels_recovered", issue_number: 7 }]);
});

it("拾われる前の子の issue に書けなければ、その子の event に1回だけ残す", async () => {
  await boot();
  const root = registerTask(t.db, { type: "work", title: "plan", purpose: "p", completion_criteria: "c", workspace: "reef" }, t.clock.now(), ...HUMAN_WEBUI);
  markPickedUp(t.db, root.id, t.clock.now());
  const child = delegate(8, { parent_id: root.id, decompose_reason: "split" });
  expect(child).toMatchObject({ parent_id: root.id, workspace: null });
  t.github.scriptLabelFailure(new Error("HTTP 502"));
  await expectLabels([], 8);
  await expectLabels([], 8);
  expect(await labelEvents(child.id)).toEqual([{ kind: "issue_labels_failed", issue_number: 8, reason: "HTTP 502" }]);
});

it("外せなかった label がまた要るようになれば、GitHub を呼ばずに戻ったと1回だけ残し、次の失敗をまた残す", async () => {
  await boot();
  const root = delegate();
  await expectLabels([POOL]);
  const on = declared;
  const off = { ...on, issue_state_labels: undefined };
  const failed = { kind: "issue_labels_failed", issue_number: 7, reason: "HTTP 502" };
  const recovered = { kind: "issue_labels_recovered", issue_number: 7 };
  t.github.scriptLabelFailure(new Error("HTTP 502"));
  declared = off;
  await expectLabels([POOL]);
  expect(await labelEvents(root.id)).toEqual([failed]);

  const written = [...t.github.labelCalls];
  declared = on;
  await expectLabels([POOL]);
  await expectLabels([POOL]);
  expect(t.github.labelCalls).toEqual(written);
  expect(await labelEvents(root.id)).toEqual([failed, recovered]);

  declared = off;
  await expectLabels([POOL]);
  expect(await labelEvents(root.id)).toEqual([failed, recovered, failed]);
});

it("戻ったと残せなければ最後の label の記録も残り、task が決着していても次の回が戻ったと残す", async () => {
  await boot();
  const root = delegate();
  await expectLabels([POOL]);
  t.github.scriptLabelFailure(new Error("HTTP 502"));
  await api(t.baseUrl, "POST", `/api/tasks/${root.id}/cancel`, {});
  await expectLabels([POOL]);
  const failed = { kind: "issue_labels_failed", issue_number: 7, reason: "HTTP 502" };
  expect(await labelEvents(root.id)).toEqual([failed]);

  // setup のみ: 最後の label を外した後、戻ったと残す前に盤面が落ちた姿
  t.db.exec("CREATE TEMP TRIGGER recovery_fails BEFORE INSERT ON events WHEN NEW.kind = 'issue_labels_recovered' BEGIN SELECT RAISE(ABORT, 'the board fell'); END");
  t.github.scriptLabelFailure(null);
  await expectLabels([]);
  expect(await labelEvents(root.id)).toEqual([failed]);
  t.db.exec("DROP TRIGGER recovery_fails");

  await expectLabels([]);
  expect(await labelEvents(root.id)).toEqual([failed, { kind: "issue_labels_recovered", issue_number: 7 }]);
});

it("label を付けた直後に盤面が落ちて、その間に要らなくなっても、起動し直した盤面が外す", async () => {
  const dir = await tempDir("tidepool-state-labels-");
  await boot({ dir });
  const root = delegate();
  t.github.scriptRepoLabel({ name: POOL, color: "b9dedb", description: "" });
  // GitHub には届いたが、盤面は答えを受け取っていない
  t.github.scriptLabelFailure(new Error("the board fell"), { afterChange: true });
  await expectLabels([POOL]);
  const { github } = t;
  // setup のみ: 落ちている間に決着した姿
  t.db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(root.id);
  await t.stopServer();
  github.scriptLabelFailure(null);

  await boot({ dir, github });

  // 起動の回が揃える —— 時計は進めない
  await vi.waitFor(() => expect(t.github.labelsOn(7)).toEqual(["ready-for-agent"]));
});

it("宣言を戻すと盤面の label だけが外れ、registry が読めない回と、宣言の repo が登録時と食い違う間は何も変えない", async () => {
  await boot();
  delegate();
  await pickUp();
  await expectLabels([BUILDING]);
  const written = [...t.github.labelCalls];
  const on = declared;

  unreadable = true;
  await expectLabels([BUILDING]);
  unreadable = false;
  declared = { ...on, issue_state_labels: undefined, repo: "https://github.com/acme/other.git" };
  await expectLabels([BUILDING]);
  expect(t.github.labelCalls).toEqual(written);

  declared = { ...on, issue_state_labels: undefined };
  await expectLabels([]);
});

it("同じ issue を持つ未着地の task が2つあっても、回のたびに付け外しを繰り返さない", async () => {
  await boot();
  t.github.scriptCiStatus("pending");
  const first = delegate();
  await pickUp();
  commitWork(checkoutOf(t.db, first.id), "login.txt", "fixed\n");
  await completeViaMcp(t, first.id);
  await completeIntegrationReviews(t, first.id);
  await expectLabels([CI]);
  registerTask(t.db, { type: "work", workspace: "reef", github_issue_number: 7, issue_repo: issueRepo, assignee: "human" }, t.clock.now(), ...HUMAN_WEBUI);
  await expectLabels(["🐚 human · building"]);
  const written = [...t.github.labelCalls];
  await expectLabels(["🐚 human · building"]);
  expect(t.github.labelCalls).toEqual(written);
});

it("merge question に hold と答えても、issue には human · merge が残る", async () => {
  await boot({ resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }) });
  t.github.scriptCiStatus("pending");
  const root = delegate();
  await pickUp();
  commitWork(checkoutOf(t.db, root.id), "login.txt", "fixed\n");
  await completeViaMcp(t, root.id);
  await completeIntegrationReviews(t, root.id);
  await expectLabels(["🐚 human · merge"]);
  const [question] = await openQuestions();
  expect(await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["hold"] })).toMatchObject({ status: 200 });
  expect(await openQuestions()).toEqual([]);
  await expectLabels(["🐚 human · merge"]);
});

it("issue_state_labels は HTTP でも管理MCP でも確認なしに宣言へ書かれ、false で消え、一覧に出る", async () => {
  const registryDir = await makeRegistry({ "workspaces.yaml": "lagoon:\n  path: /tmp/lagoon\n  repo: https://github.com/acme/lagoon.git\n" });
  const registry = { dir: registryDir, mode: "purely-local" as const, homeId: TEST_BOARD_HOME };
  const deps = () => ({ db: t.db, clock: t.clock, registry, workspacesBaseDir: t.dir });
  await boot({ workspaceAdmin: { update: (input) => updateWorkspace(input, deps()), list: () => listWorkspaceViews(deps(), "configured") } });
  const yaml = () => readFileSync(join(registryDir, "workspaces.yaml"), "utf8");

  expect(await api(t.baseUrl, "PATCH", "/api/workspaces/lagoon", { issue_state_labels: true })).toMatchObject({ status: 200 });
  expect(yaml()).toContain("issue_state_labels: true");
  const listed = async () => (await api(t.baseUrl, "GET", "/api/workspaces")).json.workspaces.find(({ name }: any) => name === "lagoon").issue_state_labels;
  expect(await listed()).toBe(true);

  const client = await managementMcpClient(t.baseUrl);
  onTestFinished(() => client.close());
  const update = (issue_state_labels: boolean) => client.callTool({ name: "update_workspace", arguments: { name: "lagoon", issue_state_labels } });
  expect((await update(false)).isError ?? false).toBe(false);
  expect(yaml()).not.toContain("issue_state_labels");
  expect(await listed()).toBeUndefined();
  expect((await update(true)).isError ?? false).toBe(false);
  expect(yaml()).toContain("issue_state_labels: true");

  const { tools } = await client.listTools();
  const { description } = (tools.find((tool) => tool.name === "update_workspace") as any).inputSchema.properties.issue_state_labels;
  for (const said of ["public", "agents' names", "when they are running", "waited for a human", "GitHub Actions"]) expect(description).toContain(said);
});

it("workspace の削除は label の残る issue を番号で返して記録を消し、GitHub の label は外さず、残る issue が無ければ応答に何も足さない", async () => {
  const entry = { path: declared.path, repo: declared.repo! };
  const registryDir = await makeRegistry({ "workspaces.yaml": `reef: ${JSON.stringify(entry)}\n` });
  const registry = { dir: registryDir, mode: "purely-local" as const, homeId: TEST_BOARD_HOME };
  await boot({ workspaceAdmin: { delete: (input, refs) => deleteWorkspace(input, { ...refs, db: t.db, clock: t.clock, registry, workspacesBaseDir: t.dir }) } });
  const root = delegate(8);
  delegate(7, { parent_id: root.id, decompose_reason: "split" });
  await expectLabels([POOL], 7);
  await expectLabels([POOL], 8);
  await api(t.baseUrl, "POST", `/api/tasks/${root.id}/cancel`, {});

  const remove = () => api(t.baseUrl, "DELETE", "/api/workspaces/reef", { confirm: true });
  expect(await remove()).toMatchObject({
    status: 200,
    json: { checkout: declared.path, labelled_issues: [{ issue_repo: issueRepo, number: 7 }, { issue_repo: issueRepo, number: 8 }] },
  });
  // 記録が残っていれば、宣言の読める次の回が外す
  await expectLabels([POOL], 7);
  await expectLabels([POOL], 8);

  setWorkspaceEntry(registryDir, "reef", "path", entry.path);
  expect((await remove()).json).toEqual({ checkout: declared.path });
});

it("同じ repo を指す2つの workspace が同じ issue を持ち、label を付けた側の task が取り消されたら、その workspace の削除は issue を返さず、残る側が label を持ち続ける", async () => {
  const entry = { path: declared.path, repo: declared.repo! };
  const registryDir = await makeRegistry({ "workspaces.yaml": `reef: ${JSON.stringify(entry)}\nlagoon: ${JSON.stringify(entry)}\n` });
  const registry = { dir: registryDir, mode: "purely-local" as const, homeId: TEST_BOARD_HOME };
  await boot({
    resolveWorkspace: (name) => ({ ...declared, name: name ?? "reef" }),
    workspaceAdmin: { delete: (input, refs) => deleteWorkspace(input, { ...refs, db: t.db, clock: t.clock, registry, workspacesBaseDir: t.dir }) },
  });
  const first = delegate();
  await expectLabels([POOL]);
  const written = [...t.github.labelCalls];
  registerTask(t.db, { type: "work", workspace: "lagoon", github_issue_number: 7, issue_repo: issueRepo }, t.clock.now(), ...HUMAN_WEBUI);
  await api(t.baseUrl, "POST", `/api/tasks/${first.id}/cancel`, {});
  await expectLabels([POOL]);

  const deleted = await api(t.baseUrl, "DELETE", "/api/workspaces/reef", { confirm: true });
  expect(deleted).toMatchObject({ status: 200 });
  expect(deleted.json).toEqual({ checkout: declared.path });
  await expectLabels([POOL]);
  expect(t.github.labelCalls).toEqual(written);

  // 残る側が管理しているので、「出さない」に戻せば盤面が外す
  declared = { ...declared, issue_state_labels: undefined };
  await expectLabels([]);
});

it("回の途中で workspace が読めなくなったら、残りの issue には label を付けない", async () => {
  await boot();
  delegate(7);
  delegate(8);
  const change = t.github.changeIssueLabels.bind(t.github);
  vi.spyOn(t.github, "changeIssueLabels").mockImplementation((...args) => {
    unreadable = true;
    return change(...args);
  });
  await t.clock.advance(MINUTE);
  await vi.waitFor(() => expect([...t.github.labelsOn(7), ...t.github.labelsOn(8)].filter((name) => name === POOL)).toHaveLength(1));
  await expectLabels([POOL]);
  await expectLabels([], 8);
});
