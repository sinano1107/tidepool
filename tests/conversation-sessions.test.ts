import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { type ConversationEntry, readConversation, readConversationSession } from "../src/conversations.js";
import { type Db, openDb } from "../src/db.js";
import { appendEvent, type EventOrigin, type TaskScopedPayload } from "../src/events.js";
import { markProjectionPending, projectAndPersist } from "../src/precedent.js";
import { escalateTask, interviewRootIdOf, registerFailureQuestion, registerTask, type Task } from "../src/tasks.js";
import { HUMAN_WEBUI, interviewExaminee, markPickedUp, recordedSession, tempDirSync, WORKER_SPAWNED } from "./harness.js";

// 会話の session の読み: 経緯(メモと操作)と、完了の印(ADR 0552 決定7 / spec #5662「会話の読み」)。domain 層の釘(ADR 0107)。

const AT = new Date("2026-12-31T00:00:00.000Z");
const work = (db: Db, title: string, parent_id?: string): Task =>
  registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", ...(parent_id && { parent_id }) }, AT, ...HUMAN_WEBUI);
const says = (db: Db, task: { id: string }, payload: TaskScopedPayload, actorId = "deckhand", origin: EventOrigin = "worker") =>
  appendEvent(db, { taskId: task.id, actorId, origin, at: AT, payload });
const decision = (what: string, more: { notes?: number[] } = {}) => ({ kind: "decision_logged" as const, line: what, decision: { decision: what, why: "because", ...more } });
const entriesOf = (db: Db, task: Task) => readConversation({ db }, task.id)!.entries;
const sessionsOf = (db: Db, task: Task) => readConversation({ db }, task.id)!.sessions;
/** 経緯を1行ずつの文にしたもの。 */
const stepsOf = (db: Db, task: Task, session: number) =>
  readConversationSession({ db }, task.id, session)!.steps.map((step) => (step.kind === "note" ? `${step.number}. ${step.note}` : [step.tool, step.args, step.failed && "failed"].filter(Boolean).join(" ")));
const bash = (command: string) => ({ tool: "Bash", input: { command } });

it("会話は、その task たちの session を走り始めた順に、選ばれた実行設定とメモと操作の数つきで並べ、経緯の本文は運ばない", () => {
  const db = openDb(":memory:");
  const dir = tempDirSync("tidepool-transcripts-");
  const root = work(db, "chart the shoals");
  const child = work(db, "sound the channel", root.id);
  const first = recordedSession(db, child.id, AT, dir, [{ note: "Which datum?" }, bash("ls charts")]);
  const second = recordedSession(db, root.id, AT, dir, [bash("git log")]);
  recordedSession(db, work(db, "paint the hull").id, AT, dir, [{ note: "Which red?" }]);

  const setting = { agent: "deckhand", started_at: AT.toISOString(), provider: "anthropic", model: "opus", effort: "high" };
  expect(sessionsOf(db, root)).toEqual([
    { id: first.spawned, task_id: child.id, ...setting, notes: 1, operations: { count: 1, cut: false } },
    { id: second.spawned, task_id: root.id, ...setting, notes: 0, operations: { count: 1, cut: false } },
  ]);
  expect(JSON.stringify(readConversation({ db }, root.id))).not.toMatch(/Which datum|ls charts/);
});

it("session の経緯は、番号つきのメモと、道具と引数の操作が、起きた順に並ぶ。メモを書いた呼び出しは、メモとしてだけ並ぶ。位置の分からないメモは、前後のメモの隣に残る", () => {
  const db = openDb(":memory:");
  const dir = tempDirSync("tidepool-transcripts-");
  const root = work(db, "chart the shoals");
  const { spawned } = recordedSession(db, root.id, AT, dir, [
    { note: "lost before any", unbound: true }, bash("ls charts"), { note: "Which datum?" }, { note: "lost between", unbound: true },
    { tool: "Read", input: { file_path: "a.txt" }, failed: true }, { tool: "TodoWrite", input: { todos: [] } }, { note: "Low water." }, bash("make"), { note: "lost at the end", unbound: true },
  ]);

  expect(stepsOf(db, root, spawned)).toEqual([
    "Bash ls charts", "1. lost before any", "2. Which datum?", "3. lost between",
    "Read a.txt failed", "TodoWrite", "4. Low water.", "5. lost at the end", "Bash make",
  ]);
});

