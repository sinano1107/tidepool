import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { type PromptRecord, RecordContainerError, type Transcript, TranscriptStore } from "../src/transcript-store.js";

import { SettlingTranscripts } from "./fakes.js";
import { api, bootScriptedHarnesses, GIT_FIXTURE_TEST_TIMEOUT, HOUR, mcpClient, questions, queueWork, servedQuarantineQuestion, sessionId, until, WORK_COMPLETION } from "./harness.js";
import { tempDir } from "./temp-dir.js";

/** ADR 0149(issue #911)。transcript を取れない session は走らせず、走ってから書けなく
 *  なった session はその場で強制回収する —— 盤面は落ちず、記録を捨てて続けることもない。 */

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** 後始末は回収済み観測の後ろ = microtask の先にある。 */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** 盤面に渡す transcript の器。テストは開かれた session の stream をここから取って落とす。盤面の停止は db を閉じる前に投影の決着を待つ(#3414)。 */
class RecordingTranscripts extends SettlingTranscripts {
  readonly opened = new Map<string, Transcript>();
  override open(taskId: string, sessionId: number, workerSpawnedEventId: number, prompt: PromptRecord) {
    const opened = super.open(taskId, sessionId, workerSpawnedEventId, prompt);
    this.opened.set(taskId, opened);
    return opened;
  }
}

/** 記録の器を盤面と別の dir に置いた、偽の Harness の盤面。 */
async function boot() {
  const transcriptDir = await tempDir("transcript-store-");
  const transcripts = new RecordingTranscripts(transcriptDir);
  const booted = await bootScriptedHarnesses({ transcripts });
  return { ...booted, transcripts, transcriptDir, teardown: async () => (await api(booted.t.baseUrl, "GET", "/api/queue")).json.teardown };
}

it("transcript を開けない pickup は起動の形も聞かず process を起こさず、盤面全体が記録の器の停止で止まり、踏んだ task は todo へ戻る —— 器が直って回答すれば走り直す", async () => {
  const { t, proc, claude, transcriptDir, events, status } = await boot();
  await rm(transcriptDir, { recursive: true });
  const task = queueWork(t, "no transcript");
  const behind = queueWork(t, "behind it");
  await t.clock.advance(HOUR);
  await settle();

  // 記録の器への最初の書き込みは transcript を開くこと(ADR 0266 決定4)—— 起動の形の file も作らせない
  expect(claude.launched).toEqual([]);
  expect(proc.calls).toHaveLength(0);
  const recorded = await events(task.id);
  // worker_spawned が運ぶ事実は process の有無に依らない(ADR 0149 決定2)
  const spawned = recorded.filter((e: any) => e.kind === "worker_spawned");
  expect(spawned).toHaveLength(1);
  expect(recorded.filter((e: any) => e.kind === "spawn_failed")).toEqual([]);
  expect(recorded.filter((e: any) => e.kind === "record_container_unwritable").map((e: any) => e.payload)).toEqual([
    {
      kind: "record_container_unwritable",
      path: join(transcriptDir, `${task.id}.${spawned[0].id}.stream.jsonl`),
      reason: expect.stringContaining("ENOENT"),
    },
  ]);
  const queue = (await api(t.baseUrl, "GET", "/api/queue")).json;
  expect(queue.halts).toEqual([{ kind: "recordContainer" }]);
  const halt = await servedQuarantineQuestion(t, "recordContainer", null);
  expect((await questions(t)).map((q: any) => q.id)).toEqual([halt.id]);
  expect(halt.purpose).toContain(task.id);
  expect(halt.purpose).toContain("returned to the queue in its current place");
  expect(queue.tasks.filter((x: any) => x.type === "work").map((x: any) => [x.id, x.status])).toEqual([
    [task.id, "todo"],
    [behind.id, "todo"],
  ]);
  expect(queue.teardown).toBeUndefined();
  expect(claude.leftDirs(task.id)).toEqual([]);

  await mkdir(transcriptDir);
  const answered = await api(t.baseUrl, "POST", `/api/tasks/${halt.id}/answer`, { answers: ["repaired by hand"] });
  expect(answered.status).toBe(200);
  await until(() => expect(proc.calls).toHaveLength(1));
  expect((await events(task.id)).filter((e: any) => e.kind === "worker_spawned")).toHaveLength(2);
  expect(await status(task.id)).toBe("in_progress");
  expect(await status(behind.id)).toBe("todo");
});

it("prompt の記録を書けない器では open が prompt のファイルの絶対 path を名指す RecordContainerError で落ちる —— stream と同じ記録の器の停止の入口(ADR 0313 決定1 / ADR 0266 決定3)", async () => {
  const dir = await tempDir("transcript-store-");
  await mkdir(join(dir, "task-p.7.prompt.json"));
  const open = () => new TranscriptStore(dir).open("task-p", 1, 7, { harness: "claude-code", board: [], task: "u", placement: { board: "system" } });

  expect(open).toThrow(RecordContainerError);
  expect(open).toThrow(expect.objectContaining({ path: join(dir, "task-p.7.prompt.json") }));
});

it.each(["stream", "stderr"] as const)("走ってから %s が書けなくなった session は、その場で強制回収されて理由つきの failure question を残し、盤面全体も記録の器の停止で止まる", async (file) => {
  const { t, proc, transcripts, running, events, status, teardown } = await boot();
  const task = await running("loses its transcript");

  const spawned = (await events(task.id)).find((e: any) => e.kind === "worker_spawned");
  transcripts.opened
    .get(task.id)!
    [file].destroy(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }));
  // fd の stream は close の後に 'error' を撃つので、観測は数 tick 先にある
  await until(() => expect(t.containers.forceReclaims).toContain(String(sessionId(t.db, task.id))));
  // 強制回収で root が exit する —— ADR 0145 の question は重ならない
  proc.emitExit(null, "SIGKILL");
  await settle();

  expect((await events(task.id)).find((e: any) => e.kind === "transcript_failed").payload).toEqual({
    kind: "transcript_failed",
    error_code: "ENOSPC",
    message: "ENOSPC: no space left on device, write",
    file,
    worker_spawned_event_id: spawned.id,
  });
  const halt = await servedQuarantineQuestion(t, "recordContainer", null);
  const [question, ...more] = (await questions(t)).filter((q: any) => q.id !== halt.id);
  expect(more).toEqual([]);
  expect(halt.purpose).toContain(`${task.id}.${spawned.id}.${file === "stream" ? "stream.jsonl" : "stderr.log"}`);
  expect(halt.purpose).toContain("ENOSPC");
  expect(halt.purpose).toContain("its own failure question");
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.halts).toEqual([{ kind: "recordContainer" }]);
  expect(question.title).toBe("worker transcript could not be written: loses its transcript");
  expect(question.question_items[0].options).toEqual(["retry", "abandon"]);
  expect(question.question_items[0].recommendation).toBe("retry");
  expect(question.purpose).toContain(task.id);
  expect(question.purpose).toContain("force-reclaimed");
  expect(question.purpose).toContain("ENOSPC");
  expect(question.purpose).toContain(`${file} file`);
  expect(await status(task.id)).toBe("blocked");
  expect(await teardown()).toBeUndefined();
});

