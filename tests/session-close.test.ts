import { constants } from "node:buffer";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { runBoardSandboxVerb } from "../src/board-sandbox.js";
import { claudeExitFields, claudeStreamObservation, observeClaudeLine } from "../src/claude-stream-reader.js";
import { codexExitFields, codexStreamObservation, observeCodexLine, parseJsonl } from "../src/codex-stream-reader.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, type EventPayload, getEvent, listEvents } from "../src/events.js";
import { EXTRACTOR_VERSION, listEpisodes, projectWhenTranscriptCloses } from "../src/precedent.js";
import { quarantineExcludedProviders, UNCLOSED_SESSION_QUESTION_TITLE } from "../src/quarantine.js";
import { closeUnclosedSessions, removeSessionDir } from "../src/session-close.js";
import { Slot } from "../src/slot.js";
import { parseStreamLine } from "../src/stream-json.js";
import { listBoard, pickupTask, registerTask } from "../src/tasks.js";
import { runTeardownSteps, sessionCloseSteps } from "../src/teardown.js";
import { cutMarkLine, FakeClock, syntheticRefusalLine } from "./fakes.js";
import { HUMAN_WEBUI, leaveReadOnlyFixture, markPickedUp, QUIET_EXIT, sessionId, toolCall, WORKER_SPAWNED } from "./harness.js";
import { tempDir } from "./temp-dir.js";

const at = new Date("2026-10-27T00:00:00Z");

/** setup: 盤面が落ちた後の記録 —— task を1つ pickup し、spawn を `sessions` 個刻み、各 session の transcript と stderr を記録の dir に置く。 */
async function board(sessions = 1) {
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const logDir = await tempDir("tidepool-close-logs-");
  const tmpDir = await tempDir("tidepool-close-tmp-");
  const codexHomesDir = await tempDir("tidepool-close-codex-homes-");
  const task = pickupTask(db, registerTask(db, { type: "work", title: "parser", purpose: "parse", completion_criteria: "works" }, at, ...HUMAN_WEBUI), "deckhand", at)!;
  const spawns: number[] = [];
  for (let n = 0; n < sessions; n++) {
    const id = appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", at, payload: WORKER_SPAWNED });
    writeFileSync(join(logDir, `${task.id}.${id}.stream.jsonl`), toolCall(1, "Bash", null).join("\n"));
    writeFileSync(join(logDir, `${task.id}.${id}.stderr.log`), "warming up\nlost the board\n");
    spawns.push(id);
  }
  const close = (watermark = Number.MAX_SAFE_INTEGER) => closeUnclosedSessions(db, { logDir, sessionDirParents: [tmpDir, codexHomesDir], watermark, now: at });
  const exits = () => listEvents(db, task.id).filter((e) => e.kind === "worker_exited");
  return { db, logDir, tmpDir, codexHomesDir, task, spawns, close, exits };
}

const episodeOf = (db: Db, spawned: number) => listEpisodes(db, {}).find((e) => e.workerSpawnedEventId === spawned);
const questions = (db: Db) => listBoard(db).filter((t) => t.type === "question").map((q) => q.title);

it("exit の記録が無い session は、観測していない印の exit で閉じ、Episode がその exit を指す", async () => {
  const b = await board();

  b.close();

  const [exited] = b.exits();
  expect(exited?.payload).toMatchObject({
    kind: "worker_exited", model_swaps: [], refusals: [],
    exit_observed: false,
    exit_code: null,
    signal: null,
    stderr_tail: "warming up\nlost the board",
    reported_error: null,
    last_message: null,
    worker_spawned_event_id: b.spawns[0],
    output_closed: false,
    usage: null,
  });
  expect(exited?.actor_id).toBe("deckhand");
  expect(episodeOf(b.db, b.spawns[0]!)).toMatchObject({ workerExitedEventId: exited!.id });
  expect(episodeOf(b.db, b.spawns[0]!)!.actions.map((a) => a.tool)).toEqual(["Bash"]);
});