it("操作の一覧が無いことは、操作が無かったことと別に言い、メモはどの場合も読める", () => {
  const db = openDb(":memory:");
  const dir = tempDirSync("tidepool-transcripts-");
  const root = work(db, "chart the shoals");
  const note = { note: "Which datum?" };
  const idle = recordedSession(db, root.id, AT, dir, []).spawned;
  const cut = recordedSession(db, root.id, AT, dir, [note, bash("ls"), { note: "after the cut", unbound: true }], { tail: ['{"type":"tidepool_record_cut","message":"The board stopped recording here: this session reached the limit on what the board records from it."}'] }).spawned;
  const unreadable = recordedSession(db, root.id, AT, dir, [{ ...note, unbound: true }], { tail: ['{"type":"some_new_shape"}'] }).spawned;
  const open = () => {
    markPickedUp(db, root.id, AT);
    const spawned = says(db, root, WORKER_SPAWNED, "deckhand", "board");
    says(db, root, { kind: "note_written", body: note.note });
    return spawned;
  };
  const exit = (spawned: number) =>
    says(db, root, { kind: "worker_exited", exit_code: 0, signal: null, stderr_tail: null, reported_error: null, last_message: null, model_swaps: [], refusals: [], usage: null, output_closed: true, turn_ran: true, worker_spawned_event_id: spawned } as TaskScopedPayload, "deckhand", "board");
  const unstored = open();
  exit(unstored);
  const projecting = open();
  markProjectionPending(db, projecting);
  exit(projecting);
  const running = open();

  expect(sessionsOf(db, root).map(({ id, notes, operations }) => [id, notes, operations])).toEqual([
    [idle, 0, { count: 0, cut: false }],
    [cut, 2, { count: 1, cut: true }],
    [unreadable, 1, { missing: "unreadable" }],
    [unstored, 1, { missing: "no_list" }],
    [projecting, 1, { missing: "not_yet" }],
    [running, 1, { missing: "not_yet" }],
  ]);
  // 切れた記録で位置の分からない後ろのメモは、切れた先にある
  expect(stepsOf(db, root, cut)).toEqual(["1. Which datum?", "Bash ls", "2. after the cut"]);
  for (const session of [unreadable, unstored, projecting, running]) expect(stepsOf(db, root, session)).toEqual(["1. Which datum?"]);
});

it("投影器の版が上がっても、前の版で投影した session の操作は読める。読み直してあれば新しい方を読む", () => {
  const db = openDb(":memory:");
  const dir = tempDirSync("tidepool-transcripts-");
  const root = work(db, "chart the shoals");
  const { spawned } = recordedSession(db, root.id, AT, dir, [{ note: "Which datum?" }, bash("ls")]);
  db.prepare("UPDATE episodes SET extractor_version = '9'").run();
  expect(sessionsOf(db, root)[0]!.operations).toEqual({ count: 1, cut: false });
  expect(stepsOf(db, root, spawned)).toEqual(["1. Which datum?", "Bash ls"]);

  const transcriptPath = join(dir, `${root.id}.${spawned}.stream.jsonl`);
  appendFileSync(transcriptPath, `\n${readFileSync(transcriptPath, "utf8").split("\n")[2]!.replace("t1", "t9")}`);
  projectAndPersist(db, { workerSpawnedEventId: spawned, transcriptPath });
  expect(sessionsOf(db, root)[0]!.operations).toEqual({ count: 2, cut: false });
  expect(stepsOf(db, root, spawned)).toEqual(["1. Which datum?", "Bash ls", "Bash ls"]);
});

it("session の経緯は、その session が居る会話からだけ読める。受験者の session は会話に無い", () => {
  const db = openDb(":memory:");
  const dir = tempDirSync("tidepool-transcripts-");
  const [root, other] = [work(db, "chart the shoals"), work(db, "paint the hull")];
  const { spawned } = recordedSession(db, root.id, AT, dir, [bash("ls")]);
  const examinee = interviewExaminee(db, AT);
  const answered = recordedSession(db, examinee.id, AT, dir, [bash("ls")]).spawned;

  expect(readConversationSession({ db }, root.id, spawned)).toMatchObject({ id: spawned, task_id: root.id });
  for (const [task, session] of [[other.id, spawned], [root.id, 999], [root.id, spawned + 1], ["no-such-task", spawned], [interviewRootIdOf(db, examinee)!, answered]] as const) {
    expect(readConversationSession({ db }, task, session)).toBeUndefined();
  }
  expect(readConversation({ db }, examinee.id)!.sessions.map(({ id }) => id)).not.toContain(answered);
});

