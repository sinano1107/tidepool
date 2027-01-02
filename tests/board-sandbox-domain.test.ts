import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { BoardSandboxError, BoardSandboxes, type BoardSandboxSession, boardSandboxCalls, runBoardSandboxVerb } from "../src/board-sandbox.js";
import { openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { type Role, roleOpensBoardSandbox } from "../src/role.js";
import { SANDBOX_STUB_PATHS } from "../src/sandbox.js";
import { pickupTask, registerTask } from "../src/tasks.js";
import { placeSandboxStubs } from "../src/workspace.js";
import { FakeBoardSandboxes, FakeClock, FakeContainerRuntime, fakeContainers } from "./fakes.js";
import { git, HUMAN_WEBUI, makeWorkspace, sessionId } from "./harness.js";
import { tempDir } from "./temp-dir.js";

// 盤面の sandbox(ADR 0556)のドメイン: 役ごとの扱い、床から導く読み書きの範囲、重なりのために先に置く stub。

it.each<[Role, boolean]>([
  ["work", true],
  ["examinee", true],
  ["interview_root", true],
  ["review", true],
  ["probe_audit", true],
  ["memory_repair", false],
  ["routing_repair", false],
])("役 %s に、盤面の sandbox の verb(プログラムとブラウザ)を見せるか: %s(ADR 0556 決定6)", (role, opens) => {
  expect(roleOpensBoardSandbox(role)).toBe(opens);
});

/** 盤面の sandbox の帳簿だけを、偽の容器と偽の口の上に組む。`session` の容器は開いている。 */
function ledger() {
  const runtime = new FakeContainerRuntime();
  const containers = fakeContainers(runtime);
  const clock = new FakeClock();
  const port = new FakeBoardSandboxes();
  const sandboxes = new BoardSandboxes(port.make, containers, clock);
  containers.open("1", "worker_session");
  const session: BoardSandboxSession = { id: 1, taskId: "task-1", floor: () => ({ taskType: "work", checkout: "/area/co", readPaths: ["/area/room"], allowedDomains: [] }) };
  return { runtime, containers, clock, port, sandboxes, session };
}

it("盤面の sandbox の床は worker の床と同じ範囲で、一時領域だけが自分のもの。守る設定ファイルは stub の path の全部", async () => {
  const { port, sandboxes, session } = ledger();
  await sandboxes.start(session, "true");
  const { temp, range } = port.made[0]!.spec;
  expect(range.denyRead).toEqual(["/"]);
  expect(range.allowRead).toEqual(expect.arrayContaining(["/area/co", "/area/room", temp]));
  expect(range.allowWrite).toEqual(["/area/co", temp]);
  // Claude の CLI の sandbox が守り、sandbox-runtime が自分では守らないもの
  for (const path of ["hooks", "workflows", "routines", "output-styles", "launch.json", "loop.md", "scheduled_tasks.json", "settings.json"]) expect(range.denyWrite).toContain(`/area/co/.claude/${path}`);
  expect(range.denyWrite).toHaveLength(SANDBOX_STUB_PATHS.length);
});

it("review の床からは、checkout を読めて書けず、一時領域にだけ書ける sandbox を、その checkout から起こす", async () => {
  const { port, sandboxes, session } = ledger();
  await sandboxes.start({ ...session, floor: () => ({ taskType: "review", checkout: "/area/co", readPaths: [], allowedDomains: [] }) }, "npm run dev");
  const { cwd, temp, range } = port.made[0]!.spec;
  expect(cwd).toBe("/area/co");
  expect(range.allowRead).toContain("/area/co");
  expect(range.allowWrite).toEqual([temp]);
});

it("見せる checkout の無い床からは、一時領域だけが見えて書ける sandbox を、その一時領域から起こす", async () => {
  const { port, sandboxes, session } = ledger();
  await sandboxes.openBrowser({ ...session, floor: () => ({ taskType: "review", readPaths: [], allowedDomains: [] }) }, "default");
  const { cwd, temp, range } = port.made[0]!.spec;
  expect(cwd).toBe(temp);
  expect(new Set(range.allowWrite)).toEqual(new Set([temp]));
  expect(range.allowRead.filter((path) => !/^\/(usr|bin|lib|sbin|etc|proc|dev|lib64)$/.test(path))).toEqual([temp, temp]);
});

it("盤面の sandbox が落ちた後の呼び出しは作り直し、前の sandbox のプログラムは終わった理由とともに無いと言う", async () => {
  const { port, sandboxes, session } = ledger();
  const before = await sandboxes.start(session, "npm run dev");
  port.made[0]!.end("its process exited with SIGKILL");
  await vi.waitFor(() => expect(port.made[0]!.removed).toBe(true));

  await expect(sandboxes.output(1, before, 0)).rejects.toThrow(`program ${before} no longer exists: the board sandbox it ran in has ended (its process exited with SIGKILL)`);
  const after = await sandboxes.start(session, "npm run dev");

  expect(after).not.toBe(before);
  expect(port.made).toHaveLength(2);
  expect(port.made[1]!.spec.temp).not.toBe(port.made[0]!.spec.temp);
  expect(existsSync(port.made[0]!.spec.temp)).toBe(false);
});

it("答えを待つ間に盤面の sandbox が上限で消えたら、その呼び出しは当たった上限と、作り直せることを言って終わる", async () => {
  const { port, sandboxes, session } = ledger();
  const program = await sandboxes.start(session, "npm run build");
  port.made[0]!.output = () => new Promise(() => {});
  const pending = sandboxes.output(1, program, 0);

  port.made[0]!.end("it reached its limit of 2755 MiB of memory");

  await expect(pending).rejects.toThrow("the board sandbox ended, with everything in it: it reached its limit of 2755 MiB of memory. The board makes a new one when something is next started in it");
});

it("終わった理由は、そのプログラムの居た盤面の sandbox のもの —— 後の sandbox が別の理由で終わっても入れ替わらない", async () => {
  const { port, sandboxes, session } = ledger();
  const reasons = ["it reached its limit of 2755 MiB of memory", "its process exited with SIGKILL"];
  const programs: number[] = [];
  for (const [nth, reason] of reasons.entries()) {
    programs.push(await sandboxes.start(session, "npm run dev"));
    port.made[nth]!.end(reason);
    await vi.waitFor(() => expect(port.made[nth]!.removed).toBe(true));
  }

  for (const [nth, reason] of reasons.entries()) await expect(sandboxes.output(1, programs[nth]!, 0)).rejects.toThrow(`has ended (${reason})`);
});

it("作れなかった盤面の sandbox の一時領域は残らない —— session は続くので、やり直すたびに溜まる", async () => {
  const { containers, clock, session } = ledger();
  const sandboxes = new BoardSandboxes(() => {
    throw new BoardSandboxError("the board sandbox could not be made");
  }, containers, clock);

  await expect(sandboxes.start(session, "true")).rejects.toThrow("the board sandbox could not be made");

  expect(readdirSync(containers.areaPath)).toEqual([]);
});

it("答えない呼び出しは、時間の上限で盤面の sandbox ごと終わって理由を返す", async () => {
  const { clock, port, sandboxes, session } = ledger();
  const program = await sandboxes.start(session, "npm run dev");
  port.made[0]!.output = () => new Promise(() => {});
  const pending = expect(sandboxes.output(1, program, 0)).rejects.toThrow("it did not answer within 15 seconds, so the board removed it. The board makes a new one when something is next started in it");
  await clock.advance(15_000);
  await pending;
  expect(port.made[0]!.removed).toBe(true);
});

it("起き終えない盤面の sandbox は上限で消されて理由が返り、次の呼び出しは作り直す", async () => {
  const { clock, port, sandboxes, session } = ledger();
  port.slowToStart = true;
  const pending = expect(sandboxes.start(session, "npm run dev")).rejects.toThrow("did not answer within 30 seconds, so the board removed it");
  await clock.advance(30_000);
  await pending;
  expect(port.made[0]!.removed).toBe(true);

  port.slowToStart = false;
  await sandboxes.start(session, "npm run dev");
  expect(port.made).toHaveLength(2);
});

it("消しても空になったことを観測できなければ、終える verb には直せない失敗を投げ、作り直さない", async () => {
  const { clock, port, sandboxes, session } = ledger();
  await sandboxes.start(session, "npm run dev");
  port.made[0]!.remove = () => new Promise(() => {});
  const ended = sandboxes.end(1)!.catch((err: unknown) => err);
  await clock.advance(20_000);

  const failure = await ended;
  expect(failure).toMatchObject({ message: "the board sandbox was still not empty 20 seconds after the board removed it" });
  expect(failure).not.toBeInstanceOf(DomainError);
  await expect(sandboxes.start(session, "true")).rejects.toThrow();
  expect(port.made).toHaveLength(1);
});

// 容器に入る前の process には cgroup.kill が届かない —— 起きかけの間に届いた強制回収は、起き終えた時に撃ち直す
it("盤面の sandbox が起きる間に session の強制回収が届いたら、起き終えた時にもう一度回収する", async () => {
  const { runtime, containers, port, sandboxes, session } = ledger();
  runtime.hold("1");
  port.slowToStart = true;
  const pending = sandboxes.start(session, "true");
  containers.forceReclaim("1");
  expect(runtime.forceReclaims).toEqual(["1"]);

  port.made[0]!.becomeReady();
  await pending;

  expect(runtime.forceReclaims).toEqual(["1", "1"]);
});

it("許可の読みが落ちた呼び出しも、失敗の1行を残してそのまま投げる", async () => {
  const { clock, session } = ledger();
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, clock.now(), ...HUMAN_WEBUI);
  pickupTask(db, task, "deckhand", clock.now());
  const caller = { ...session, id: sessionId(db, task.id), taskId: task.id };
  const unreadable = () => {
    throw new Error("the registry cannot be read");
  };

  const answer = async () => ({});
  await expect(runBoardSandboxVerb({ db, task, sessionId: caller.id, surfaced: unreadable, call: { verb: "program_start", args: { command: "true" } }, answer, now: () => clock.now() })).rejects.toThrow("the registry cannot be read");

  expect(boardSandboxCalls(db, task.id)).toMatchObject([{ session_id: caller.id, verb: "program_start", outcome: "failed", detail: "the registry cannot be read" }]);
});