it("transcript_failed の書き込みが rollback したら落ちた後始末が立ち、次の失敗の観測は2行目を書かず、受理の撃ち直しが書く(ADR 0342 決定5・6)", async () => {
  const { t, proc, transcripts, running, events } = await boot();
  const task = await running("loses its transcript twice");
  t.db.exec(
    "CREATE TRIGGER fail_transcript_failed BEFORE INSERT ON events WHEN NEW.kind = 'transcript_failed' " +
      "BEGIN SELECT RAISE(ABORT, 'transcript_failed write failed'); END",
  );
  const enospc = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  const opened = transcripts.opened.get(task.id)!;
  // 同期に撃つ 'error' は stream を壊さず子の出力の pipe だけを外す(本物の fd の stream は error で destroy されて閉じる)——
  // transcript は閉じず投影も走らないので、この session の印は外れない
  transcripts.unawaited((await events(task.id)).find((e: any) => e.kind === "worker_spawned").id);

  // destroy の 'error' は次の tick に撃たれ、投げると盤面の外へ抜ける —— 一撃が投げないことを見るため同期に撃つ
  expect(() => opened.stream.emit("error", enospc())).not.toThrow();
  const failed = await servedQuarantineQuestion(t, "failedTeardown", task.id);
  expect(failed.purpose).toContain("transcript_failed write failed");
  t.db.exec("DROP TRIGGER fail_transcript_failed");
  opened.stderr.emit("error", enospc());
  proc.emitExit(null, "SIGKILL");
  await settle();
  const written = async () => (await events(task.id)).filter((e: any) => e.kind === "transcript_failed").map((e: any) => e.payload.file);
  expect(await written()).toEqual([]);

  expect((await api(t.baseUrl, "POST", `/api/tasks/${failed.id}/answer`, { answers: ["repaired by hand"] })).status).toBe(200);
  await settle();

  expect(await written()).toEqual(["stream"]);
});