it("閉じた session の task の一時領域だけを消し、他の task の一時領域と、この task の checkout は残す(issue #1955)", async () => {
  const b = await board();
  const own = [join(b.tmpDir, `${b.task.id}-abc`), join(b.tmpDir, `${b.task.id}-def`)];
  // 同じ区画に並ぶ、他の task の領域と、この task の checkout の番地(消すのは解放だけ)
  const kept = ["other-task-ghi", b.task.id, `${b.task.id}.checkout`, `${b.task.id}.reads`, `${b.task.id}.real-environment`].map((name) => join(b.tmpDir, name));
  for (const dir of [...own, ...kept]) mkdirSync(dir);

  b.close();

  expect(own.filter(existsSync)).toEqual([]);
  expect(kept.filter((dir) => !existsSync(dir))).toEqual([]);
});

it("閉じた session の task の Codex の HOME も、盤面の家の置き場から同じ接頭辞で消し、他の task の HOME は残す(ADR 0512 決定2)", async () => {
  const b = await board();
  const own = join(b.codexHomesDir, `${b.task.id}-home-abc`);
  const other = join(b.codexHomesDir, "other-task-home-def");
  for (const dir of [own, other]) mkdirSync(dir);

  b.close();

  expect(existsSync(own)).toBe(false);
  expect(existsSync(other)).toBe(true);
});

it("閉じ切らなかった session の task の一時領域に 0555 の親と中身のあるディレクトリが残っていても、起動時の掃除の後に残らない(ADR 0486 決定2)", async () => {
  const b = await board();
  const temp = join(b.tmpDir, `${b.task.id}-fixture`);
  mkdirSync(temp);
  leaveReadOnlyFixture(temp);

  b.close();

  expect(existsSync(temp)).toBe(false);
});

it("exit はあるが Episode の無い session は投影だけ補い、2つ目の exit を書かない", async () => {
  const b = await board();
  const exited = appendEvent(b.db, { taskId: b.task.id, actorId: "deckhand", origin: "board", at, payload: { kind: "worker_exited", model_swaps: [], refusals: [], ...QUIET_EXIT, worker_spawned_event_id: b.spawns[0]!, output_closed: true, usage: null } });

  b.close();

  expect(b.exits().map((e) => e.id)).toEqual([exited]);
  expect(episodeOf(b.db, b.spawns[0]!)).toMatchObject({ workerExitedEventId: exited });
});

it("同じ task に後の spawn がある session も観測していない exit で閉じ、Episode がその exit を指し、watermark より後の spawn の一時領域は残す(ADR 0344 決定5)", async () => {
  const b = await board(2);
  const live = join(b.tmpDir, `${b.task.id}-live`);
  mkdirSync(live);

  b.close(b.spawns[1]! - 1);

  const [exited, ...rest] = b.exits();
  expect(rest).toEqual([]);
  expect(exited?.payload).toMatchObject({ exit_observed: false, worker_spawned_event_id: b.spawns[0] });
  expect(episodeOf(b.db, b.spawns[0]!)).toMatchObject({ workerExitedEventId: exited!.id });
  expect(existsSync(live)).toBe(true);
});

it("後の spawn が watermark 以下なら死んでいる —— その session を閉じる手は一時領域を消す(ADR 0344 決定5)", async () => {
  const b = await board(1);
  const dead = appendEvent(b.db, { taskId: b.task.id, actorId: "deckhand", origin: "board", at, payload: WORKER_SPAWNED });
  // ADR 0316 決定4 / #2633: 後の spawn は process を持たないので閉じない —— 消せるのは前の session の手だけ
  const watermark = appendEvent(b.db, { taskId: b.task.id, actorId: "deckhand", origin: "board", at, payload: { kind: "spawn_failed", error_code: "ENOENT", message: "spawn claude ENOENT" } });
  const temp = join(b.tmpDir, `${b.task.id}-left`);
  mkdirSync(temp);

  b.close(watermark);

  expect(b.exits().map((e) => e.payload)).toEqual([expect.objectContaining({ worker_spawned_event_id: b.spawns[0] })]);
  expect(episodeOf(b.db, dead)).toBeUndefined();
  expect(existsSync(temp)).toBe(false);
});

it("後の pickup が spawn の前に落ちても、前の session は観測していない exit で閉じ、Episode がその exit を指す(issue #2932、ADR 0316 決定4)", async () => {
  const b = await board();
  appendEvent(b.db, { taskId: b.task.id, actorId: "deckhand", origin: "board", at, payload: { kind: "task_picked_up" } });
  appendEvent(b.db, { taskId: b.task.id, actorId: "deckhand", origin: "board", at, payload: { kind: "spawn_failed", error_code: null, message: "spawn blew up" } });

  b.close();

  const [exited, ...rest] = b.exits();
  expect(rest).toEqual([]);
  expect(exited?.payload).toMatchObject({ exit_observed: false, worker_spawned_event_id: b.spawns[0] });
  expect(episodeOf(b.db, b.spawns[0]!)).toMatchObject({ workerExitedEventId: exited!.id });
});

