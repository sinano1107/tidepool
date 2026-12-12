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
  questions,
  registerWork,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";
import { tempDir } from "./temp-dir.js";

// worker に届けない節(ADR 0493 決定1〜4・7・8): workspace が `.tidepool/worker-instructions.yaml` で宣言した節を、盤面が work の spawn の前に
// task の checkout の file から落とす。git の変更に見せず、運ばず、数えず、宣言が合わなければ workspace の Quarantine にする。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
const eventsOf = async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}/events`)).json as Array<{ kind: string; payload: unknown }>;
/** 開いている workspace の Quarantine の question(server の境界から)。 */
const workspaceQuarantine = async (name: string) =>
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

it("worker が bit を外して書き換えを commit しても黙って運ばれず、完了の門の承認 question に止まる", async () => {
  const { task, checkout } = await runningWork("withheld-forced-commit");
  git(checkout, "update-index", "--no-skip-worktree", "AGENTS.md");
  git(checkout, "commit", "-am", "commit the withheld guide");

  await callAsTask(t, task.id, "complete_task", WORK_COMPLETION);

  const stop = (await questions(t)).find((q: any) => q.parent_id === task.id && q.status === "todo");
  expect(stop.question_instruction_stop.raised_at).toBe("completion_gate");
  expect(stop.purpose).toContain('"AGENTS.md"');
});

it("commit の無い作業の退避は書き換えを運ばず、worker がその file に書いた未 commit の変更も運ばない", async () => {
  const { ws, task, checkout } = await runningWork("withheld-evacuate");
  writeFileSync(join(checkout, "notes.txt"), "notes\n");
  writeFileSync(join(checkout, "AGENTS.md"), "The worker's own guide.\n");

  expect((await escalate(task.id)).isError ?? false).toBe(false);

  expect(git(ws.path, "show", `task/${task.id}:notes.txt`)).toBe("notes");
  expect(git(ws.path, "show", `task/${task.id}:AGENTS.md`)).toBe(GUIDE.trimEnd());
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
  const ws = await declaredWorkspace("withheld-claude-sparse");
  mkdirSync(join(ws.path, ".claude"), { recursive: true });
  commitWork(ws.path, ".claude/settings.json", "{}\n");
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
  expect(workerGit("status", "--porcelain")).toBe("");
});

/** 宣言が合わない形: 宣言の本文と、それが名指す tree を整える手。 */
const MISMATCHES: Record<string, { declaration: string; reason: string; arrange?: (path: string, outside: string) => void }> = {
  "an unreadable declaration": { declaration: "AGENTS.md: [unclosed\n", reason: "is not valid YAML" },
  "a missing file": { declaration: 'docs/AGENTS.md: ["## Agent skills"]\n', reason: "docs/AGENTS.md, which is not in the tree" },
  "a missing heading": { declaration: 'AGENTS.md: ["## Agent skills > ### Release"]\n', reason: 'AGENTS.md has no heading "## Agent skills > ### Release"' },
  "a file outside the instruction file set": {
    declaration: 'README.md: ["## Agent skills"]\n',
    reason: "README.md, which is not an instruction file",
    arrange: (path) => commitWork(path, "README.md", GUIDE),
  },
  "a file that is not Markdown": {
    declaration: '.claude/rules/style.txt: ["## Agent skills"]\n',
    reason: ".claude/rules/style.txt, which is not a Markdown file",
    arrange: (path) => {
      mkdirSync(join(path, ".claude/rules"), { recursive: true });
      commitWork(path, ".claude/rules/style.txt", GUIDE);
    },
  },
  "a symlink at the named path": { declaration: 'CLAUDE.md: ["## Agent skills"]\n', reason: "CLAUDE.md is a symlink" },
  "a symlink along the named path": {
    declaration: 'linked/AGENTS.md: ["## Agent skills"]\n',
    reason: "linked is a symlink",
    arrange: (path) => {
      mkdirSync(join(path, "sub"));
      commitWork(path, "sub/AGENTS.md", GUIDE);
      symlinkSync("sub", join(path, "linked"));
      git(path, "add", "linked");
      git(path, "commit", "-m", "link sub");
    },
  },
  "a symlink pointing outside the checkout": {
    declaration: 'outside/AGENTS.md: ["## Agent skills"]\n',
    reason: "outside is a symlink",
    arrange: (path, outside) => {
      symlinkSync(outside, join(path, "outside"));
      git(path, "add", "outside");
      git(path, "commit", "-m", "link outside");
    },
  },
};

it.each(Object.keys(MISMATCHES))("宣言が %s を名指せば workspace の Quarantine になり、spawn せず task を todo に戻し、盤面は checkout の外を書かない", async (row) => {
  const { declaration, reason, arrange } = MISMATCHES[row]!;
  const outside = await tempDir("tidepool-withheld-outside-");
  writeFileSync(join(outside, "AGENTS.md"), GUIDE);
  const ws = await declaredWorkspace(`withheld-${row.replace(/\W+/g, "-")}`, DECLARATION);
  arrange?.(ws.path, outside);
  commitWork(ws.path, ".tidepool/worker-instructions.yaml", declaration);
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "tidy the docs");
  await t.clock.advance(HOUR);

  expect((await workspaceQuarantine(ws.name))?.purpose).toContain(reason);
  expect(t.worker.started.some(({ id }) => id === task.id)).toBe(false);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("todo");
  expect(readFileSync(join(outside, "AGENTS.md"), "utf8")).toBe(GUIDE);
});

it("宣言を直して答えると検査し直して pickup が再開し、直す前の答えは拒まれる", async () => {
  const { workspace: ws, publish } = await makeRemoteBackedWorkspace("withheld-repair");
  publish("AGENTS.md", GUIDE, "add the guide");
  publish(".tidepool/worker-instructions.yaml", 'AGENTS.md: ["## Agent skills > ### Release"]\n', "declare a heading the guide lacks");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "tidy the docs");
  await t.clock.advance(HOUR);
  const question = (await workspaceQuarantine(ws.name))!;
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

it("task のブランチの宣言が合わなければ、spawn の線を通った後でも spawn せずに workspace の Quarantine になる", async () => {
  const { ws, task, checkout } = await runningWork("withheld-own-branch");
  commitWork(checkout, ".tidepool/worker-instructions.yaml", 'AGENTS.md: ["## Agent skills > ### Release"]\n');
  expect((await escalate(task.id)).isError ?? false).toBe(false);
  const stopOf = async () => (await questions(t)).find((q: any) => q.parent_id === task.id && q.status === "todo");
  expect((await api(t.baseUrl, "POST", `/api/tasks/${(await stopOf()).id}/answer`, { answers: ["plain"] })).status).toBe(200);
  await t.clock.advance(HOUR);
  // spawn の線(ADR 0448 決定4 ②)が先に止め、人間が宣言の変更を通す
  expect((await api(t.baseUrl, "POST", `/api/tasks/${(await stopOf()).id}/answer`, { answers: ["approve"] })).status).toBe(200);
  await t.clock.advance(HOUR);

  expect((await workspaceQuarantine(ws.name))?.purpose).toContain('AGENTS.md has no heading "## Agent skills > ### Release"');
  expect(t.worker.started.filter(({ id }) => id === task.id)).toHaveLength(1);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.status).toBe("todo");
});
