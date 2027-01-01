import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { buildAllocationReviewInput } from "../src/allocation-review.js";
import { appendEvent, getEvent, type TaskScopedPayload } from "../src/events.js";
import { listPrecedents } from "../src/memory.js";
import { registerMetaReview } from "../src/meta-review.js";
import { backfillEpisodes, episodeMarkerKinds, episodesOfMarkers, listEpisodes, projectAndPersist } from "../src/precedent.js";
import { cutAtLimit } from "./fakes.js";
import { attributedObjection, bundledObjection, FIXTURE_SPAWNED_EVENT_ID, FIXTURE_TASK, seedFixtureBoard, WORKER_SPAWNED, writeFixtureTranscript } from "./harness.js";
import { tempDir } from "./temp-dir.js";

const logDir = () => tempDir("tidepool-precedent-");

it("投影した Episode は (workspace, agent) で時系列に引け、行動列 / マーカー / registry_commit を持つ", async () => {
  const db = seedFixtureBoard();
  const dir = await logDir();
  projectAndPersist(db, {
    workerSpawnedEventId: FIXTURE_SPAWNED_EVENT_ID,
    transcriptPath: writeFixtureTranscript(dir, `${FIXTURE_TASK}.${FIXTURE_SPAWNED_EVENT_ID}.stream.jsonl`),
  });

  const episodes = listEpisodes(db, { workspace: "sandbox", agent: "tako" });
  expect(episodes).toHaveLength(1);
  const [episode] = episodes;
  expect(episode!.registryCommit).toBe("85c5bbb987ce03e6bce0b46f64ac6c511e3e69e2");
  expect(episode!.cliVersion).toBe("2.1.237");
  expect(episode!.actions.map((a) => a.tool)).toEqual([
    "mcp__tidepool__get_current_task",
    "Write",
    "mcp__tidepool__log_decision",
    "Agent",
    "Bash",
    "mcp__tidepool__log_decision",
    "mcp__tidepool__log_decision",
    "Bash",
    "mcp__tidepool__complete_task",
  ]);
  expect(episode!.actions[3]!.subagentUsage).toEqual({
    total_tokens: 26998,
    tool_uses: 1,
    duration_ms: 6256,
  });
  expect(episode!.markers.map((m) => [m.kind, m.position])).toEqual([
    ["decision", 2],
    ["decision", 5],
    ["decision", 6],
    ["commit", 8],
  ]);
  // 別の agent / workspace では引けない
  expect(listEpisodes(db, { agent: "shako" })).toEqual([]);
  expect(listEpisodes(db, { workspace: "other" })).toEqual([]);
});

// ADR 0514 決定4: 版を上げず移行もしないので、advisor のマーカーの行は今の版の Episode に残る
it("advisor のマーカーを持つ過去の Episode も、Precedent と配分評価の読みは落ちずに読む", async () => {
  const db = seedFixtureBoard();
  const transcriptPath = writeFixtureTranscript(await logDir(), `${FIXTURE_TASK}.${FIXTURE_SPAWNED_EVENT_ID}.stream.jsonl`);
  projectAndPersist(db, { workerSpawnedEventId: FIXTURE_SPAWNED_EVENT_ID, transcriptPath });
  // 古い表の CHECK が受けていた行(setup のみ)
  db.pragma("ignore_check_constraints = ON");
  db.prepare("INSERT INTO episode_markers (episode_id, seq, kind, position) SELECT id, 99, 'advisor', 5 FROM episodes").run();

  const [episode] = listEpisodes(db, { workspace: "sandbox", agent: "tako" });
  expect(episode!.markers.filter((m) => m.kind === "decision").map((m) => m.eventId)).toEqual([6, 7, 8]);
  expect([...episodesOfMarkers(db, [6]).keys()]).toEqual([6]);
  const markers = episodeMarkerKinds(db, FIXTURE_SPAWNED_EVENT_ID);
  expect(buildAllocationReviewInput({ verdict: null, review_log: [], tier: "economy", spawned: WORKER_SPAWNED, exited: undefined, markers }).actions).toEqual({ compactions: 0, commits: 1 });
});

