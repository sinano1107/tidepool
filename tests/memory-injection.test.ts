import { expect, it } from "vitest";
import { BOARD_TERMS, definitionsOf } from "../src/board-terms.js";
import { openDb } from "../src/db.js";
import { getEvent, listEvents, listEventsOfKinds } from "../src/events.js";
import {
  approveMemoryProposal,
  buildMemoryInjection,
  changeMemorySettings,
  createBehaviorCandidate,
  defineMemoryBranch,
  HUMAN_AUTHOR,
  humanEntryInput,
  injectsMemoryIndex,
  invalidateMemoryEntry,
  readMemory,
  readMemorySettings,
  recordBehavior,
  recordExemplar,
  recordKnowledge,
  recordMemoryInjection,
  repairReplace,
  searchMemory,
} from "../src/memory.js";


import { getTask, listChildren, logDecision, registerTask, type Task } from "../src/tasks.js";
import { commitTriage, raiseObjection } from "../src/triage.js";
import { declared, fixtureMemoryWrites } from "./declared.js";
import { approveCandidateForTest, examineeRootId, HUMAN_WEBUI, interviewExaminee, markPickedUp, POSED_HEAD, poseAccepted } from "./harness.js";


const at = new Date("2026-09-14T00:00:00.000Z");

function board(task = { title: "fix tide chart", purpose: "chart drifts", completion_criteria: "tests pass" }) {
  const db = openDb(":memory:");
  const registered = registerTask(db, { type: "work", ...task }, at, ...HUMAN_WEBUI);
  /** 出所の event を渡せば task 自身の worker が書いた candidate(書き手の部分木の task に届く、ADR 0449 決定1)、渡さなければ人間の approved。 */
  const record = (over: { path?: string; title?: string; text?: string; scope?: string | null; event_id?: number }) => {
    const { event_id, ...rest } = over;
    const fields = { scope: "tidepool", path: "notes", title: "t", text: "x", ...rest };
    return (
      event_id === undefined
        ? recordKnowledge(db, fixtureMemoryWrites(declared), { ...fields, author: HUMAN_AUTHOR }, "webui", at)
        : recordKnowledge(db, fixtureMemoryWrites(declared), { ...fields, source: { event_id }, author: { activity: "worker_verb", name: "deckhand" } }, "worker", at, registered.id)
    ).entry_id;
  };
  const define = (path: string, text: string) =>
    defineMemoryBranch(db, declared, { scope: "tidepool", path, text, author: HUMAN_AUTHOR }, "webui", at).entry_id;
  return { db, task: registered, record, define };
}

it("注入節は全階層の INDEX(枝の名前 + 定義、未定義は (undefined)、深さ優先で深さごとに字下げ)と、task の title / purpose / completion criteria のどれかの語に当たる関連 leaf を本文なしのポインタ(title・path・出所の種別)として英語で並べる", () => {
  const { db, task, record, define } = board();
  const tide = define("tide", "Tide charts and the data that feeds them.");
  const chart = record({ path: "tide", title: "Chart source", text: "The chart reads tides.csv." });
  const decision = logDecision(db, task, "chose csv", "deckhand", at, "worker");
  const drift = record({ path: "tide/drift", title: "Drift cause", text: "Clock skew causes drift.", event_id: decision });
  record({ path: "deploy", title: "Deploy to the Pi", text: "Run deploy-pi." });

  const injection = buildMemoryInjection(db, task, declared("tidepool"), "deckhand");

  expect(injection.section).toBe(
    [
      "## Memory",
      "",
      "Board memory for this workspace. Browse deeper with browse_memory and find more with search_memory. " +
        "An entry marked unapproved was written by an agent on related work and no human has approved it yet: weigh it as that agent's claim. " +
        "An entry's source says who vouches for it: human (a human wrote it), record (an agent cited a board record or commit from outside " +
        "its own work — checkable, but not verified), or inference (an agent's own reasoning, or records its own work wrote). Each index " +
        "line is a branch and its definition — what is filed under it, or (undefined) — and a closing line, when " +
        "present, counts the relevant entries omitted and the depth the index is shown to; browse or search for the " +
        "rest. Relevant entries are pointers ranked by relevance, without their text: read the ones that bear on " +
        `your task with read_memory before acting. ${definitionsOf("definition")}`,
      "",
      "### Index",
      "",
      "- deploy/ — (undefined)",
      "- tide/ — Tide charts and the data that feeds them.",
      "  - drift/ — (undefined)",
      "",
      "### Relevant entries",
      "",
      `- #${chart} Chart source (path: tide, source: human)`,
      `- #${drift} Drift cause (path: tide/drift, source: inference) — unapproved, written by task ${task.id}`,
    ].join("\n"),
  );
  expect(injection).toMatchObject({ index_depth: 2, index_max_depth: 2, omitted: 0 });
  expect(injection.entries[0]).toEqual({ id: tide, version: tide });
  expect(injection.entries.slice(1).map((e) => e.id).sort()).toEqual([chart, drift].sort());
});