it("一時領域の置き場が読めなくても削除は log だけで、残りの置き場を掃き、exit と Episode を書いて question は立てない(issue #705)", async () => {
  const silenced = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => { silenced.mockRestore(); });
  const b = await board();
  const unreadable = join(b.tmpDir, "not-a-dir");
  writeFileSync(unreadable, "");
  const home = join(b.codexHomesDir, `${b.task.id}-home-x`);
  mkdirSync(home);

  closeUnclosedSessions(b.db, { logDir: b.logDir, sessionDirParents: [unreadable, b.codexHomesDir], watermark: Number.MAX_SAFE_INTEGER, now: at });

  expect(silenced).toHaveBeenCalledWith(`[recovery] could not read ${unreadable}:`, expect.objectContaining({ code: "ENOTDIR" }));
  expect(existsSync(home)).toBe(false);
  const [exited] = b.exits();
  expect(exited?.payload).toMatchObject({ exit_observed: false, worker_spawned_event_id: b.spawns[0] });
  expect(episodeOf(b.db, b.spawns[0]!)).toMatchObject({ workerExitedEventId: exited!.id });
  expect(questions(b.db)).toEqual([]);
});

/** Makes `parent` refuse the removal of what is in it: `removeTree` does not touch the mode of the parent (ADR 0486 決定2). */
function refuseRemovalIn(parent: string): void {
  chmodSync(parent, 0o555);
  onTestFinished(() => chmodSync(parent, 0o755));
}

it("一時領域を消せなくても削除は log だけで、残りの一時領域を掃き、exit と Episode を書いて question は立てない(issue #705)", async () => {
  const silenced = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => { silenced.mockRestore(); });
  const b = await board();
  const stuck = ["a", "b"].map((name) => join(b.tmpDir, `${b.task.id}-${name}`));
  const home = join(b.codexHomesDir, `${b.task.id}-home-x`);
  for (const dir of [...stuck, home]) mkdirSync(dir);
  refuseRemovalIn(b.tmpDir);

  b.close();

  expect(silenced.mock.calls.sort()).toEqual(stuck.map((dir) => [`[recovery] could not remove ${dir}:`, expect.objectContaining({ code: "EACCES" })]));
  expect(existsSync(home)).toBe(false);
  expect(episodeOf(b.db, b.spawns[0]!)).toMatchObject({ workerExitedEventId: b.exits()[0]!.id });
  expect(questions(b.db)).toEqual([]);
});

it("一時領域の置き場が無ければ、log もせずに飛ばす", async () => {
  const silenced = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => { silenced.mockRestore(); });
  const b = await board();

  closeUnclosedSessions(b.db, { logDir: b.logDir, sessionDirParents: [join(b.tmpDir, "never-made")], watermark: Number.MAX_SAFE_INTEGER, now: at });

  expect(b.exits()).toHaveLength(1);
  expect(silenced).not.toHaveBeenCalled();
});

it("adapter が撃つ session の dir の削除は、消せなくても log だけで投げない(issue #705)", async () => {
  const silenced = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => { silenced.mockRestore(); });
  const parent = await tempDir("tidepool-close-stuck-");
  const dir = join(parent, "session");
  mkdirSync(dir);
  refuseRemovalIn(parent);

  removeSessionDir(dir);

  expect(silenced.mock.calls).toEqual([[`[worker] could not remove ${dir}:`, expect.objectContaining({ code: "EACCES" })]]);
});

it("stderr の記録が読めない session は、stderr の末尾だけを欠測にして閉じる", async () => {
  const b = await board(0);
  const spawned = spawnWith(b, "codex", CODEX_STREAM.join("\n"));
  mkdirSync(join(b.logDir, `${b.task.id}.${spawned}.stderr.log`));

  b.close();

  expect(b.exits().map((e) => e.payload)).toEqual([expect.objectContaining({ stderr_tail: null, last_message: "parsed" })]);
  expect(questions(b.db)).toEqual([]);
});