it("同じ session を同じ extractor_version で二度投影しても Episode は増えない", async () => {
  const db = seedFixtureBoard();
  const dir = await logDir();
  const transcriptPath = writeFixtureTranscript(dir, `${FIXTURE_TASK}.${FIXTURE_SPAWNED_EVENT_ID}.stream.jsonl`);
  const first = projectAndPersist(db, { workerSpawnedEventId: FIXTURE_SPAWNED_EVENT_ID, transcriptPath });
  const second = projectAndPersist(db, { workerSpawnedEventId: FIXTURE_SPAWNED_EVENT_ID, transcriptPath });

  expect(first).toBeTypeOf("number");
  expect(second).toBeNull();
  expect(listEpisodes(db, {})).toHaveLength(1);
  expect(listEpisodes(db, {})[0]!.actions).toHaveLength(9);
});

it("backfill は <taskId>.<worker_spawned event id>.stream.jsonl だけを投影し、旧形式は投影せず件数だけ報告する(ADR 0083 追記 2)", async () => {
  const db = seedFixtureBoard();
  const dir = await logDir();
  writeFixtureTranscript(dir, `${FIXTURE_TASK}.stream.jsonl`);
  // 走査対象ですらない隣人(同じセッションの stderr)は skip 件数にも入らない
  writeFileSync(join(dir, `${FIXTURE_TASK}.5.stderr.log`), "");

  expect(backfillEpisodes(db, dir)).toEqual({ projected: 0, skipped: 1 });
  expect(listEpisodes(db, {})).toEqual([]);
});

it("backfill は冪等で、worker_exited 時の投影と同じ Episode を出す", async () => {
  const dir = await logDir();
  writeFixtureTranscript(dir, `${FIXTURE_TASK}.${FIXTURE_SPAWNED_EVENT_ID}.stream.jsonl`);

  const backfilled = seedFixtureBoard();
  expect(backfillEpisodes(backfilled, dir)).toEqual({ projected: 1, skipped: 0 });
  expect(backfillEpisodes(backfilled, dir)).toEqual({ projected: 0, skipped: 0 });
  expect(listEpisodes(backfilled, {})).toHaveLength(1);

  const atExit = seedFixtureBoard();
  projectAndPersist(atExit, {
    workerSpawnedEventId: FIXTURE_SPAWNED_EVENT_ID,
    transcriptPath: join(dir, `${FIXTURE_TASK}.${FIXTURE_SPAWNED_EVENT_ID}.stream.jsonl`),
  });
  expect(listEpisodes(backfilled, {})).toEqual(listEpisodes(atExit, {}));
});