it("他 agent 宛の Behavior・他 workspace・candidate・無効化済みは、関連語に当たっても注入されず INDEX にも出ない", () => {
  const { db, task, record } = board();
  const shown = record({ path: "tide", title: "tide shown", text: "tide chart" });
  const boardWide = record({ path: "tide", title: "tide board-wide", text: "tide chart", scope: null });
  record({ path: "sandbox", title: "tide other workspace", text: "tide chart", scope: "sandbox" });
  const invalidated = record({ path: "stale", title: "tide invalidated", text: "tide chart" });
  invalidateMemoryEntry(db, { entry_id: invalidated, reason: "environment" }, "human", "webui", at);
  const behavior = (path: string, addressee: string) =>
    createBehaviorCandidate(
      db,
      fixtureMemoryWrites(declared),
      { scope: "tidepool", path, title: `tide for ${addressee}`, text: "tide chart", addressee, source: { commit: "0a46a46" }, author: { activity: "rca", name: "auditor" } },
      "board",
      at,
    ).entry_id;
  behavior("candidate", "deckhand");
  const elsewhere = behavior("elsewhere", "someone-else");
  const addressed = behavior("tide", "deckhand");
  for (const id of [elsewhere, addressed])
    approveMemoryProposal(db, declared, { kind: "memory", op: "approve", candidate_id: id, replaces: [] }, "question-1", "webui", at);

  const injection = buildMemoryInjection(db, task, declared("tidepool"), "deckhand");

  expect(injection.entries.map((e) => e.id).sort()).toEqual([shown, boardWide, addressed].sort());
  expect(injection.section).toContain("### Index\n\n- tide/ — (undefined)\n\n###");
});

it("人間が書いた Behavior は書いた時点で approved になり、宛先の agent の注入に載って他の agent には載らない(ADR 0152)", () => {
  const { db, task } = board();
  const { entry_id } = recordBehavior(
    db,
    declared,
    humanEntryInput(db, { workspace: "tidepool", path: "tide", title: "Re-read the tide chart", text: "Re-read the tide chart before editing it.", addressee: "deckhand" }),
    "webui",
    at,
  );

  expect(buildMemoryInjection(db, task, declared("tidepool"), "deckhand").entries).toEqual([{ id: entry_id, version: entry_id }]);
  expect(buildMemoryInjection(db, task, declared("tidepool"), "someone-else").entries).toEqual([]);
});

it("人間が書いたエントリは、原文にだけある語では関連 leaf に並ばない —— 索引は英語だけ(#1052)", () => {
  const { db, task } = board({ title: "道具立て", purpose: "見直す", completion_criteria: "揃う" });
  const input = { workspace: "tidepool", path: "notes", title: "Toolchain", text: "Use Node 22.", original_title: "道具立て", original_text: "Node 22 を使う" };
  recordKnowledge(db, fixtureMemoryWrites(declared), humanEntryInput(db, input), "webui", at);

  expect(buildMemoryInjection(db, task, declared("tidepool"), "deckhand").entries).toEqual([]);
});

it("decision entry を出所に持つ Exemplar も、注釈の text で関連 leaf のポインタに並び、出所の種別は人間が書いたので human(ADR 0153 / ADR 0449 決定2)", () => {
  const { db, task } = board();
  const decision = logDecision(db, task, "reset the chart clock", "deckhand", at, "worker");
  const { entry_id } = recordExemplar(
    db,
    declared,
    humanEntryInput(db, {
      workspace: "tidepool",
      path: "tide",
      title: "Clock reset case",
      addressee: null,
      source_event_id: decision,
      annotations: [{ anchor: "whole", polarity: "imitate", text: "When the chart drifts, reset its clock first." }],
    }),
    "webui",
    at,
  );

  expect(buildMemoryInjection(db, task, declared("tidepool"), "deckhand").section).toContain(`- #${entry_id} Clock reset case (path: tide, source: human)`);
});

it("英語の自然文の task では、stopword しか共有しない leaf は関連 leaf に入らない(#606 の実測: 4枝 10 leaf → 2件)", () => {
  const { db, task, record } = board({
    title: "Fix the settings tab layout on narrow screens",
    purpose: "The tab is cramped when the window is small, so nobody can use it, and it should be usable",
    completion_criteria: "It renders without overflow at 400px",
  });
  const admin = record({ path: "webui", title: "Settings tab is the admin surface", text: "Admin controls are sections of one tab." });
  const breakpoints = record({ path: "webui", title: "Mobile breakpoints", text: "Below 600px the board column is narrow." });
  record({ path: "webui", title: "Episodes open in a drawer", text: "The drawer is on the right of the board." });
  record({ path: "deploy", title: "Deploy to the Pi", text: "Run deploy-pi from the Mac and it restarts the service." });
  record({ path: "deploy", title: "Funnel is public", text: "The vault is behind Auth0 and it is exposed by Funnel." });
  record({ path: "deploy/vm", title: "Tests run in the VM", text: "The Lima VM is where the suite runs." });
  record({ path: "copy", title: "Japanese copy quality bar", text: "A translated tone is not accepted for the UI." });
  record({ path: "copy", title: "Agent-facing text is English", text: "Prompts and tool descriptions are in English." });
  record({ path: "build", title: "Build uses tsc", text: "The build is tsc with no bundler." });
  record({ path: "build", title: "The landing runs after merge-back", text: "It is on the main branch." });

  const injection = buildMemoryInjection(db, task, declared("tidepool"), "deckhand");

  expect(injection.entries.map((e) => e.id).sort()).toEqual([admin, breakpoints].sort());
});