it("古い投影器の版の Episode を持つ session は選ばない", async () => {
  const b = await board();
  b.db
    .prepare("INSERT INTO episodes (worker_spawned_event_id, extractor_version, task_id, agent, lines) VALUES (?, ?, ?, 'deckhand', '{}')")
    .run(b.spawns[0], `${EXTRACTOR_VERSION}-old`, b.task.id);
  appendEvent(b.db, { taskId: b.task.id, actorId: "deckhand", origin: "board", at, payload: { kind: "worker_exited", model_swaps: [], refusals: [], ...QUIET_EXIT, worker_spawned_event_id: b.spawns[0]!, output_closed: true, usage: null } });

  b.close();

  expect(episodeOf(b.db, b.spawns[0]!)).toBeUndefined();
});

it.each(["claude-code", "codex"] as const)("%s: transcript の無い session は読めなかった印を持つ欠測の exit で閉じ、2度目の起動では閉じ直さず記録もしない(ADR 0316 決定2 / ADR 0432 決定1)", async (harness) => {
  const silenced = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => { silenced.mockRestore(); });
  const b = await board();
  const lost = spawnOnAnotherTask(b.db, harness);
  const lostExits = () => listEvents(b.db, getEvent(b.db, lost)!.task_id!).filter((e) => e.kind === "worker_exited");

  b.close();
  b.close();

  expect(lostExits().map((e) => e.payload)).toEqual([
    expect.objectContaining({ exit_observed: false, stream_read: false, worker_spawned_event_id: lost, usage: null, reported_error: null, last_message: null }),
  ]);
  expect(lostExits()[0]?.payload).not.toHaveProperty("turn_ran");
  expect(silenced).not.toHaveBeenCalled();
  expect(episodeOf(b.db, b.spawns[0]!)).toBeDefined();
  expect(episodeOf(b.db, lost)).toBeUndefined();
});

it.each(["claude-code", "codex"] as const)("%s: transcript はあるが読めない session は読めなかった印を持つ欠測の exit で閉じ、投げた投影は閉じ切らなかった session の question を1枚立てる(ADR 0344 決定2 / ADR 0432 決定1)", async (harness) => {
  const silenced = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => { silenced.mockRestore(); });
  const b = await board(0);
  const spawned = appendEvent(b.db, { taskId: b.task.id, actorId: "deckhand", origin: "board", at, payload: { ...WORKER_SPAWNED, harness } });
  mkdirSync(join(b.logDir, `${b.task.id}.${spawned}.stream.jsonl`));

  b.close();

  expect(b.exits().map((e) => e.payload)).toEqual([expect.objectContaining({ exit_observed: false, stream_read: false, usage: null, reported_error: null, last_message: null })]);
  expect(b.exits()[0]?.payload).not.toHaveProperty("turn_ran");
  expect(questions(b.db)).toEqual([UNCLOSED_SESSION_QUESTION_TITLE]);
});

it.each(["claude-code", "codex"] as const)("%s: 空の transcript は読めたうちに入り、復旧の exit は読めなかった印を持たない(ADR 0432 決定1)", async (harness) => {
  const b = await board(0);
  spawnWith(b, harness, "");

  b.close();

  expect(b.exits()).toHaveLength(1);
  expect(b.exits()[0]?.payload).not.toHaveProperty("stream_read");
});

/** Claude の stream-json: init・差し替え・拒否・最後の発話・CLI の報告した失敗・result 行。 */
const CLAUDE_RESULT = JSON.stringify({
  type: "result",
  result: "done",
  total_cost_usd: 0.2999,
  usage: {
    input_tokens: 4,
    output_tokens: 31,
    cache_read_input_tokens: 61644,
    cache_creation_input_tokens: 13114,
  },
  modelUsage: {
    "claude-sonnet-5": { inputTokens: 4, outputTokens: 31, cacheReadInputTokens: 61644, cacheCreationInputTokens: 13114, costUSD: 0.0968847 },
    "claude-opus-5": { inputTokens: 38484, outputTokens: 313, cacheReadInputTokens: 0, cacheCreationInputTokens: 38484, costUSD: 0.200245 },
  },
});
const CLAUDE_STREAM = [
  JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet-5" }),
  JSON.stringify({ type: "system", subtype: "model_refusal_fallback", original_model: "claude-sonnet-5", fallback_model: "claude-haiku-5", scope: "local", api_refusal_category: "cyber" }),
  JSON.stringify(syntheticRefusalLine("m1", "cyber")),
  JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-5", content: [{ type: "text", text: "parser done" }] } }),
  JSON.stringify({ type: "result", is_error: true, api_error_status: 500, result: "Overloaded" }),
  CLAUDE_RESULT,
];
/** Codex の JSONL: 最後の発話・`turn.failed`・`turn.completed` の usage。 */
const CODEX_STREAM = [
  JSON.stringify({ type: "thread.started", thread_id: "t1" }),
  JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "parsed" } }),
  JSON.stringify({ type: "turn.failed", error: { message: "stream disconnected" } }),
  JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 10, output_tokens: 7 } }),
];