it("decision マーカーの outcome は読み出し時に entry_id で結ばれる(投影のあとに届く事実なので焼かない)", async () => {
  const db = seedFixtureBoard();
  const dir = await logDir();
  projectAndPersist(db, {
    workerSpawnedEventId: FIXTURE_SPAWNED_EVENT_ID,
    transcriptPath: writeFixtureTranscript(dir, `${FIXTURE_TASK}.${FIXTURE_SPAWNED_EVENT_ID}.stream.jsonl`),
  });
  // 投影のあとに人間が読み、そのうち1件に異議を出す
  const at = new Date("2026-08-21T00:00:00.000Z");
  for (const entryId of [6, 7, 8]) {
    appendEvent(db, {
      taskId: FIXTURE_TASK,
      actorId: "human",
      origin: "webui",
      payload: { kind: "log_entry_displayed", entry_id: entryId, session_id: 1 },
      at,
    });
  }
  const objectionId = bundledObjection(db, FIXTURE_TASK, 7, at, "2回目は要らない");
  appendEvent(db, {
    taskId: FIXTURE_TASK,
    actorId: "tidepool",
    origin: "board",
    payload: {
      kind: "objection_attributed",
      entry_id: 7,
      objection_event_ids: [objectionId],
      cause: "uncertain",
      evidence: "RCA is needed",
      wrong_memory_entries: null,
      round: "initial",
    },
    at,
  });
  appendEvent(db, {
    taskId: FIXTURE_TASK,
    actorId: "tidepool",
    origin: "board",
    payload: {
      kind: "objection_attributed",
      entry_id: 7,
      objection_event_ids: [objectionId],
      cause: "preference",
      evidence: "RCA found a naming preference",
      wrong_memory_entries: null,
      round: "after_rca",
    },
    at,
  });
  appendEvent(db, {
    taskId: FIXTURE_TASK,
    actorId: "tidepool",
    origin: "board",
    payload: { kind: "pr_merged", pr_number: 42, head: "0".repeat(40) },
    at,
  });

  const [episode] = listEpisodes(db, { workspace: "sandbox", agent: "tako" });
  const decisions = episode!.markers.filter((m) => m.kind === "decision");
  expect(episode!.extractorVersion).toBe("13");
  expect(decisions.map((m) => [m.eventId, m.record, m.displayed, m.objections, m.cause])).toEqual([
    [6, { id: 6, line: "kept the note to three bullets" }, true, [], null],
    [7, { id: 7, line: "kept the note to three bullets" }, true, ["2回目は要らない"], "preference"],
    [8, { id: 8, line: "subagent reported notes.md word count as 62" }, true, [], null],
  ]);
  expect(episode!.prMerged).toBe(42);
  expect(episode!.completedEventId).toBe(9);
  expect(episode!.exitCode).toBe(0);
});

it("作業記録の決定と指摘のマーカーは型つきの記録を、完了は正本への参照を持ち、報告の無い完了と完了していない session は別である(ADR 0551 決定1)", async () => {
  const db = seedFixtureBoard();
  const transcriptPath = join(await logDir(), "session.stream.jsonl");
  writeFileSync(transcriptPath, "");
  const session = (...payloads: TaskScopedPayload[]) => {
    const at = new Date("2026-08-21T00:00:00.000Z");
    const [workerSpawnedEventId, ...ids] = [WORKER_SPAWNED, ...payloads].map((payload) => appendEvent(db, { taskId: FIXTURE_TASK, actorId: "tako", origin: "worker", payload, at }));
    projectAndPersist(db, { workerSpawnedEventId: workerSpawnedEventId!, transcriptPath });
    return { episode: listEpisodes(db, { workerSpawnedEventId })[0]!, ids };
  };
  const decision = { decision: "Use the low-water datum.", why: "The chart does." };
  const finding = { finding: "The legend is old.", handling: "left" as const, reason: "Nobody reads it." };

  const typed = session({ kind: "decision_logged", decision }, { kind: "finding_recorded", ...finding });
  const unreported = session({ kind: "completion_reported", completion_report: null });

  expect(typed.episode.markers.map(({ record }) => record)).toEqual([{ id: typed.ids[0], ...decision }, { id: typed.ids[1], ...finding }]);
  expect([typed.episode.completedEventId, unreported.episode.completedEventId]).toEqual([null, unreported.ids[0]]);
});

it("backfill は process を持たなかった session を、transcript ファイルがあっても投影しない(ADR 0316 決定4 / #2633)", async () => {
  const db = seedFixtureBoard();
  const dir = await logDir();
  const at = new Date("2026-08-20T07:00:00.000Z");
  const neverRan = appendEvent(db, { taskId: FIXTURE_TASK, actorId: "tako", origin: "board", at, payload: WORKER_SPAWNED });
  appendEvent(db, { taskId: FIXTURE_TASK, actorId: "tako", origin: "board", at, payload: { kind: "spawn_failed", error_code: "ENOENT", message: "spawn claude ENOENT" } });
  writeFixtureTranscript(dir, `${FIXTURE_TASK}.${neverRan}.stream.jsonl`);

  backfillEpisodes(db, dir);

  expect(listEpisodes(db, {}).map((e) => e.workerSpawnedEventId)).not.toContain(neverRan);
});