it("最終 verb が着地して後始末に入った session の transcript が落ちても、event だけが残り後始末は完走する", async () => {
  const { t, proc, transcripts, running, events, status, teardown } = await boot();
  const task = await running("already reported");
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  } finally {
    await client.close();
  }
  expect(await teardown()).toBeDefined();

  transcripts.opened.get(task.id)!.stream.destroy(Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" }));
  await until(async () =>
    expect((await events(task.id)).filter((e: any) => e.kind === "transcript_failed")).toHaveLength(1),
  );
  proc.emitExit(0, null);
  await settle();

  // 完了後の盤面の都合(着地・review の pickup)で立つ question はこの session の話ではない
  const titles = (await questions(t)).map((q: any) => q.title);
  expect(titles.filter((title: string) => /^worker (transcript|exited)/.test(title))).toEqual([]);
  expect(await teardown()).toBeUndefined();
  expect(await status(task.id)).not.toBe("in_progress");
});

async function retryAfterExit(title: string) {
  const { t, proc, transcripts, running, events, status } = await boot();
  const task = await running(title);
  const oldTranscript = transcripts.opened.get(task.id)!;
  const oldSpawn = (await events(task.id)).find((e: any) => e.kind === "worker_spawned");
  proc.emitExitAt(0, 1, null);
  await settle();
  const failure = (await questions(t)).find((q: any) => q.title.startsWith("worker exited"));
  const retry = await api(t.baseUrl, "POST", `/api/tasks/${failure.id}/answer`, { answers: ["retry"] });
  await until(() => expect(proc.calls).toHaveLength(2));
  return { t, events, status, task, oldTranscript, oldSpawn, forcesBefore: [...t.containers.forceReclaims], retryStatus: retry.status };
}

it("an old session's transcript error after retry only records that session's failure", async () => {
  const { t, events, status, task, oldTranscript, oldSpawn, forcesBefore, retryStatus } = await retryAfterExit("retry transcript");
  expect(retryStatus).toBe(200);

  oldTranscript.stream.emit("error", Object.assign(new Error("old transcript failed"), { code: "EIO" }));
  await settle();

  expect(await status(task.id)).toBe("in_progress");
  expect(t.containers.forceReclaims).toEqual(forcesBefore);
  expect((await events(task.id)).filter((e: any) => e.kind === "transcript_failed").map((e: any) => e.payload.worker_spawned_event_id)).toEqual([oldSpawn.id]);
  expect((await questions(t)).filter((q: any) => q.status !== "done")).toEqual([]);
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.halts).toEqual([]);
});

it("an old transcript write throw halts only the old spawn and acceptance records it", async () => {
  const { t, events, status, task, oldTranscript, oldSpawn, forcesBefore } = await retryAfterExit("retry transcript write");
  t.db.exec("CREATE TRIGGER fail_old_transcript BEFORE INSERT ON events WHEN NEW.kind = 'transcript_failed' BEGIN SELECT RAISE(ABORT, 'old transcript write failed'); END");

  expect(() => oldTranscript.stream.emit("error", new Error("old transcript failed"))).not.toThrow();
  expect(await status(task.id)).toBe("in_progress");
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.halts).toEqual([{ kind: "unclosedSession" }]);
  const halt = await servedQuarantineQuestion(t, "unclosedSession", String(oldSpawn.id));
  expect(halt.purpose).toContain("old transcript write failed");
  expect((await events(task.id)).filter((e: any) => e.kind === "transcript_failed")).toEqual([]);
  t.db.exec("DROP TRIGGER fail_old_transcript");
  oldTranscript.stderr.emit("error", new Error("second error"));
  expect((await api(t.baseUrl, "POST", `/api/tasks/${halt.id}/answer`, { answers: ["fixed"] })).status).toBe(200);
  await settle();

  expect((await events(task.id)).filter((e: any) => e.kind === "transcript_failed").map((e: any) => e.payload.worker_spawned_event_id)).toEqual([oldSpawn.id]);
  expect(t.containers.forceReclaims).toEqual(forcesBefore);
  expect(await status(task.id)).toBe("in_progress");
  expect((await api(t.baseUrl, "GET", "/api/queue")).json.halts).toEqual([]);
});