it.each([
  ["src/memory.tsの注入を直す", ["Injection"]],
  ["`buildMemoryInjection`を直す", ["Injection"]],
  ["決定は0083の決定9に沿う", ["No threshold"]],
  ["潮汐のdriftを直す", ["Tide chart"]],
  ["注入（src/memory.ts）、drift。", ["Injection", "Tide chart"]],
])("CJK に空白なしで接した識別子・英単語も独立の語として引くので、title %j の task には leaf %j が関連 leaf に並ぶ(#1178)", (title, expected) => {
  const { db, task, record } = board({ title, purpose: "注入の不具合を直す", completion_criteria: "テストが通る" });
  const ids: Record<string, number> = {
    Injection: record({ path: "memory", title: "Injection", text: "buildMemoryInjection in src/memory.ts joins the index and the relevant entries." }),
    "No threshold": record({ path: "adr", title: "No threshold", text: "ADR 0083 decision 9: no relevance threshold." }),
    "Tide chart": record({ path: "tide", title: "Tide chart", text: "The tide chart shows drift when the clock skews." }),
  };

  const injection = buildMemoryInjection(db, task, declared("tidepool"), "deckhand");

  expect(injection.entries.map((e) => e.id).sort()).toEqual(expected.map((key) => ids[key]).sort());
});

it("句読点で切れた title は切れ目ごとの phrase の OR で引くので、title「設定を直す、テストを通す。」の task には text「設定を直す」の leaf が関連 leaf に並ぶ(#1180)", () => {
  const { db, task, record } = board({ title: "設定を直す、テストを通す。", purpose: "chart drifts", completion_criteria: "tests pass" });
  const leaf = record({ path: "settings", title: "Settings fix", text: "設定を直す" });
  record({ path: "deploy", title: "Deploy to the Pi", text: "It runs on the Pi." });

  const injection = buildMemoryInjection(db, task, declared("tidepool"), "deckhand");

  expect(injection.entries.map((e) => e.id)).toEqual([leaf]);
});

it("task の title も NFC に揃えてから引くので、title ガイド(NFD)の task には text「ガイドを読む」(NFC)の leaf が関連 leaf に並ぶ(#1189)", () => {
  const { db, task, record } = board({ title: "ガイド".normalize("NFD"), purpose: "chart drifts", completion_criteria: "tests pass" });
  const leaf = record({ path: "guide", title: "Guide", text: "ガイドを読む".normalize("NFC") });
  record({ path: "deploy", title: "Deploy to the Pi", text: "It runs on the Pi." });

  const injection = buildMemoryInjection(db, task, declared("tidepool"), "deckhand");

  expect(injection.entries.map((e) => e.id)).toEqual([leaf]);
});

it("title / purpose / completion criteria が stopword だけの task は、関連 leaf なし・INDEX ありの節を組む", () => {
  const { db, task, record } = board({ title: "The", purpose: "it is", completion_criteria: "a" });
  record({ path: "deploy", title: "Deploy to the Pi", text: "It is on the Pi." });

  const injection = buildMemoryInjection(db, task, declared("tidepool"), "deckhand");

  expect(injection.entries).toEqual([]);
  expect(injection.section).toContain("### Index\n\n- deploy/ — (undefined)");
  expect(injection.section).not.toContain("### Relevant entries");
});