it("読み口は同じ (workspace, agent) の Episode を時系列(session を開いた順)で返す", async () => {
  const db = seedFixtureBoard();
  const dir = await logDir();
  // 同じタスクの2本目の session。1本目は id 5 で始まり 11 で閉じている
  db.prepare(
    "INSERT INTO events (id, task_id, actor_id, origin, kind, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    12, FIXTURE_TASK, "tako", "board", "worker_spawned",
    JSON.stringify({ kind: "worker_spawned", registry_commit: "abc", definition_version: "0.1.1" }),
    "2026-08-20T06:30:00.000Z",
  );
  writeFixtureTranscript(dir, `${FIXTURE_TASK}.12.stream.jsonl`);
  writeFixtureTranscript(dir, `${FIXTURE_TASK}.${FIXTURE_SPAWNED_EVENT_ID}.stream.jsonl`);

  // backfill はファイル名順に走るので、投影の順序は読み出しの順序を保証しない
  expect(backfillEpisodes(db, dir)).toEqual({ projected: 2, skipped: 0 });
  expect(
    listEpisodes(db, { workspace: "sandbox", agent: "tako" }).map((e) => e.workerSpawnedEventId),
  ).toEqual([FIXTURE_SPAWNED_EVENT_ID, 12]);
});

it("list_precedents は異議つき decision を cause・outcome・読んだ / 見た記憶つきで返し、既定では前回の完了した meta-review 登録より後に異議が来たものだけを返す(issue #619)", async () => {
  const db = seedFixtureBoard();
  projectAndPersist(db, {
    workerSpawnedEventId: FIXTURE_SPAWNED_EVENT_ID,
    transcriptPath: writeFixtureTranscript(await logDir(), `${FIXTURE_TASK}.${FIXTURE_SPAWNED_EVENT_ID}.stream.jsonl`),
  });
  const at = new Date("2026-09-15T00:00:00.000Z");
  const event = (payload: TaskScopedPayload) =>
    appendEvent(db, { taskId: FIXTURE_TASK, actorId: "human", origin: "webui", payload, at });
  event({ kind: "memory_injected", worker_spawned_event_id: FIXTURE_SPAWNED_EVENT_ID, watermark: 0, entries: [{ id: 42, version: 42 }], tokens: 10, index_depth: 1, index_max_depth: 1, omitted: 0, tokenizer: "t", tokenizer_version: "1" });
  attributedObjection(db, FIXTURE_TASK, 6, at, "前の周期の異議");
  registerMetaReview(db, "memory", at); // 前回の meta-review
  db.prepare("UPDATE tasks SET status = 'done' WHERE meta_review_subject = 'memory'").run(); // setup のみ: 完了した登録だけが窓の起点(ADR 0193)
  const objection = bundledObjection(db, FIXTURE_TASK, 7, at, "2回目は要らない");
  event({ kind: "objection_attributed", entry_id: 7, objection_event_ids: [objection], cause: "preference", evidence: "e", wrong_memory_entries: null, round: "after_rca" });
  registerMetaReview(db, "memory", at); // 今回の meta-review(読み手)
  // setup のみ: 登録した task の id を引く
  const [, current] = db.prepare("SELECT id FROM tasks WHERE meta_review_subject = 'memory' ORDER BY rowid").all() as Array<{ id: string }>;
  const reader = { taskId: current!.id, agent: "auditor" };

  const result = listPrecedents(db, reader, {}, at);
  expect(result).toEqual({
    precedents: [
      {
        task_id: FIXTURE_TASK,
        workspace: "sandbox",
        agent: "tako",
        worker_spawned_event_id: FIXTURE_SPAWNED_EVENT_ID,
        decision_event_id: 7,
        entry: { id: 7, line: "kept the note to three bullets" },
        displayed: false,
        objections: ["2回目は要らない"],
        cause: "preference",
        wrong_memory_entries: null,
        task_log: [
          { id: 6, line: "kept the note to three bullets" },
          { id: 7, line: "kept the note to three bullets" },
          { id: 8, line: "subagent reported notes.md word count as 62" },
          { id: 9, line: "completion report: Created notes.md with 3 bullets on tide pools; logged 3 decisions (2 identical); used 1 subagent and 1 advisor consult." },
        ],
        pr_merged: null,
        memory_entries_read: [],
        memory_entries_seen: [42],
      },
    ],
    event_id: expect.any(Number),
  });
  expect(getEvent(db, result.event_id)).toMatchObject({
    task_id: current!.id,
    payload: { kind: "memory_pulled", verb: "list_precedents", returned_ids: [42] },
  });
  expect(listPrecedents(db, reader, { since_watermark: 0 }, at).precedents.map((p) => [p.decision_event_id, p.cause])).toEqual([
    [6, "capability"],
    [7, "preference"],
  ]);
});