it("記録が指すメモは、番号と本文つきで記録に載る。同じ task の前の session のメモは、その session の番号で載る", () => {
  const db = openDb(":memory:");
  const dir = tempDirSync("tidepool-transcripts-");
  const root = work(db, "chart the shoals");
  const first = recordedSession(db, root.id, AT, dir, [{ note: "Which datum?" }, { note: "Low water, says the pilot." }]);
  const second = recordedSession(db, root.id, AT, dir, [{ note: "The pilot is right." }], {
    during: ([note]) => {
      says(db, root, { kind: "fact_recorded", fact: "the datum is low water", notes: [note!] });
      says(db, root, decision("chart from low water", { notes: [first.notes[1]!, note!] }));
      says(db, root, decision("use red"));
    },
  });

  const [fact, chosen, plain] = entriesOf(db, root).filter(({ kind }) => kind !== "session_ended") as Array<ConversationEntry & { notes?: unknown }>;
  const own = { id: second.notes[0], number: 1, note: "The pilot is right.", worker_spawned_event_id: second.spawned };
  expect(fact!.notes).toEqual([own]);
  expect(chosen!.notes).toEqual([{ id: first.notes[1], number: 2, note: "Low water, says the pilot.", worker_spawned_event_id: first.spawned }, own]);
  expect(plain).not.toHaveProperty("notes");
});

it("worker が出した質問は、出した session を言う。盤面が出した質問は言わない", () => {
  const db = openDb(":memory:");
  const dir = tempDirSync("tidepool-transcripts-");
  const root = work(db, "chart the shoals");
  const { spawned } = recordedSession(db, root.id, AT, dir, [], {
    during: () => escalateTask(db, root, { context: "c", questions: [{ title: "which datum?", options: ["low", "mean"], recommendation: "low" }] }, "deckhand", AT, "worker"),
  });
  registerFailureQuestion(db, work(db, "sound", root.id), "stuck", "it stopped", AT);

  expect(entriesOf(db, root).flatMap((entry) => (entry.kind === "question" ? [[entry.title, entry.worker_spawned_event_id]] : []))).toEqual([["which datum?", spawned], ["stuck", null]]);
});

it("完了は、盤面がその後に戻した指示の file を持つ。まだ1行の完了も同じで、次の pickup より後に戻したものは持たない", () => {
  const db = openDb(":memory:");
  const [root, old] = [work(db, "chart the shoals"), work(db, "paint the hull")];
  const completes = (task: Task, typed: boolean) =>
    says(db, task, { kind: "completion_reported", completion_report: "done", tree_context: null, ...(typed && { completion: { conclusion: "done", checked: [], not_done: [] } }) });
  const reverts = (task: Task, commit: string) => says(db, task, { kind: "instruction_reverted", commit, paths: ["AGENTS.md"], question_id: "q" }, BOARD_ACTOR_ID, "board");
  completes(root, true);
  markPickedUp(db, root.id, AT);
  reverts(root, "c1");
  completes(root, true);
  reverts(root, "c2");
  completes(old, false);
  reverts(old, "c3");

  const reverted = (task: Task) => entriesOf(db, task).map((entry) => (entry as { instruction_files_reverted_by_board?: unknown }).instruction_files_reverted_by_board);
  expect(reverted(root)).toEqual([undefined, { commit: "c2", paths: ["AGENTS.md"] }]);
  expect(reverted(old)).toEqual([{ commit: "c3", paths: ["AGENTS.md"] }]);
});

it("盤面が組む欄とメモからは checkout の在り処を伏せ、操作の引数は worker が書いたまま返す(ADR 0485 決定3)", () => {
  const db = openDb(":memory:");
  const dir = tempDirSync("tidepool-transcripts-");
  const root = work(db, "chart the shoals");
  says(db, root, { kind: "task_checkout_opened", path: "/srv/checkouts/root" }, BOARD_ACTOR_ID, "board");
  const { spawned } = recordedSession(db, root.id, AT, dir, [bash("ls /srv/checkouts/root"), { note: "nothing in /srv/checkouts/root" }], { during: ([note]) => says(db, root, decision("go", { notes: [note!] })) });

  expect(stepsOf(db, root, spawned)).toEqual(["Bash ls /srv/checkouts/root", "1. nothing in <task checkout>"]);
  expect(JSON.stringify(readConversation({ db }, root.id))).not.toContain("/srv/checkouts");
});
