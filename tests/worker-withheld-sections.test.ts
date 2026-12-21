import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentView } from "../src/agent-create.js";
import {
  api,
  bootClaudeOn,
  bootTidepool,
  callAsTask,
  checkoutOf,
  claudeSpawnOf,
  commitWork,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  makeRemoteBackedWorkspace,
  makeWorkspace,
  poseThroughAudit,
  questions,
  registerWork,
  runNow,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";
import { tempDir } from "./temp-dir.js";

// worker に届けない節(ADR 0493 決定1〜4・7・8): workspace が `.tidepool/worker-instructions.yaml` で宣言した節を、盤面が work の spawn の前に
// task の checkout の file から落とす。git の変更に見せず、運ばず、数えない。保護ブランチの宣言が合わなければ workspace の Quarantine、
// spawn の時点で初めて合わなければその task の失敗にする(ADR 0498 決定4)。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
const eventsOf = async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}/events`)).json as Array<{ kind: string; payload: unknown }>;
/** 開いている workspace の Quarantine の question(server の境界から)。 */
const openWorkspaceQuarantine = async (name: string) =>
  (await questions(t)).find((q: any) => q.question_quarantine_kind === "workspace" && q.question_quarantine_value === name && q.status === "todo");
afterEach(async () => {
  await t?.stop();
});

const GUIDE = "# Guide\n\n## Agent skills\n\n### Issue tracker\n\nUse gh.\n\n### Workflow\n\nRead workflow.md first.\n\n## Testing\n\nRun npm test.\n";
const WITHHELD = "# Guide\n\n## Agent skills\n\n### Issue tracker\n\nUse gh.\n\n## Testing\n\nRun npm test.\n";
const DECLARATION = 'AGENTS.md:\n  - "## Agent skills > ### Workflow"\n';

/** `AGENTS.md` を実体、`CLAUDE.md` をその symlink にし、宣言を置いた workspace。 */
async function declaredWorkspace(name: string, declaration = DECLARATION) {
  const ws = await makeWorkspace(name);
  commitWork(ws.path, "AGENTS.md", GUIDE);
  symlinkSync("AGENTS.md", join(ws.path, "CLAUDE.md"));
  git(ws.path, "add", "CLAUDE.md");
  git(ws.path, "commit", "-m", "link CLAUDE.md");
  mkdirSync(join(ws.path, ".tidepool"), { recursive: true });
  commitWork(ws.path, ".tidepool/worker-instructions.yaml", declaration);
  return ws;
}

it("work の checkout の AGENTS.md から宣言した節が落ち、symlink の CLAUDE.md も同じ版を読み、spawn の記録に宣言の版と落とした節が残る", async () => {
  const ws = await declaredWorkspace("withheld-record");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "tidy the docs");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);

  expect(readFileSync(join(checkout, "AGENTS.md"), "utf8")).toBe(WITHHELD);
  expect(readFileSync(join(checkout, "CLAUDE.md"), "utf8")).toBe(WITHHELD);
  expect((await eventsOf(task.id)).find(({ kind }) => kind === "worker_withheld_sections")?.payload).toEqual({
    kind: "worker_withheld_sections",
    checkout: "<task checkout>",
    declaration: git(ws.path, "rev-parse", "main:.tidepool/worker-instructions.yaml"),
    sections: [{ path: "AGENTS.md", heading: "## Agent skills > ### Workflow" }],
    written: [{ path: "AGENTS.md", mode: "100644", blob: execFileSync("git", ["hash-object", "--stdin"], { input: WITHHELD, encoding: "utf8" }).trim() }],
  });
});

const escalate = (taskId: string) =>
  callAsTask(t, taskId, "escalate", { context: "which tone?", questions: [{ title: "which tone?", options: ["plain", "warm"], recommendation: "plain" }] });

async function runningWork(name: string) {
  const ws = await declaredWorkspace(name);
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "tidy the docs");
  await t.clock.advance(HOUR);
  return { ws, task, checkout: checkoutOf(t.db, task.id) };
}

it("書き換えは git status に出ず、git checkout で戻らず、完了の門で数えられず、task のブランチに運ばれない", async () => {
  const { ws, task, checkout } = await runningWork("withheld-complete");
  expect(git(checkout, "status", "--porcelain")).toBe("");
  expect(() => git(checkout, "checkout", "--", "AGENTS.md")).toThrow();
  expect(readFileSync(join(checkout, "AGENTS.md"), "utf8")).toBe(WITHHELD);
  commitWork(checkout, "notes.txt", "notes\n");

  expect((await callAsTask(t, task.id, "complete_task", WORK_COMPLETION)).isError ?? false).toBe(false);

  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("done");
  expect(git(ws.path, "show", `task/${task.id}:AGENTS.md`)).toBe(GUIDE.trimEnd());
  expect(git(ws.path, "show", `task/${task.id}:notes.txt`)).toBe("notes");
});

// 旧: 完了の門の承認 question に止まった —— 宣言が名指す見出しを自分の commit で消したので、門は先に worker へ拒否で返す(ADR 0498 決定2)
it("worker が bit を外して書き換えを commit しても黙って運ばれず、完了の門が名指す見出しを消したと拒む", async () => {
  const { task, checkout } = await runningWork("withheld-forced-commit");
  git(checkout, "update-index", "--no-skip-worktree", "AGENTS.md");
  git(checkout, "commit", "-am", "commit the withheld guide");

  const refused = await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);

  // 文面は domain 層(tests/withheld-sections.test.ts)が述べる —— ここは worker への拒否と名指しだけ
  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain('AGENTS.md has no heading "## Agent skills > ### Workflow"');
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("in_progress");
});

it("commit の無い作業の退避は書き換えを運ばない", async () => {
  const { ws, task, checkout } = await runningWork("withheld-evacuate");
  writeFileSync(join(checkout, "notes.txt"), "notes\n");

  expect((await escalate(task.id)).isError ?? false).toBe(false);

  expect(git(ws.path, "show", `task/${task.id}:notes.txt`)).toBe("notes");
  expect(git(ws.path, "show", `task/${task.id}:AGENTS.md`)).toBe(GUIDE.trimEnd());
});

it("worker が節を落とした file に書いた未 commit の変更は worker の変更として退避に運ばれ、次の spawn の線に止まる", async () => {
  const { ws, task, checkout } = await runningWork("withheld-worker-write");
  // 宣言が名指す見出しは残す —— 消せば門の無い解放が取り置く(tests/release-refused-entries.test.ts)
  writeFileSync(join(checkout, "AGENTS.md"), `${GUIDE}\nThe worker's own line.\n`);

  expect((await escalate(task.id)).isError ?? false).toBe(false);

  expect(git(ws.path, "show", `task/${task.id}:AGENTS.md`)).toBe(`${GUIDE}\nThe worker's own line.`);
  const stopOf = async () => (await questions(t)).find((q: any) => q.parent_id === task.id && q.status === "todo");
  expect((await api(t.baseUrl, "POST", `/api/tasks/${(await stopOf()).id}/answer`, { answers: ["plain"] })).status).toBe(200);
  await t.clock.advance(HOUR);
  expect((await stopOf()).question_instruction_stop.raised_at).toBe("spawn_line_own_branch");
});