/** live の adapter と同じ形で、読み手に1行ずつ食わせる。 */
function observeClaude(lines: readonly string[]) {
  const observed = claudeStreamObservation();
  for (const line of lines) observeClaudeLine(observed, parseStreamLine(line));
  return observed;
}
const liveClaude = (lines: readonly string[]) => claudeExitFields(observeClaude(lines));
function liveCodex(lines: readonly string[]) {
  const observed = codexStreamObservation();
  for (const line of lines) observeCodexLine(observed, parseJsonl(line));
  return codexExitFields(observed);
}

it.each([false, true])("Claude の読み手は消費の報告が無くても stream の観測を残す(is_error: %s)", (errorResult) => {
  const lines = CLAUDE_STREAM.filter((line) => JSON.parse(line).type !== "result");
  if (errorResult) lines.push(JSON.stringify({ ...JSON.parse(CLAUDE_RESULT), is_error: true, api_error_status: 429 }));

  expect(liveClaude(lines)).toMatchObject({
    usage: null,
    model_swaps: [{ from: "claude-sonnet-5", to: "claude-haiku-5", scope: "local", category: "cyber" }],
    refusals: ["cyber"],
  });
});

it("Claude の読み手は行の列から usage 一式・CLI の報告した失敗・最後の発話を作る", () => {
  expect(liveClaude(CLAUDE_STREAM)).toEqual({
    model_swaps: [{ from: "claude-sonnet-5", to: "claude-haiku-5", scope: "local", category: "cyber" }],
    refusals: ["cyber"],
    usage: {
      input_tokens: 4,
      output_tokens: 31,
      cache_read_tokens: 61644,
      cache_creation_tokens: 13114,
      estimated_cost_usd: 0.2999,
      models: {
        "claude-sonnet-5": { input_tokens: 4, output_tokens: 31, cache_read_tokens: 61644, cache_creation_tokens: 13114, estimated_cost_usd: 0.0968847 },
        "claude-opus-5": { input_tokens: 38484, output_tokens: 313, cache_read_tokens: 0, cache_creation_tokens: 38484, estimated_cost_usd: 0.200245 },
      },
    },
    reported_error: "API error status 500: Overloaded",
    last_message: "parser done",
    turn_ran: true,
    allowlist_refusals: { domain: null },
  });
});

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8").split("\n");

it.each([
  ["CLI が合成した `<synthetic>` の行と 401 の result 行だけ", [
    JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet-5" }),
    JSON.stringify({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "Invalid API key" }] } }),
    JSON.stringify({ type: "result", is_error: true, api_error_status: 401 }),
  ], false],
  ["subagent の行だけ", [JSON.stringify({ type: "assistant", parent_tool_use_id: "t1", message: { model: "claude-haiku-5", content: [{ type: "text", text: "sub" }] } })], false],
  ["上限到達の実測(`<synthetic>` の行だけ)", fixture("worker-session-cap-429.stream.jsonl"), false],
  ["root の tool_use", [JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-5", content: [{ type: "tool_use", id: "u1", name: "Bash", input: {} }] } })], true],
  ["実 session の実測", fixture("worker-session-2.1.237.stream.jsonl"), true],
] as const)("Claude の読み手は root のモデルの応答を観測したときだけターンが走ったと読む —— %s(ADR 0331 決定2)", (_, lines, ran) => {
  expect(claudeExitFields(observeClaude(lines)).turn_ran).toBe(ran);
});