it("主題つきの meta-review には INDEX の代わりに指針の節が付き、走る agent 宛てか全員宛ての盤面全体の approved な Behavior と Exemplar だけが id・種別・title・path の行で載る —— 他の宛先・workspace scope・Knowledge は載らない(ADR 0279 決定2)", () => {
  const { db, task, record } = board();
  const behavior = (workspace: string | null, addressee: string | null, title: string) =>
    recordBehavior(db, declared, humanEntryInput(db, { workspace, path: "review", title, text: `${title}.`, addressee }), "webui", at).entry_id;
  const mine = behavior(null, "deckhand", "Fold duplicates first");
  const everyone = behavior(null, null, "Cite the precedent");
  const annotations = [{ anchor: "whole", polarity: "imitate", text: "Fold like this." }];
  const source_event_id = logDecision(db, task, "folded 12 into 5", "deckhand", at, "worker");
  const exemplar = recordExemplar(db, declared, humanEntryInput(db, { workspace: null, path: "review", title: "Fold case", addressee: null, source_event_id, annotations }), "webui", at).entry_id;
  behavior(null, "someone-else", "Not for this agent");
  behavior("tidepool", "deckhand", "Workspace scoped");
  record({ path: "review", title: "Board-wide knowledge", scope: null });
  for (const subject of ["memory", "routing"] as const) {
    const review = registerTask(db, { type: "review", title: "t", purpose: "p", completion_criteria: "c", meta_review_subject: subject }, at, ...HUMAN_WEBUI);

    const guidance = buildMemoryInjection(db, review, declared("tidepool"), "deckhand");

    expect(guidance.section).toBe(
      [
        "## Guidance",
        "",
        "Approved board-wide behaviors and exemplars addressed to you. Read the ones that bear on your judgments with " +
          `read_memory_entries before acting on them. ${BOARD_TERMS.behavior.definition}. ${BOARD_TERMS.exemplar.definition}.`,
        "",
        `- #${mine} behavior Fold duplicates first (path: review)`,
        `- #${everyone} behavior Cite the precedent (path: review)`,
        `- #${exemplar} exemplar Fold case (path: review)`,
      ].join("\n"),
    );
    expect(guidance).toMatchObject({ entries: [mine, everyone, exemplar].map((id) => ({ id, version: id })), omitted: 0, index_depth: 0 });
    expect(guidance.tokens).toBeGreaterThan(0);
  }
});