/** `git status` を、worker の env の git の設定無しで撃つ —— CLI が session の始めに撃つ git の形。 */
const plainStatus = (checkout: string) => execFileSync("git", ["status", "--porcelain"], { cwd: checkout, encoding: "utf8", env: { PATH: process.env.PATH } });

it("stub は checkout に無い path にだけ、道具が dir として使うものは空の dir、残りは空のファイルで置き、在る file は変えず、隠した settings の場所に置いても git は変更と言わない", async () => {
  const { path: checkout } = await makeWorkspace("stubs");
  mkdirSync(join(checkout, ".claude"));
  writeFileSync(join(checkout, ".claude", "settings.json"), "{}\n");
  writeFileSync(join(checkout, ".mcp.json"), '{"mcpServers":{}}\n');
  git(checkout, "add", "-A");
  git(checkout, "commit", "-qm", "settings");
  git(checkout, "sparse-checkout", "set", "--no-cone", "/*", "!/.claude/settings.json");
  writeFileSync(join(checkout, ".git", "info", "exclude"), SANDBOX_STUB_PATHS.map((path) => `/${path}\n`).join(""));
  expect(existsSync(join(checkout, ".claude", "settings.json"))).toBe(false);

  placeSandboxStubs(checkout);

  const stats = SANDBOX_STUB_PATHS.map((path) => [path, statSync(join(checkout, path))] as const);
  expect(stats.filter(([, stat]) => stat.isDirectory()).map(([path]) => path).sort()).toEqual(
    [".claude/agents", ".claude/commands", ".claude/hooks", ".claude/output-styles", ".claude/routines", ".claude/workflows", ".idea", ".vscode"],
  );
  expect(stats.filter(([, stat]) => stat.isFile() && stat.size > 0).map(([path]) => path)).toEqual([".mcp.json"]);
  expect(plainStatus(checkout)).toBe("");
});

it("`.claude` が symlink の checkout では、その先へ stub を置かない", async () => {
  const { path: checkout } = await makeWorkspace("stubs");
  const outside = await tempDir("tidepool-stubs-outside-");
  symlinkSync(outside, join(checkout, ".claude"));

  placeSandboxStubs(checkout);

  expect(readdirSync(outside)).toEqual([]);
  expect(existsSync(join(checkout, ".mcp.json"))).toBe(true);
});