it("Codex の読み手は行の列から正規化した usage・`turn.failed` の文・最後の発話を作る", () => {
  expect(liveCodex(CODEX_STREAM)).toEqual({
    usage: { input_tokens: 50, output_tokens: 7, cache_read_tokens: 40, cache_creation_tokens: 10, estimated_cost_usd: null },
    model_swaps: [], refusals: [],
    reported_error: "stream disconnected",
    last_message: "parsed",
    turn_ran: true,
    allowlist_refusals: { domain: null },
  });
});

it("Codex の読み手は消費の報告が無くても空の stream 観測を常に返す", () => {
  expect(liveCodex([])).toEqual({ usage: null, model_swaps: [], refusals: [], reported_error: null, last_message: null, turn_ran: false, allowlist_refusals: { domain: null } });
});

it.each([
  ["claude-code", true, CLAUDE_STREAM, liveClaude],
  ["claude-code", false, [], liveClaude],
  ["codex", true, CODEX_STREAM, liveCodex],
  ["codex", false, [], liveCodex],
] as const)("%s: 復旧は transcript を live と同じ読み手で読む(ターンあり: %s) —— exit の事実と `usage_recheck` は欠測(ADR 0316 決定1・2 / ADR 0487 決定4)", async (harness, turnRan, lines, live) => {
  const b = await board(0);
  // 末尾の行は改行で終わらない —— live の flush と同じく1行として読む
  const spawned = spawnWith(b, harness, lines.join("\n"));

  b.close();

  const [exited] = b.exits();
  expect(exited?.payload).toEqual({
    kind: "worker_exited",
    exit_observed: false,
    exit_code: null,
    signal: null,
    stderr_tail: null,
    worker_spawned_event_id: spawned,
    output_closed: false,
    ...live(lines),
    turn_ran: turnRan,
  });
});

const DENIED = JSON.stringify({ type: "result", is_error: false, permission_denials: [{ tool_name: "Bash", tool_use_id: "b1", tool_input: { command: "npx vitest run" } }] });

it.each([
  ["Claude の review", "review", "claude-code", [DENIED], { command: [{ subject: "npx vitest run" }], domain: null }],
  ["Claude の review の結果の行が無い session", "review", "claude-code", [], { command: null, domain: null }],
  ["Claude の work", "work", "claude-code", [DENIED], { domain: null }],
  ["修理子の type", "memory_repair", "claude-code", [DENIED], { domain: null }],
  ["Codex の review", "review", "codex", CODEX_STREAM, { domain: null }],
] as const)("%s の復旧は許可リストの拒否を床ごとに 配列 / null / 鍵なし で記録する(ADR 0490 決定3・4)", async (_, type, harness, lines, expected) => {
  const b = await board(0);
  const task = registerTask(b.db, { type, title: type, purpose: "p", completion_criteria: "c", parent_id: b.task.id }, at, ...HUMAN_WEBUI);
  const spawned = appendEvent(b.db, { taskId: task.id, actorId: "deckhand", origin: "board", at, payload: { ...WORKER_SPAWNED, harness } });
  writeFileSync(join(b.logDir, `${task.id}.${spawned}.stream.jsonl`), lines.join("\n"));

  b.close();

  const exited = listEvents(b.db, task.id).find((e) => e.kind === "worker_exited")?.payload;
  expect(exited?.kind === "worker_exited" && exited.allowlist_refusals).toEqual(expected);
});

// 断られた通信先は、落ちた盤面の memory にしか無かった
it.each(["claude-code", "codex"] as const)("%s: 盤面の sandbox を使った session の復旧は、その拒否を観測していないと記録し、使わなかった session には鍵を置かない(ADR 0490 決定3)", async (harness) => {
  const b = await board(0);
  await runBoardSandboxVerb({ db: b.db, task: b.task, sessionId: sessionId(b.db, b.task.id), surfaced: () => ["program_start"], call: { verb: "program_start", args: { command: "true" } }, answer: async () => ({}), now: () => at });
  spawnWith(b, harness, "");
  markPickedUp(b.db, b.task.id, at);
  spawnWith(b, harness, "");

  b.close();

  expect(b.exits().map(({ payload }) => payload.kind === "worker_exited" && payload.allowlist_refusals)).toEqual([{ domain: null, board_sandbox: null }, { domain: null }]);
});