it("指針の節は worker の注入と同じ盤面の上限で、行を下から落として落とした件数を末尾に出す。載る行が無ければ節を出さない", () => {
  const { db } = board();
  const review = registerTask(db, { type: "review", title: "t", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  expect(buildMemoryInjection(db, review, declared("tidepool"), "deckhand")).toMatchObject({ section: null, entries: [], tokens: 0 });
  const ids = [0, 1, 2].map(
    (i) => recordBehavior(db, declared, humanEntryInput(db, { workspace: null, path: "review", title: `Rule ${i}`, text: "x", addressee: null }), "webui", at).entry_id,
  );
  const full = buildMemoryInjection(db, review, declared("tidepool"), "deckhand");
  changeMemorySettings(db, { injection_token_cap: full.tokens - 1 }, "webui", at);

  const capped = buildMemoryInjection(db, review, declared("tidepool"), "deckhand");

  expect(capped).toMatchObject({ entries: ids.slice(0, 2).map((id) => ({ id, version: id })), omitted: 1 });
  expect(capped.section).toMatch(/\n\n1 entry omitted$/);
  expect(capped.tokens).toBeLessThanOrEqual(full.tokens - 1);
});

it("meta-review の下の主題の修理子(memory_repair / routing_repair)には meta-review と同じ指針の節が付き、盤面全体の宛先つき Behavior が行で載って既定 workspace のエントリは載らない —— 祖先に meta-review の無い memory_repair は今どおり worker の INDEX(ADR 0283 決定3)", () => {
  const { db, task, record } = board();
  record({ path: "tide", title: "fix tide chart" });
  const habit = recordBehavior(db, declared, humanEntryInput(db, { workspace: null, path: "habits", title: "Cite the precedent", text: "Cite the precedent.", addressee: "deckhand" }), "webui", at).entry_id;
  const repairUnder = (parent: { id: string }, type: "memory_repair" | "routing_repair") =>
    registerTask(db, { type, title: "fix tide chart", purpose: "p", completion_criteria: "c", parent_id: parent.id }, at, ...HUMAN_WEBUI);
  const review = (subject: "memory" | "routing") =>
    registerTask(db, { type: "review", title: `${subject} meta-review`, purpose: "p", completion_criteria: "c", meta_review_subject: subject }, at, ...HUMAN_WEBUI);

  for (const repair of [repairUnder(review("memory"), "memory_repair"), repairUnder(review("routing"), "routing_repair")]) {
    const guidance = buildMemoryInjection(db, repair, declared("tidepool"), "deckhand");
    expect(guidance.section).toMatch(/^## Guidance\n/);
    expect(guidance.section).toContain(`- #${habit} behavior Cite the precedent (path: habits)`);
    expect(guidance.entries).toEqual([{ id: habit, version: habit }]);
  }
  const workerRepair = buildMemoryInjection(db, repairUnder(task, "memory_repair"), declared("tidepool"), "deckhand");
  expect(workerRepair.section).toMatch(/^## Memory\n/);
  expect(workerRepair.section).toContain("fix tide chart");
});

it("approved が1つも見えなければ節を出さず、entries は空", () => {
  const { db, task, record } = board();
  record({ path: "tide", title: "tide elsewhere", scope: "sandbox" });
  expect(buildMemoryInjection(db, task, declared("tidepool"), "deckhand")).toMatchObject({
    section: null,
    entries: [],
    tokens: 0,
    index_depth: 0,
    index_max_depth: 0,
    omitted: 0,
  });
});

it("上限を超えると 関連 leaf を順位の下から1件ずつ → INDEX を深い階層から1段ずつ の順に削り、最上位 INDEX は上限を超えても残る。印は削ったときだけ末尾に出る", () => {
  const { db, task, record, define } = board({ title: "tide", purpose: "p", completion_criteria: "c" });
  const long = (name: string) => `${name} ${"holds one kind of note ".repeat(10)}`;
  const top = define("tide", long("tide"));
  const middle = define("tide/a", long("a"));
  const deepest = define("tide/a/b", long("b"));
  for (let i = 0; i < 3; i++) record({ path: "tide/a/b", title: `Tide note number ${i}`, text: `tide ${"filler ".repeat(100)}` });
  const inject = (cap: number) => {
    changeMemorySettings(db, { injection_token_cap: cap }, "webui", at);
    return buildMemoryInjection(db, task, declared("tidepool"), "deckhand");
  };
  // 上限を直前のトークン数の1つ下にすると、ちょうど1段だけ削れる
  const next = (previous: { tokens: number }) => inject(previous.tokens - 1);
  const definitions = (...ids: number[]) => ids.map((id) => ({ id, version: id }));

  const full = inject(2000);
  const leaves = full.entries.slice(3);
  expect(leaves).toHaveLength(3);
  expect(full).toMatchObject({ index_depth: 3, index_max_depth: 3, omitted: 0, entries: [...definitions(top, middle, deepest), ...leaves] });
  expect(full.section).not.toContain("filler");
  expect(full.section).not.toMatch(/(omitted|depth \d of \d)$/);

  const oneDropped = next(full);
  expect(oneDropped).toMatchObject({ index_depth: 3, omitted: 1, entries: [...definitions(top, middle, deepest), ...leaves.slice(0, 2)] });
  expect(oneDropped.section).toMatch(/\n\n1 relevant entry omitted$/);

  const twoDropped = next(oneDropped);
  expect(twoDropped).toMatchObject({ index_depth: 3, omitted: 2, entries: [...definitions(top, middle, deepest), ...leaves.slice(0, 1)] });
  expect(twoDropped.section).toMatch(/\n\n2 relevant entries omitted$/);

  const allDropped = next(twoDropped);
  expect(allDropped).toMatchObject({ index_depth: 3, omitted: 3, entries: definitions(top, middle, deepest) });
  expect(allDropped.section).not.toContain("### Relevant entries");
  expect(allDropped.section).toMatch(/\n\n3 relevant entries omitted$/);

  const depth2 = next(allDropped);
  expect(depth2).toMatchObject({ index_depth: 2, index_max_depth: 3, omitted: 3, entries: definitions(top, middle) });
  expect(depth2.section).toMatch(/\n\n3 relevant entries omitted; index shown to depth 2 of 3$/);

  for (const indexOnly of [next(depth2), inject(1)]) {
    expect(indexOnly).toMatchObject({ index_depth: 1, omitted: 3, entries: definitions(top) });
    expect(indexOnly.tokens).toBeGreaterThan(1);
    expect(indexOnly.section).toMatch(/### Index\n\n- tide\/ — .*\n\n3 relevant entries omitted; index shown to depth 1 of 3$/);
  }
});

it("INDEX を浅くせずに関連 leaf だけ落としたときは、印は件数だけ", () => {
  const { db, task, record } = board({ title: "tide", purpose: "p", completion_criteria: "c" });
  for (let i = 0; i < 2; i++) record({ path: "tide", title: `Tide note number ${i}` });
  changeMemorySettings(db, { injection_token_cap: 1 }, "webui", at);
  const injection = buildMemoryInjection(db, task, declared("tidepool"), "deckhand");
  expect(injection).toMatchObject({ index_depth: 1, index_max_depth: 1, omitted: 2 });
  expect(injection.section).toMatch(/- tide\/ — \(undefined\)\n\n2 relevant entries omitted$/);
});

it("関連 leaf は呼び手が渡した英語の view で引く —— 日本語だけの task の語では当たらない leaf も、view の語で並ぶ(ADR 0175 決定1)", () => {
  const { db, task, record } = board({ title: "潮汐グラフのずれを直す", purpose: "タイムゾーンの補正が二重にかかる", completion_criteria: "テストが通る" });
  const drift = record({ path: "tide", title: "Chart drift", text: "The tide chart drifts when the timezone offset is applied twice." });

  expect(buildMemoryInjection(db, task, declared("tidepool"), "deckhand").entries).toEqual([]);
  expect(buildMemoryInjection(db, task, declared("tidepool"), "deckhand", { view: "Fix the tide chart drift" }).entries).toEqual([{ id: drift, version: drift }]);
});

it.each([
  ["英語の view で引いた", { view: "Deploy to the Pi" }, "deploy"],
  ["訳す対象だが撃たなかった", { reason: "throttled" }, "chart"],
  ["訳す対象だが撃って失敗した", { reason: "failed", message: "translation timed out" }, "chart"],
] as const)("%s注入は、記録の query にその文面か理由を持ち、訳せなかったときは task の原語で引く(ADR 0175 決定4・5)", (_, query, hit) => {
  const { db, task, record } = board();
  const ids = {
    chart: record({ path: "tide", title: "Chart source", text: "The chart reads tides.csv." }),
    deploy: record({ path: "deploy", title: "Deploy to the Pi", text: "Run deploy-pi." }),
  };

  const eventId = recordMemoryInjection(db, task.id, "deckhand", 42, buildMemoryInjection(db, task, declared("tidepool"), "deckhand", query), at);

  expect(getEvent(db, eventId)!.payload).toMatchObject({ entries: [{ id: ids[hit], version: ids[hit] }], query });
});

it("注入の記録は task 帰属・agent 名義の memory_injected で、worker_spawned の event id・組んだ時点の watermark・entry の id と版・トークン数・INDEX の深さと全深さ・落とした件数・計数器の id と版を持つ。訳す対象でない注入は query の欄を持たない", () => {
  const { db, task, record } = board();
  const chart = record({ path: "tide", title: "Chart source", text: "The chart reads tides.csv." });
  const injection = buildMemoryInjection(db, task, declared("tidepool"), "deckhand");

  const eventId = recordMemoryInjection(db, task.id, "deckhand", 42, injection, at);

  expect(getEvent(db, eventId)).toMatchObject({
    task_id: task.id,
    actor_id: "deckhand",
    origin: "board",
    payload: {
      kind: "memory_injected",
      worker_spawned_event_id: 42,
      watermark: chart,
      entries: [{ id: chart, version: chart }],
      tokens: injection.tokens,
      index_depth: 1,
      index_max_depth: 1,
      omitted: 0,
      tokenizer: "gpt-tokenizer/o200k_base",
      tokenizer_version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
    },
  });
  expect(injection.tokens).toBeGreaterThan(0);
  expect(getEvent(db, eventId)!.payload).not.toHaveProperty("query");
});

it("注入上限は未設定なら 2,000 トークンで、変更は読み口に効き、人間名義・task 無しの memory_settings_changed を残し、周期は載らない(issue #924)", () => {
  const db = openDb(":memory:");
  expect(readMemorySettings(db)).toEqual({ injection_token_cap: 2000 });

  changeMemorySettings(db, { injection_token_cap: 500 }, "webui", at);

  expect(readMemorySettings(db)).toEqual({ injection_token_cap: 500 });
  const [event] = listEventsOfKinds(db, ["memory_settings_changed"]);
  expect(event).toMatchObject({ task_id: null, actor_id: "human", origin: "webui" });
  expect(event?.payload).toEqual({ kind: "memory_settings_changed", injection_token_cap: 500 });
});

it("受験者が読む枝の定義を Interview の root の定義が置き換えても、受験者の注入の INDEX には置き換えられた定義が生きて出る —— 視界に無い後継による無効化はその読み手には起きていない(ADR 0264 決定4)", () => {
  const { db, task } = board({ title: "add a parser", purpose: "write a parser", completion_criteria: "the parser works" });
  const examinee = interviewExaminee(db, at);
  const author = { activity: "worker_verb" as const, name: "deckhand" };
  const production = defineMemoryBranch(db, declared, { scope: "tidepool", path: "parser", text: "What the production work files.", author: HUMAN_AUTHOR }, "webui", at).entry_id;
  const replacing = defineMemoryBranch(db, declared, { scope: "tidepool", path: "parser", text: "What the root files.", author, supersedes: [production] }, "worker", at, examineeRootId(db, examinee.id));
  approveCandidateForTest(db, replacing.entry_id, [production], at);

  expect(buildMemoryInjection(db, examinee, declared("tidepool"), "deckhand").section).toContain("### Index\n\n- parser/ — What the production work files.");
  expect(buildMemoryInjection(db, task, declared("tidepool"), "deckhand").section).toContain("### Index\n\n- parser/ — What the root files.");
});

it("読み手が pin の子のとき、出所の event の task がどの Interview の root か pin の子であるエントリは、書き手を問わず INDEX・関連 leaf に出ず、上限で落とした件数にも数えない —— 出所が commit のものには出て、本番の task と root には出る(ADR 0264 決定3)", () => {
  const probe = { title: "add a parser", purpose: "write a parser", completion_criteria: "the parser works" };
  const { db, task } = board(probe);
  const opus = { provider: "anthropic", model: "claude-opus-5-5", effort: "high" };
  const interview = (targets: object[]) =>
    poseAccepted(
      db,
      registerTask(db, { type: "interview", title: "interview", hypothesis: "the targets write the parser", tier: "standard", interview_targets: targets as never }, at, ...HUMAN_WEBUI),
      { ...probe, probe: probe.purpose, rubric: "tests pass" },
      "auditor",
      at,
      "worker",
      POSED_HEAD,
    );
  const [examinee, sibling] = interview([opus, { ...opus, effort: "low" }]);
  const [otherPinChild] = interview([opus]);
  const root = getTask(db, examineeRootId(db, examinee!.id))!;
  const posed = listEvents(db, root.id).find((e) => e.kind === "decision_logged")!.id;
  const worker = (writer: { id: string }, path: string, title: string, source: { commit: string } | { event_id: number }) =>
    recordKnowledge(db, fixtureMemoryWrites(declared), { scope: "tidepool", path, title, text: "the parser", source, author: { activity: "worker_verb", name: "deckhand" } }, "worker", at, writer.id).entry_id;
  // 本番の approved は人間の書き込み —— worker の Knowledge は candidate で書き手の部分木にだけ届く(ADR 0449 決定1)
  const production = recordKnowledge(db, fixtureMemoryWrites(declared), { scope: "tidepool", path: "parser", title: "parser production", text: "the parser", author: HUMAN_AUTHOR }, "webui", at).entry_id;
  const fromSibling = worker(task, "parser/answers", "parser cited", { event_id: logDecision(db, sibling!, "chose a lexer", "deckhand", at, "worker") });
  const human = { workspace: "tidepool", path: "probes", addressee: null };
  const exemplar = recordExemplar(
    db,
    declared,
    humanEntryInput(db, { ...human, title: "parser exemplar", source_event_id: posed, annotations: [{ anchor: "whole", polarity: "imitate", text: "the parser" }] }),
    "webui",
    at,
  ).entry_id;
  const behavior = recordBehavior(
    db,
    declared,
    humanEntryInput(db, { ...human, title: "parser behavior", text: "the parser", source_event_id: logDecision(db, otherPinChild!, "chose a grammar", "deckhand", at, "worker") }),
    "webui",
    at,
  ).entry_id;

  const injection = buildMemoryInjection(db, examinee!, declared("tidepool"), "deckhand");

  expect(injection.entries.map((e) => e.id)).toEqual([production]);
  expect(injection).toMatchObject({ omitted: 0, index_max_depth: 1 });
  // preamble の文(出所の種別の説明の cited)ではなく、INDEX と関連 leaf の行
  expect(injection.section!.split("### Index")[1]).not.toMatch(/answers|probes|cited|exemplar|behavior/);
  // root の題は probe の語を持たないので、関連 leaf を同じ語で引くよう題を揃える
  for (const [reader, seen] of [
    [task, [production, fromSibling, exemplar, behavior]],
    [{ ...probe, id: root.id }, [production, exemplar, behavior]],
  ] as const) {
    expect(buildMemoryInjection(db, reader, declared("tidepool"), "deckhand").entries.map((e) => e.id).sort((a, b) => a - b)).toEqual(seen);
  }
  changeMemorySettings(db, { injection_token_cap: 1 }, "webui", at);
  expect(buildMemoryInjection(db, examinee!, declared("tidepool"), "deckhand")).toMatchObject({ entries: [], omitted: 1 });
});

it("Interview の root の書き込みへの異議で root の下に立った memory_repair が置き換えた Knowledge は、その書き込みへの再異議の memory_repair が置き換えたものも、出所が commit でも受験者の注入・search・read に出ず、root の read には印つきで出る(ADR 0272 帰結 / ADR 0264 決定3・6)", () => {
  const probe = { title: "add a parser", purpose: "write a parser", completion_criteria: "the parser works" };
  const { db, task } = board(probe);
  const examinee = interviewExaminee(db, at);
  const root = getTask(db, examineeRootId(db, examinee.id))!;
  const author = { activity: "worker_verb" as const, name: "suzumedai" };
  markPickedUp(db, root.id, at, author.name);
  const rootNote = recordKnowledge(db, fixtureMemoryWrites(declared), { scope: "tidepool", path: "parser", title: "parser probe note", text: "the parser", source: { commit: "0a46a46" }, author }, "worker", at, root.id);
  /** `objectedId` の書き込み `written` に異議を打って commit し、束ねが立てた memory_repair でそのエントリを置き換える。 */
  const repairedBy = (objectedId: string, written: { entry_id: number; event_id: number }, title: string) => {
    raiseObjection(db, written.event_id, "rewrite the note", at);
    commitTriage(db, at);
    const repair = listChildren(db, objectedId).find((child) => child.type === "memory_repair")!;
    markPickedUp(db, repair.id, at, author.name);
    return { repair, ...repairReplace(db, fixtureMemoryWrites(declared), { taskId: repair.id, agent: "suzumedai" }, { entry_id: written.entry_id, title, text: "the parser", source: { commit: "1b57b57" } }, at) };
  };
  const reader = (taskId: string) => ({ taskId, scope: "tidepool", agent: "deckhand" });
  const first = repairedBy(root.id, rootNote, "parser repaired note");
  // 修理子の後継は candidate で、修理子の親(異議された task)の部分木にだけ届く(ADR 0449 決定7)—— root には印つきで
  expect(readMemory(db, declared, reader(root.id), { ids: [first.entry_id] }, at).entries).toEqual([expect.objectContaining({ id: first.entry_id, not_shown_to_examinees: true })]);
  const again = repairedBy(first.repair.id, first, "parser repaired again").entry_id;

  for (const repaired of [first.entry_id, again]) {
    expect(buildMemoryInjection(db, examinee, declared("tidepool"), "deckhand").entries.map((e) => e.id)).not.toContain(repaired);
    expect(searchMemory(db, declared, reader(examinee.id), { query: "parser" }, at).results.map((r) => r.id)).not.toContain(repaired);
    expect(readMemory(db, declared, reader(examinee.id), { ids: [repaired] }, at)).toMatchObject({ entries: [], dropped: [] });
  }
  expect(readMemory(db, declared, reader(first.repair.id), { ids: [again] }, at).entries).toEqual([expect.objectContaining({ id: again })]);
  expect(buildMemoryInjection(db, task, declared("tidepool"), "deckhand").entries.map((e) => e.id)).not.toContain(again);
});

it("読み手が Interview の root のとき、受験者の視界に無いエントリ(root の書き込み・Interview の木を出所にするもの)の INDEX の行と関連 leaf の行に `not shown to examinees` の印が付き、本番の worker と pin の子の注入には印が出ない(ADR 0264 決定6)", () => {
  const probe = { title: "add a parser", purpose: "write a parser", completion_criteria: "the parser works" };
  const { db, task } = board(probe);
  const examinee = interviewExaminee(db, at);
  const root = getTask(db, examineeRootId(db, examinee.id))!;
  const posed = listEvents(db, root.id).find((e) => e.kind === "decision_logged")!.id;
  const author = { activity: "worker_verb" as const, name: "deckhand" };
  const commit = { commit: "0a46a46" };
  const define = (writer: { id: string }, path: string, text: string) => defineMemoryBranch(db, declared, { scope: "tidepool", path, text, author }, "worker", at, writer.id);
  const write = (writer: { id: string }, path: string, title: string, source: { commit: string } | { event_id: number }) =>
    recordKnowledge(db, fixtureMemoryWrites(declared), { scope: "tidepool", path, title, text: "the parser", source, author }, "worker", at, writer.id).entry_id;
  defineMemoryBranch(db, declared, { scope: "tidepool", path: "lexer", text: "Lexer notes.", author: HUMAN_AUTHOR }, "webui", at);
  define(root, "probes", "How probes are set.");
  // root に届くのは人間の approved と root 自身の candidate(ADR 0449 決定1)
  const production = recordKnowledge(db, fixtureMemoryWrites(declared), { scope: "tidepool", path: "lexer", title: "parser production", text: "the parser", author: HUMAN_AUTHOR }, "webui", at).entry_id;
  const cited = write(root, "parser", "parser cited", { event_id: posed });
  const rootNote = write(root, "probes", "parser probe note", commit);
  const MARK = " — not shown to examinees";
  const UNAPPROVED = ` — unapproved, written by task ${root.id}`;

  const injection = buildMemoryInjection(db, { ...probe, id: root.id }, declared("tidepool"), "deckhand");

  expect(injection.section).toContain(`### Index\n\n- lexer/ — Lexer notes.\n- parser/ — (undefined)\n- probes/ — How probes are set.${MARK}${UNAPPROVED}\n\n`);
  expect(injection.section).toContain(`- #${production} parser production (path: lexer, source: human)\n`);
  expect(injection.section).toContain(`- #${cited} parser cited (path: parser, source: inference)${MARK}${UNAPPROVED}`);
  expect(injection.section).toContain(`- #${rootNote} parser probe note (path: probes, source: record)${MARK}${UNAPPROVED}`);
  for (const reader of [task, examinee]) expect(buildMemoryInjection(db, reader, declared("tidepool"), "deckhand").section).not.toContain("not shown to examinees");
});

it("injectsMemoryIndex(search_memory の説明が Memory 節を指すかの読み口)は spawn の注入が Memory 節を組む読み手でだけ真 —— 視界に記憶の無い worker・meta-review・行の主題を持つ修理子は偽(#2512 / ADR 0438 決定1)", () => {
  const { db, task, record } = board();
  const workspace = declared("tidepool");
  const metaReview = registerTask(db, { type: "review", title: "m", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  const subjectRepair = registerTask(db, { type: "memory_repair", title: "repair", purpose: "p", completion_criteria: "c", parent_id: metaReview.id }, at, ...HUMAN_WEBUI);
  const section = (reader: Task) => buildMemoryInjection(db, reader, workspace, "deckhand").section ?? "";

  expect(injectsMemoryIndex(db, task, workspace, "deckhand")).toBe(false);
  expect(section(task)).toBe("");
  record({ title: "Chart source" });
  expect(injectsMemoryIndex(db, task, workspace, "deckhand")).toBe(true);
  expect(section(task)).toMatch(/^## Memory\n/);
  for (const reader of [metaReview, subjectRepair]) {
    expect(injectsMemoryIndex(db, reader, workspace, "deckhand"), reader.title).toBe(false);
    expect(section(reader), reader.title).not.toMatch(/^## Memory\n/);
  }
});