it("ブランチ外の作業の取り置きにも書き換えは混ざらない", async () => {
  const { ws, task, checkout } = await runningWork("withheld-keep");
  commitWork(checkout, "ahead.txt", "ahead\n");
  git(checkout, "switch", "--detach", "HEAD~1");
  writeFileSync(join(checkout, "notes.txt"), "notes\n");

  expect((await escalate(task.id)).isError ?? false).toBe(false);

  const kept = git(ws.path, "for-each-ref", "--format=%(objectname)", `refs/board/kept/${task.id}/`).split("\n").filter(Boolean);
  const wip = kept.find((sha) => git(ws.path, "ls-tree", "--name-only", sha, "--", "notes.txt") === "notes.txt")!;
  expect(wip).toBeDefined();
  expect(git(ws.path, "show", `${wip}:AGENTS.md`)).toBe(GUIDE.trimEnd());
});

it("Claude の spawn が settings を sparse で隠す checkout でも、worker の git は書き換えを見せず reset --hard でも戻さない", async () => {
  const ws = await declaredWorkspace("withheld-claude-sparse", `${DECLARATION}app/[id]/CLAUDE.md: ["## Testing"]\n`);
  mkdirSync(join(ws.path, ".claude"), { recursive: true });
  commitWork(ws.path, ".claude/settings.json", "{}\n");
  // sparse の pattern は gitignore の綴り —— glob の文字を含む path も pattern の外に置けている
  mkdirSync(join(ws.path, "app/[id]"), { recursive: true });
  commitWork(ws.path, "app/[id]/CLAUDE.md", GUIDE);
  const board = await bootClaudeOn(ws);
  t = board.t;
  const task = await registerWork(t, "tidy the docs");
  await vi.waitFor(() => expect(claudeSpawnOf(board.proc, task.id)).toBeDefined());
  const checkout = checkoutOf(t.db, task.id);
  // worker の git は spawn が渡した env で走る
  const workerGit = (...args: string[]) => execFileSync("git", args, { cwd: checkout, env: claudeSpawnOf(board.proc, task.id)!.env, encoding: "utf8", stdio: "pipe" });

  expect(readFileSync(join(checkout, "CLAUDE.md"), "utf8")).toBe(WITHHELD);
  expect(workerGit("status", "--porcelain")).toBe("");
  expect(() => workerGit("checkout", "--", "AGENTS.md")).toThrow();
  workerGit("reset", "--hard");
  expect(readFileSync(join(checkout, "AGENTS.md"), "utf8")).toBe(WITHHELD);
  expect(readFileSync(join(checkout, "app/[id]/CLAUDE.md"), "utf8")).not.toContain("Run npm test.");
  expect(workerGit("status", "--porcelain")).toBe("");
});