it.each([["claude-code", CLAUDE_STREAM], ["codex", CODEX_STREAM]] as const)("%s: 上限で切れた transcript からの復旧は、読めた部分で「無かった」を言わず、読めなかった印を持つ欠測の exit で閉じる(ADR 0477 決定3)", async (harness, lines) => {
  const b = await board(0);
  const spawned = spawnWith(b, harness, `${lines.join("\n")}\n{"type":"assis\n${cutMarkLine()}\n`);

  b.close();

  expect(b.exits().map((e) => e.payload)).toEqual([expect.objectContaining({ worker_spawned_event_id: spawned, stream_read: false, usage: null, last_message: null, refusals: [] })]);
  expect(b.exits()[0]?.payload).not.toHaveProperty("turn_ran");
});

it.each(["claude-code", "codex"] as const)("%s: 1つの文字列に読めない大きさの記録を持つ session も閉じ切り、Episode は切れた印を持つ —— 閉じ切らなかった session の停止にしない(ADR 0477 決定3)", async (harness) => {
  const b = await board(0);
  const spawned = spawnWith(b, harness, "");
  for (const file of ["stream.jsonl", "stderr.log"]) {
    const path = join(b.logDir, `${b.task.id}.${spawned}.${file}`);
    writeFileSync(path, "");
    truncateSync(path, constants.MAX_STRING_LENGTH + 1); // sparse —— disk には書かない
  }

  b.close();

  expect(b.exits().map((e) => e.payload)).toEqual([expect.objectContaining({ stream_read: false, stderr_tail: expect.stringContaining("tidepool_record_cut") })]);
  expect(episodeOf(b.db, spawned)).toMatchObject({ actions: [], lines: { cut: true } });
  expect(questions(b.db)).toEqual([]);
});

it("result 行の無い transcript では usage は欠測、最後の発話は埋まる", async () => {
  const b = await board(0);
  spawnWith(b, "claude-code", CLAUDE_STREAM.filter((line) => line !== CLAUDE_RESULT).join("\n"));

  b.close();

  expect(b.exits()[0]?.payload).toMatchObject({
    exit_observed: false, usage: null, last_message: "parser done",
    model_swaps: [{ from: "claude-sonnet-5", to: "claude-haiku-5", scope: "local", category: "cyber" }],
    refusals: ["cyber"],
  });
});

it("復旧は stream の帰結を撃たない —— 認証失敗・上限到達・行の拒否の result 行があっても quarantine も question も立たない(ADR 0316 決定3)", async () => {
  const b = await board(0);
  const spawned = spawnWith(
    b,
    "claude-code",
    [401, 429, 404].map((status) => JSON.stringify({ type: "result", subtype: "error", is_error: true, api_error_status: status })).join("\n"),
  );

  b.close();

  expect(listBoard(b.db).filter((task) => task.type === "question")).toEqual([]);
  expect(quarantineExcludedProviders(b.db)).toEqual([]);
  expect(listEvents(b.db, b.task.id).filter((e) => e.id > spawned).map((e) => e.kind)).toEqual(["worker_exited"]);
});

it("watermark より後の spawn には触れない —— 走行中の別の盤面の session", async () => {
  const b = await board();
  const watermark = b.spawns.at(-1)!;
  const running = spawnOnAnotherTask(b.db);

  b.close(watermark);

  expect(listEvents(b.db, getEvent(b.db, running)!.task_id!).filter((e) => e.kind === "worker_exited")).toEqual([]);
  expect(b.exits()).toHaveLength(1);
});

it.each([
  ["spawn_failed", false],
  ["spawn_failed", true],
  ["record_container_unwritable", false],
  ["record_container_unwritable", true],
] as const)("process を持たなかった session(%s、後の spawn: %s)は閉じない —— exit も Episode も一時領域の削除も無く、2度の起動でも記録しない(ADR 0316 決定4 / #2633)", async (kind, laterSpawn) => {
  const silenced = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => { silenced.mockRestore(); });
  const b = await board(0);
  const neverRan = appendEvent(b.db, { taskId: b.task.id, actorId: "deckhand", origin: "board", at, payload: WORKER_SPAWNED });
  // spawn の失敗は transcript を開いた後(空の stream が残る)、記録の器の失敗は transcript が無い
  if (kind === "spawn_failed") writeFileSync(join(b.logDir, `${b.task.id}.${neverRan}.stream.jsonl`), "");
  const watermark = appendEvent(b.db, {
    taskId: b.task.id,
    actorId: "deckhand",
    origin: "board",
    at,
    payload: kind === "spawn_failed" ? { kind, error_code: "ENOENT", message: "spawn claude ENOENT" } : { kind, path: b.logDir, reason: "EACCES" },
  });
  if (laterSpawn) appendEvent(b.db, { taskId: b.task.id, actorId: "deckhand", origin: "board", at, payload: WORKER_SPAWNED });
  const temp = join(b.tmpDir, `${b.task.id}-never`);
  mkdirSync(temp);

  b.close(watermark);
  b.close(watermark);

  expect(b.exits()).toEqual([]);
  expect(episodeOf(b.db, neverRan)).toBeUndefined();
  expect(existsSync(temp)).toBe(true);
  expect(silenced).not.toHaveBeenCalled();
});