it("帰責のある異議群の後に未帰責の異議群がある decision は、list_precedents に cause・wrong_memory_entries が null の行で載る —— 今の判定は最後の異議群のもの(ADR 0170 決定2)", async () => {
  const db = seedFixtureBoard();
  projectAndPersist(db, {
    workerSpawnedEventId: FIXTURE_SPAWNED_EVENT_ID,
    transcriptPath: writeFixtureTranscript(await logDir(), `${FIXTURE_TASK}.${FIXTURE_SPAWNED_EVENT_ID}.stream.jsonl`),
  });
  const at = new Date("2026-10-26T00:00:00.000Z");
  attributedObjection(db, FIXTURE_TASK, 7, at, "2回目は要らない");
  bundledObjection(db, FIXTURE_TASK, 7, at, "箇条書きは5つに");
  registerMetaReview(db, "memory", at);
  // setup のみ: 登録した task の id を引く
  const { id } = db.prepare("SELECT id FROM tasks WHERE meta_review_subject = 'memory'").get() as { id: string };

  expect(listPrecedents(db, { taskId: id, agent: "auditor" }, { since_watermark: 0 }, at).precedents.map((p) => [p.decision_event_id, p.cause, p.wrong_memory_entries])).toEqual([
    [7, null, null],
  ]);
});

it("前の異議群の after_rca が後の異議群の initial より後の id で着地しても、Precedent の cause は最後の異議群の判定(ADR 0170)", async () => {
  const db = seedFixtureBoard();
  projectAndPersist(db, {
    workerSpawnedEventId: FIXTURE_SPAWNED_EVENT_ID,
    transcriptPath: writeFixtureTranscript(await logDir(), `${FIXTURE_TASK}.${FIXTURE_SPAWNED_EVENT_ID}.stream.jsonl`),
  });
  const at = new Date("2026-09-28T00:00:00.000Z");
  const event = (payload: TaskScopedPayload) =>
    appendEvent(db, { taskId: FIXTURE_TASK, actorId: "human", origin: "webui", payload, at });
  const first = bundledObjection(db, FIXTURE_TASK, 7, at, "2回目は要らない");
  const second = bundledObjection(db, FIXTURE_TASK, 7, at, "箇条書きは5つに");
  event({ kind: "objection_attributed", entry_id: 7, objection_event_ids: [second], cause: "preference", evidence: "e", wrong_memory_entries: null, round: "initial" });
  event({ kind: "objection_attributed", entry_id: 7, objection_event_ids: [first], cause: "capability", evidence: "e", wrong_memory_entries: null, round: "after_rca" });
  registerMetaReview(db, "memory", at);
  // setup のみ: 登録した task の id を引く
  const { id } = db.prepare("SELECT id FROM tasks WHERE meta_review_subject = 'memory'").get() as { id: string };

  expect(listPrecedents(db, { taskId: id, agent: "auditor" }, { since_watermark: 0 }, at).precedents.map((p) => [p.decision_event_id, p.cause])).toEqual([
    [7, "preference"],
  ]);
});