// 合わない形ごとの理由は tests/withheld-sections.test.ts が述べる。ここは Quarantine への写しと、盤面が checkout の外を書かないこと。
it("宣言が合わなければ workspace の Quarantine になり、spawn せず task を todo に戻す", async () => {
  const ws = await declaredWorkspace("withheld-mismatch", 'AGENTS.md: ["## Agent skills > ### Release"]\n');
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "tidy the docs");
  await t.clock.advance(HOUR);

  expect((await openWorkspaceQuarantine(ws.name))?.purpose).toContain('AGENTS.md has no heading "## Agent skills > ### Release"');
  expect(t.worker.started.some(({ id }) => id === task.id)).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("todo");
});

it("宣言が checkout の外を指す symlink の先を名指しても、盤面は外を書かない", async () => {
  const outside = await tempDir("tidepool-withheld-outside-");
  writeFileSync(join(outside, "AGENTS.md"), GUIDE);
  const ws = await declaredWorkspace("withheld-outside");
  symlinkSync(outside, join(ws.path, "outside"));
  git(ws.path, "add", "outside");
  git(ws.path, "commit", "-m", "link outside");
  commitWork(ws.path, ".tidepool/worker-instructions.yaml", 'outside/AGENTS.md: ["## Agent skills > ### Workflow"]\n');
  t = await bootTidepool({ workspace: ws });
  await registerWork(t, "tidy the docs");
  await t.clock.advance(HOUR);

  expect((await openWorkspaceQuarantine(ws.name))?.purpose).toContain("outside is a symlink");
  expect(readFileSync(join(outside, "AGENTS.md"), "utf8")).toBe(GUIDE);
});

it("宣言を直して答えると検査し直して pickup が再開し、直す前の答えは拒まれる", async () => {
  const { workspace: ws, publish } = await makeRemoteBackedWorkspace("withheld-repair");
  publish("AGENTS.md", GUIDE, "add the guide");
  publish(".tidepool/worker-instructions.yaml", 'AGENTS.md: ["## Agent skills > ### Release"]\n', "declare a heading the guide lacks");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "tidy the docs");
  await t.clock.advance(HOUR);
  const question = (await openWorkspaceQuarantine(ws.name))!;
  const answer = () => api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["repaired"] });

  expect((await answer()).json.error).toContain('AGENTS.md has no heading "## Agent skills > ### Release"');
  publish(".tidepool/worker-instructions.yaml", DECLARATION, "fix the declaration");
  const repaired = await answer();
  expect(repaired.status, JSON.stringify(repaired.json)).toBe(200);
  await t.clock.advance(HOUR);

  expect(t.worker.started.some(({ id }) => id === task.id)).toBe(true);
  const checkout = checkoutOf(t.db, task.id);
  expect(readFileSync(join(checkout, "AGENTS.md"), "utf8")).toBe(WITHHELD);
});

it("指示の保守役の spawn の checkout は書き換えない", async () => {
  const ws = await declaredWorkspace("withheld-maintainer");
  t = await bootTidepool({ workspace: ws, agentAdmin: { list: () => [{ name: "kelp", instructionMaintainer: true } as AgentView] } });
  const task = await registerWork(t, "edit the guide", undefined, "kelp");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);

  expect(readFileSync(join(checkout, "AGENTS.md"), "utf8")).toBe(GUIDE);
  expect((await eventsOf(task.id)).some(({ kind }) => kind === "worker_withheld_sections")).toBe(false);
});