it("exit の記録が盤面のバグで投げた session は question を1枚立て、残りの session はその起動では閉じない —— 同じ spawn の再 throw で question は増えない(ADR 0344 決定2)", async () => {
  const silenced = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => { silenced.mockRestore(); });
  const b = await board();
  const other = spawnOnAnotherTask(b.db);
  const otherExits = () => listEvents(b.db, getEvent(b.db, other)!.task_id!).filter((e) => e.kind === "worker_exited");
  b.db.exec(`CREATE TEMP TRIGGER exit_fails BEFORE INSERT ON events WHEN NEW.kind = 'worker_exited' AND NEW.task_id = '${b.task.id}' BEGIN SELECT RAISE(ABORT, 'board bug'); END`);

  b.close();
  b.close();

  expect(b.exits()).toEqual([]);
  expect(otherExits()).toEqual([]);
  expect(questions(b.db)).toEqual([UNCLOSED_SESSION_QUESTION_TITLE]);
  expect(listBoard(b.db).find((t) => t.type === "question")?.purpose).toContain(`spawn event ${b.spawns[0]}`);
});

/** その harness の spawn を1つ刻み、transcript を置く。 */
function spawnWith(b: Awaited<ReturnType<typeof board>>, harness: Extract<EventPayload, { kind: "worker_spawned" }>["harness"], transcript: string): number {
  const id = appendEvent(b.db, { taskId: b.task.id, actorId: "deckhand", origin: "board", at, payload: { ...WORKER_SPAWNED, harness } });
  writeFileSync(join(b.logDir, `${b.task.id}.${id}.stream.jsonl`), transcript);
  return id;
}

/** 別の task に transcript の無い spawn を1つ刻む。 */
function spawnOnAnotherTask(db: Db, harness: Extract<EventPayload, { kind: "worker_spawned" }>["harness"] = WORKER_SPAWNED.harness): number {
  const task = pickupTask(db, registerTask(db, { type: "work", title: "other", purpose: "other", completion_criteria: "works" }, at, ...HUMAN_WEBUI), "deckhand", at)!;
  return appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", at, payload: { ...WORKER_SPAWNED, harness } });
}

it("boot recovery folds a live projection failure into the same open session question", async () => {
  const silenced = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => { silenced.mockRestore(); });
  const b = await board();
  const spawn = b.spawns[0]!;
  appendEvent(b.db, { taskId: b.task.id, actorId: "deckhand", origin: "board", at, payload: { kind: "worker_exited", model_swaps: [], refusals: [], ...QUIET_EXIT, worker_spawned_event_id: spawn, output_closed: true, usage: null } });
  b.db.exec("CREATE TEMP TRIGGER projection_fails BEFORE INSERT ON episodes BEGIN SELECT RAISE(ABORT, 'projection bug'); END");
  projectWhenTranscriptCloses(b.db, Object.assign(new EventEmitter(), { closed: true }), { workerSpawnedEventId: spawn, transcriptPath: join(b.logDir, `${b.task.id}.${spawn}.stream.jsonl`), taskId: b.task.id },
    (step) => runTeardownSteps({ db: b.db, clock: new FakeClock(), slot: new Slot() }, b.task.id, ...sessionCloseSteps(spawn, [step])));
  const question = listBoard(b.db).find((t) => t.type === "question")!;
  expect(question).toBeDefined();

  b.close();
  b.close();

  expect(listBoard(b.db).filter((t) => t.type === "question").map((t) => t.id)).toEqual([question.id]);
});