/** FIXTURE_TASK が PR 7 を開いた盤面と、別の workspace で同じ番号の PR を開いた根 `other-root`。決着は PR を開いた根に
 *  刻まれる(ADR 0265 決定1)。根に決着を刻む `record`、投影済みの Episode の prMerged を読む `prMerged`、
 *  setup 用の `db` を返す。 */
async function seedRootWithPr() {
  const db = seedFixtureBoard();
  projectAndPersist(db, {
    workerSpawnedEventId: FIXTURE_SPAWNED_EVENT_ID,
    transcriptPath: writeFixtureTranscript(await logDir(), `${FIXTURE_TASK}.${FIXTURE_SPAWNED_EVENT_ID}.stream.jsonl`),
  });
  // setup のみ: 2つの workspace で、同じ番号の PR を開いた根
  db.prepare("UPDATE tasks SET pr_number = 7 WHERE id = ?").run(FIXTURE_TASK);
  db.prepare(
    `INSERT INTO tasks (id, type, status, workspace, title, purpose, completion_criteria, risk_flag, review_flag, sort_key,
       created_at, pr_number)
     VALUES ('other-root', 'work', 'done', 'other', 'ship', 'ship', 'ship', 0, 0, 2, '2026-08-20T05:50:48.374Z', 7)`,
  ).run();
  const record = (kind: "pr_merged" | "pr_merge_observed" | "pr_close_observed", taskId = FIXTURE_TASK) =>
    appendEvent(db, { taskId, actorId: "human", origin: "webui", payload: kind === "pr_close_observed" ? { kind, pr_number: 7 } : { kind, pr_number: 7, head: "0".repeat(40) }, at: new Date() });
  const prMerged = () => listEpisodes(db, { workspace: "sandbox", agent: "tako" })[0]!.prMerged;
  return { db, record, prMerged };
}

it.each(["pr_merged", "pr_merge_observed"] as const)(
  "PR を開いた根に刻まれた %s は、そのタスクの Episode の prMerged になる(issue #1822)",
  async (kind) => {
    const { record, prMerged } = await seedRootWithPr();
    record(kind);
    expect(prMerged()).toBe(7);
  },
);

it("別の workspace で同じ番号の PR を開いた根の merge は、そのタスクの prMerged に入らない(issue #1822)", async () => {
  const { record, prMerged } = await seedRootWithPr();
  record("pr_merged", "other-root");
  expect(prMerged()).toBeNull();
});

it("pr_close_observed だけの PR の prMerged は null(issue #1822)", async () => {
  const { record, prMerged } = await seedRootWithPr();
  record("pr_close_observed");
  expect(prMerged()).toBeNull();
});

it("内容で終わった根(landing_finished の根拠が content)の prMerged は null(ADR 0265 決定3)", async () => {
  const { db, prMerged } = await seedRootWithPr();
  appendEvent(db, {
    taskId: FIXTURE_TASK,
    actorId: BOARD_ACTOR_ID,
    origin: "board",
    payload: { kind: "landing_finished", pr_number: 7, basis: "content", landed_tip: "0".repeat(40) },
    at: new Date(),
  });
  expect(prMerged()).toBeNull();
});

it("上限で切れた transcript の Episode は、配分評価に compaction と commit の数を渡さない —— 切れた先を「無かった」と数えない(ADR 0477 決定3)", async () => {
  const db = seedFixtureBoard();
  const transcriptPath = writeFixtureTranscript(await logDir(), `${FIXTURE_TASK}.${FIXTURE_SPAWNED_EVENT_ID}.stream.jsonl`);
  cutAtLimit(transcriptPath);
  projectAndPersist(db, { workerSpawnedEventId: FIXTURE_SPAWNED_EVENT_ID, transcriptPath });

  expect(listEpisodes(db, {})[0]!.lines.cut).toBe(true);
  expect(episodeMarkerKinds(db, FIXTURE_SPAWNED_EVENT_ID)).toBeNull();
});