it("Claude の受験者の checkout は出題の head の指示から宣言した節を落とす", async () => {
  const ws = await declaredWorkspace("withheld-claude-exam");
  const board = await bootClaudeOn(ws);
  t = board.t;
  const registered = await api(t.baseUrl, "POST", "/api/tasks", {
    type: "interview", title: "parser interview", hypothesis: "the target can write a parser", tier: "frontier",
    interview_targets: [{ provider: "anthropic", model: "claude-opus-4-6", effort: "high" }],
  });
  expect(registered.status).toBe(201);
  const rootId = registered.json.id;
  await vi.waitFor(() => expect(claudeSpawnOf(board.proc, rootId)).toBeDefined());
  const rootCheckout = checkoutOf(t.db, rootId);
  commitWork(rootCheckout, "CLAUDE.md", GUIDE);
  mkdirSync(join(rootCheckout, ".tidepool"), { recursive: true });
  commitWork(rootCheckout, ".tidepool/worker-instructions.yaml", DECLARATION.replace("AGENTS.md", "CLAUDE.md"));
  let processIndex = 0;
  const [examinee] = await poseThroughAudit(t, rootId, {
    title: "parser probe", probe: "write a parser", completion_criteria: "parses fixtures", rubric: "tests pass",
  }, async (taskId) => {
    const call = await vi.waitFor(() => {
      const spawn = claudeSpawnOf(board.proc, taskId);
      expect(spawn).toBeDefined();
      return spawn!;
    });
    if (taskId !== rootId) expect(readFileSync(join(call.cwd, "AGENTS.md"), "utf8")).toBe(WITHHELD);
    board.proc.emitExitAt(processIndex++, 0, null);
  });
  await runNow(t, examinee!);
  const spawn = await vi.waitFor(() => {
    const call = claudeSpawnOf(board.proc, examinee!);
    expect(call).toBeDefined();
    return call!;
  });

  expect(readFileSync(join(spawn.cwd, "CLAUDE.md"), "utf8")).toBe(WITHHELD);
  expect(git(spawn.cwd, "show", "HEAD:CLAUDE.md")).toBe(GUIDE.trimEnd());
  expect((await callAsTask(t, examinee!, "complete_task", WORK_COMPLETION)).isError).toBeFalsy();
  board.proc.emitExitAt(processIndex++, 0, null);
  const resumed = await vi.waitFor(() => {
    const call = board.proc.calls.at(-1)!;
    expect(call.args.some((arg) => arg.endsWith(`${rootId}.sandbox.json`))).toBe(true);
    return call;
  });
  expect(readFileSync(join(resumed.cwd, "CLAUDE.md"), "utf8")).toBe(WITHHELD);
});

// ADR 0498 決定4: spawn の時点で初めて見える不一致は書き手に返せない —— workspace を止めず、その task の失敗(出口は abandon だけ)。
// 旧: worker の commit → escalate → 承認で届かせた —— その task 自身の commit の壊れは門の無い解放が取り置くので(決定2)、人間の親の作業台の取り込みで届かせる
it("人間の手の commit が壊した宣言は、spawn せずにその task の失敗になり、workspace は止まらない", async () => {
  const ws = await declaredWorkspace("withheld-own-branch");
  t = await bootTidepool({ workspace: ws });
  const parent = await registerWork(t, "write the declaration myself", undefined, "human");
  const workbench = (await api(t.baseUrl, "POST", `/api/tasks/${parent.id}/start-work`, {})).json.path;
  commitWork(workbench, ".tidepool/worker-instructions.yaml", 'AGENTS.md: ["## Agent skills > ### Release"]\n');
  expect((await api(t.baseUrl, "POST", `/api/tasks/${parent.id}/take-in`, {})).status).toBe(200);
  const child = (await api(t.baseUrl, "POST", "/api/tasks", {
    type: "work", title: "tidy the docs", purpose: "p", completion_criteria: "c", parent_id: parent.id, decompose_reason: "tidy what the declaration names", assignee: "tako",
  })).json;
  await t.clock.advance(HOUR);

  const failure = (await questions(t)).find((q: any) => q.parent_id === child.id && q.status === "todo");
  expect(failure.title).toBe("worker never started for task: tidy the docs");
  expect(failure.purpose).toContain('AGENTS.md has no heading "## Agent skills > ### Release"');
  expect(failure.question_items[0].options).toEqual(["abandon"]);
  expect(t.worker.started.some(({ id }) => id === child.id)).toBe(false);
  expect(await openWorkspaceQuarantine(ws.name)).toBeUndefined();

  const next = await registerWork(t, "write the notes");
  await t.clock.advance(HOUR);
  expect(t.worker.started.some(({ id }) => id === next.id)).toBe(true);
});
