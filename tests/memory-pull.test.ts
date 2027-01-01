import { expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { appendEvent, getEvent, listEvents, type TaskScopedPayload } from "../src/events.js";
import {
  approvedMemoryEntries,
  approveMemoryProposal,
  browseMemory,
  createBehaviorCandidate,
  defineMemoryBranch,
  ensureMemoryIndex,
  foldMemory,
  HUMAN_AUTHOR,
  humanEntryInput,
  invalidateMemoryEntry,
  moveMemory,
  moveMemoryBranch,
  previewCase,
  readMemory,
  recordBehavior,
  recordExemplar,
  recordKnowledge,
  restoreMemoryEntry,
  searchMemory,
} from "../src/memory.js";
import { projectAndPersist } from "../src/precedent.js";
import { attributeObjections, refireRetrospectiveCalls } from "../src/retrospective.js";
import { getTask, logDecision, registerTask } from "../src/tasks.js";
import { commitTriage, raiseObjection, startTriage } from "../src/triage.js";
import { stampTaskRecord } from "../src/workspace.js";
import { declared, FIXTURE_COMMIT_OID, fixtureMemoryWrites } from "./declared.js";
import { FakeAttributionClient, FakeBehaviorDraftClient, noRetrospectiveCalls } from "./fakes.js";
import { approveCandidateForTest, examineeRootId, FIXTURE_SPAWNED_EVENT_ID, FIXTURE_TASK, HUMAN_WEBUI, POSED_HEAD, poseAccepted, QUIET_EXIT, seedFixtureBoard, WORKER_SPAWNED, writeFixtureTranscript } from "./harness.js";
import { tempDir } from "./temp-dir.js";

const at = new Date("2026-09-14T00:00:00.000Z");
const approve = (db: ReturnType<typeof openDb>, candidate_id: number) =>
  approveMemoryProposal(db, declared, { kind: "memory", op: "approve", candidate_id, replaces: [] }, "question-1", "webui", at);

function board() {
  const db = openDb(":memory:");
  const task = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  const reader = { taskId: task.id, scope: "tidepool", agent: "deckhand" };
  const record = (over: { path?: string; title?: string; text?: string; scope?: string | null }) =>
    recordKnowledge(
      db,
      fixtureMemoryWrites(declared),
      {
        scope: "tidepool",
        path: "notes",
        title: "t",
        text: "x",
        // 読み口の機構のテストは approved を読む —— 人間の書き込み(AI の Knowledge は candidate で始まる、ADR 0449 決定1)
        author: HUMAN_AUTHOR,
        ...over,
      },
      "webui",
      at,
    ).entry_id;
  const define = (path: string, text: string, scope: string | null = "tidepool") =>
    defineMemoryBranch(db, declared, { scope, path, text, author: HUMAN_AUTHOR }, "webui", at).entry_id;
  return { db, task, reader, record, define };
}

it.each([
  ["派生", "derived"],
  ["索引 記録", "derived"],
  ["src/tasks.ts", "tasks"],
  ["tasks.ts", "tasks"],
  ["merge-back", "landing"],
  ["ADR 0109", "landing"],
])("#357 の実測表の query %s は、CJK bigram + unicode61 の索引で当たる", (query, title) => {
  const { db, reader, record } = board();
  record({ title: "derived", text: "盤面の記録から派生した索引である" });
  record({ title: "tasks", text: "tasks テーブルへの直接 SQL は src/tasks.ts に残す" });
  record({ title: "landing", text: "The landing runs after merge-back (ADR 0109)" });
  expect(searchMemory(db, declared, reader, { query }, at).results.map((r) => r.title)).toEqual([title]);
});

it("長音符 ー を含むカタカナ語も、それ単独の query で当たる", () => {
  const { db, reader, record } = board();
  record({ title: "boundary", text: "サーバ境界で応答形を言う" });
  expect(searchMemory(db, declared, reader, { query: "サーバ" }, at).results.map((r) => r.title)).toEqual(["boundary"]);
});

const toolchain = { workspace: "tidepool", path: "notes", title: "Toolchain", text: "Use Node 22.", original_title: "道具立て", original_text: "Node 22 を使う" };

it("人間が書いた原文にだけある語では当たらない —— 索引は英語の text / title / path だけ(#1052)", () => {
  const { db, reader } = board();
  recordKnowledge(db, fixtureMemoryWrites(declared), humanEntryInput(db, toolchain), "webui", at);
  expect(searchMemory(db, declared, reader, { query: "道具" }, at).results).toEqual([]);
});

it.each(["Toolchain", "Use Node"])("人間が書いたエントリも英語の title / text の語 %j では当たる", (query) => {
  const { db, reader } = board();
  recordKnowledge(db, fixtureMemoryWrites(declared), humanEntryInput(db, toolchain), "webui", at);
  expect(searchMemory(db, declared, reader, { query }, at).results.map((r) => r.title)).toEqual(["Toolchain"]);
});

it.each([
  ["The settings tab is narrow.", "narrow"],
  ["The settings tab is narrow.", "narrow."],
  ["The settings tab is narrow.)", "narrow"],
  ['The tab was called "narrow." by the user', "narrow"],
  ["The settings tab is narrow.", "narrow.)"],
  ["The chart reads tides.csv.", "tides.csv"],
  ["The chart reads data (see tides.csv.)", "tides.csv"],
  ["東京.csv を読む", "csv"],
  ["データ-v2", "v2"],
  ["src/設定.ts", "ts"],
  ["src/設定.ts", "src/設定.ts"],
  ["src/設定.ts", "設定.ts"],
  ["設定 画面", "設定_画面"],
])("語の先頭・末尾の . - _ は隣が空白・文字列の端・括弧や引用符・CJK でも索引と query の両方で落とすので、text %j の leaf は query %j で当たる", (text, query) => {
  const { db, reader, record } = board();
  record({ title: "hit", text });
  record({ title: "other", text: "Unrelated note." });
  expect(searchMemory(db, declared, reader, { query }, at).results.map((r) => r.title)).toEqual(["hit"]);
});

it("CJK に空白なしで接した識別子は独立の語として AND で当たるので、識別子と CJK の連なりの両方を含む leaf にだけ当たる(#1178)", () => {
  const { db, reader, record } = board();
  record({ title: "both", text: "設定の注入は memory.ts で組む" });
  record({ title: "identifier only", text: "memory.ts を読む" });
  expect(searchMemory(db, declared, reader, { query: "memory.tsの注入" }, at).results.map((r) => r.title)).toEqual(["both"]);
});

it("CJK の連なりの内側は bigram の隣接を保つので、query 東京都 は text「京都と東京」の leaf に当たらない(#1178)", () => {
  const { db, reader, record } = board();
  record({ title: "leaf", text: "京都と東京" });
  expect(searchMemory(db, declared, reader, { query: "東京都" }, at).results).toEqual([]);
});

it.each([
  ["設定を直す", "設定を直す。"],
  ["設定を直す", "「設定を直す」"],
  ["設定を直す", "設定を直す〜"],
  ["設定を直すとき", "設定を直す。"],
  ["サーバー", "サーバー。"],
  ["時々の人々", "人々"],
])("CJK の連なりは文字・数字だけで作り、句読点・記号は連なりを切って bigram に入らないので、text %j の leaf は query %j で当たる(#1180)", (text, query) => {
  const { db, reader, record } = board();
  record({ title: "leaf", text });
  expect(searchMemory(db, declared, reader, { query }, at).results.map((r) => r.title)).toEqual(["leaf"]);
});

it("読点で切れた query は切れ目ごとの phrase の AND なので、両方の句を含む leaf にだけ当たる(#1180)", () => {
  const { db, reader, record } = board();
  record({ title: "both", text: "テストを通すために設定を直す" });
  record({ title: "one phrase only", text: "設定を直す" });
  expect(searchMemory(db, declared, reader, { query: "設定を直す、テストを通す" }, at).results.map((r) => r.title)).toEqual(["both"]);
});

it.each([
  ["設定を直す。", "す"],
  ["「設定を直す」と言う", "設"],
])("句読点に接した字は1文字語として索引に入らないので、text %j の leaf は query %j で当たらない(#1180)", (text, query) => {
  const { db, reader, record } = board();
  record({ title: "leaf", text });
  expect(searchMemory(db, declared, reader, { query }, at).results).toEqual([]);
});

it.each([
  ["The chart reads tides.csv.", "csv"],
  ["Use foo__bar here", "foobar"],
  ["Pin v1..2 now", "v12"],
  ["Visit the x\u0301.y page", "x\u0301y"],
])("語中の . - _ は連なりでも結合文字の隣でも残るので、text %j の leaf は query %j では当たらない", (text, query) => {
  const { db, reader, record } = board();
  record({ title: "leaf", text });
  expect(searchMemory(db, declared, reader, { query }, at).results).toEqual([]);
});

it.each(["a\u030Db", "a-b", "a\u030D-b"])("結合文字 Mn も語中の - も語に入って1語になるので、text %j の leaf は同じ query で当たり、query b では当たらない(#1200)", (text) => {
  const { db, reader, record } = board();
  record({ title: "leaf", text });
  expect(searchMemory(db, declared, reader, { query: text }, at).results.map((r) => r.title)).toEqual(["leaf"]);
  expect(searchMemory(db, declared, reader, { query: "b" }, at).results).toEqual([]);
});

it.each([
  ["हिन्दी note", "हिन्दी", ["ह", "न्द"]],
  ["தமிழ் note", "தமிழ்", ["தம"]],
  ["कि.foo note", "कि.foo", ["foo", "किfoo"]],
  ["ᦰx note", "ᦰx", ["x"]],
])("結合文字 M は Mc も直前の字と同じ語に入るので、text %j の leaf は query %j で当たり、断片や . を落とした query %j では当たらない(#1205)", (text, whole, fragments) => {
  const { db, reader, record } = board();
  record({ title: "leaf", text });
  expect(searchMemory(db, declared, reader, { query: whole }, at).results.map((r) => r.title)).toEqual(["leaf"]);
  for (const query of fragments) expect(searchMemory(db, declared, reader, { query }, at).results).toEqual([]);
});

it.each(["한〮abc note", "一\u{16FF0}abc note"])("CJK の連なりに続く Mc も索引と query で同じ語に入るので、text %j の leaf は自身の text で当たる(#1205)", (text) => {
  const { db, reader, record } = board();
  record({ title: "leaf", text });
  expect(searchMemory(db, declared, reader, { query: text }, at).results.map((r) => r.title)).toEqual(["leaf"]);
});

it.each(["\u{E000}", "\u0301"])("私用領域 Co だけ・結合文字 M だけの語も索引では1語の token なので query から消えず、text に %j を含む leaf はその語だけの query で当たる(#1723)", (word) => {
  const { db, reader, record } = board();
  record({ title: "leaf", text: `see ${word} here` });
  expect(searchMemory(db, declared, reader, { query: word }, at).results.map((r) => r.title)).toEqual(["leaf"]);
});

it("NFC で合成されない結合文字 M が付いた stopword も stopword として落ちる —— remove_diacritics で索引では stopword と同じ語に当たる(#1723)", () => {
  const { db, reader, record } = board();
  record({ title: "Settings tab is the admin surface", text: "Admin settings live in one tab." });
  expect(searchMemory(db, declared, reader, { query: "it\u0301 settings" }, at).results.map((r) => r.title)).toEqual([
    "Settings tab is the admin surface",
  ]);
});

it.each([
  ["NFC", "NFC"],
  ["NFC", "NFD"],
  ["NFD", "NFC"],
  ["NFD", "NFD"],
] as const)("索引と query は NFC に揃えてから語に割るので、text「ガイドを読む」(%s)の leaf は query ガイド(%s)で当たる(#1189)", (textForm, queryForm) => {
  const { db, reader, record } = board();
  record({ title: "leaf", text: "ガイドを読む".normalize(textForm) });
  expect(searchMemory(db, declared, reader, { query: "ガイド".normalize(queryForm) }, at).results.map((r) => r.title)).toEqual(["leaf"]);
});

it.each([
  ["パイプを繋ぐ".normalize("NFC"), "パイプ".normalize("NFD")],
  ["Việt Nam note".normalize("NFC"), "Việt".normalize("NFD")],
  ["Việt Nam note".normalize("NFD"), "Việt".normalize("NFC")],
  ["한국어 메모".normalize("NFC"), "한국어".normalize("NFD")],
  ["한국어 메모".normalize("NFD"), "한국어".normalize("NFC")],
  ["\uFA19社の記録", "\u795E社"],
])("半濁点・重なる付加記号・ハングル・互換漢字も NFC に揃うので、text %j の leaf は query %j で当たる(#1189)", (text, query) => {
  const { db, reader, record } = board();
  record({ title: "leaf", text });
  expect(searchMemory(db, declared, reader, { query }, at).results.map((r) => r.title)).toEqual(["leaf"]);
});

it("NFD のラテン文字も NFC に揃えてから割るので、語の途中で割れず、text「Việt Nam note」(NFD)の leaf は query Vie で当たらない(#1189)", () => {
  const { db, reader, record } = board();
  record({ title: "leaf", text: "Việt Nam note".normalize("NFD") });
  expect(searchMemory(db, declared, reader, { query: "Vie" }, at).results).toEqual([]);
});

it.each([
  ["Việt Nam note", "Viet"],
  ["Đà Nẵng note", "Nang"],
  ["café menu", "cafe"],
])("tokenizer は remove_diacritics 2 で重なる付加記号も畳むので、text「%s」の leaf は query %s で当たる(#1193)", (text, query) => {
  const { db, reader, record } = board();
  record({ title: "leaf", text });
  expect(searchMemory(db, declared, reader, { query }, at).results.map((r) => r.title)).toEqual(["leaf"]);
});

it("NFC で合成形の無い並びは索引と query で同じに割れるので、text あ + U+3099 + いう の leaf は query あ + U+3099 + い で当たる(#1189)", () => {
  const { db, reader, record } = board();
  record({ title: "leaf", text: "\u3042\u3099\u3044\u3046" });
  expect(searchMemory(db, declared, reader, { query: "\u3042\u3099\u3044" }, at).results.map((r) => r.title)).toEqual(["leaf"]);
});

it("NFD の title / path を持つ leaf は NFC の query で当たり、title / text と memory_pulled の query は入力の形のまま、path は NFC で返る(#1189 / #1191)", () => {
  const { db, reader, record } = board();
  const title = "ガイドを読む".normalize("NFD");
  const path = "ガイド".normalize("NFD");
  const text = "ガイドの本文".normalize("NFD");
  const byTitle = record({ title, text: "x" });
  const byPath = record({ path, title: "t", text: "y" });
  const both = record({ path, title, text });
  const query = "ガイド".normalize("NFD");

  const search = searchMemory(db, declared, reader, { query: "ガイド".normalize("NFC") }, at);
  expect(search.results.map((r) => r.id).sort()).toEqual([byTitle, byPath, both].sort());
  expect(search.results.find((r) => r.id === both)).toMatchObject({ title, path: path.normalize("NFC") });
  expect(readMemory(db, declared, reader, { ids: [both] }, at).entries[0]).toMatchObject({ title, path: path.normalize("NFC"), text });
  const pulled = searchMemory(db, declared, reader, { query }, at);
  expect(getEvent(db, pulled.event_id)?.payload).toMatchObject({ kind: "memory_pulled", input: { query } });
});

it.each(["NFC", "NFD"])("NFC で記録した ガイド/読み方 は、%s の prefix ガイド の browse でも同じ子として返る(#1191)", (form) => {
  const { db, reader, record } = board();
  record({ path: "ガイド/読み方".normalize("NFC"), title: "t" });

  expect(browseMemory(db, declared, reader, { prefix: "ガイド".normalize(form) }, at).children).toEqual([{ name: "ガイド/読み方".normalize("NFC"), definition: null }]);
  expect(browseMemory(db, declared, reader, { prefix: ` ${"ガイド".normalize(form)} ` }, at).children).toEqual([{ name: "ガイド/読み方".normalize("NFC"), definition: null }]);
});

it.each(["ガイド/", "ガイド/ 読み方"])("browse の prefix も path と同じ検査を通るので、形の崩れた prefix %j は空の子でなく拒否になる(#1191)", (prefix) => {
  const { db, reader } = board();

  expect(() => browseMemory(db, declared, reader, { prefix }, at)).toThrow(/path must be/);
});

it("NFC と NFD の ガイド/読み方 を1件ずつ記録すると、最上位の browse が返す ガイド の枝は NFC の1つ(#1191)", () => {
  const { db, reader, record } = board();
  record({ path: "ガイド/読み方".normalize("NFC"), title: "t" });
  record({ path: "ガイド/読み方".normalize("NFD"), title: "t" });

  expect(browseMemory(db, declared, reader, {}, at).children).toEqual([{ name: "ガイド".normalize("NFC"), definition: null }]);
});

it("path は NFC にだけ揃え全角・半角は畳まないので、ｶﾞｲﾄﾞ と ガイド は別の枝のまま(#1191)", () => {
  const { db, reader, record } = board();
  record({ path: "ｶﾞｲﾄﾞ/読み方", title: "t" });
  record({ path: "ガイド/読み方".normalize("NFC"), title: "t" });

  expect(browseMemory(db, declared, reader, {}, at).children.map((c) => c.name)).toEqual(["ガイド".normalize("NFC"), "ｶﾞｲﾄﾞ"]);
});

it("NFC の ガイド に生きた定義があるとき、NFD の ガイド への定義は supersedes なしでは既に定義があるとして断られる(#1191)", () => {
  const { define } = board();
  const defined = define("ガイド".normalize("NFC"), "How to read the guide.");

  expect(() => define("ガイド".normalize("NFD"), "Another line.")).toThrow(new DomainError(`branch ${"ガイド".normalize("NFC")} is already defined in this scope by entry ${defined}; revise it with supersedes`));
});

it("NFD の path で枝ごと移すと NFC で記録した配下も含めて枝全体が動き、NFD の to_path は NFC で保存される(#1191)", () => {
  const { db, reader, record, define } = board();
  const definition = define("ガイド".normalize("NFC"), "How to read the guide.");
  const leaf = record({ path: "ガイド/読み方".normalize("NFC"), title: "t" });

  const { moved } = moveMemoryBranch(
    db,
    declared,
    { scope: "tidepool", path: "ガイド".normalize("NFD"), to_scope: "tidepool", to_path: "資料/ガイド".normalize("NFD"), mover: human },
    "webui",
    at,
  );

  expect(moved.map(({ entry_id }) => entry_id)).toEqual([definition, leaf]);
  expect(readMemory(db, declared, reader, { ids: moved.map(({ successor_id }) => successor_id) }, at).entries.map((e) => e.path)).toEqual([
    "資料/ガイド".normalize("NFC"),
    "資料/ガイド/読み方".normalize("NFC"),
  ]);
});

it("エントリ1件の移動に NFD の path を渡すと NFC で保存され、NFC の定義に同じ path の NFD を渡しても path を変えるとは扱わず scope だけを移す(#1191)", () => {
  const { db, reader, record, define } = board();
  const leaf = record({ path: "notes", title: "t" });
  const definition = define("ガイド".normalize("NFC"), "How to read the guide.");

  const movedLeaf = moveMemory(db, declared, { entry_id: leaf, scope: "tidepool", path: "ガイド/読み方".normalize("NFD"), mover: human }, "webui", at).entry_id;
  const movedDefinition = moveMemory(db, declared, { entry_id: definition, scope: null, path: "ガイド".normalize("NFD"), mover: human }, "webui", at).entry_id;

  expect(readMemory(db, declared, reader, { ids: [movedLeaf, movedDefinition] }, at).entries.map((e) => e.path)).toEqual(["ガイド/読み方".normalize("NFC"), "ガイド".normalize("NFC")]);
});

it.each([
  ["ｶﾞｲﾄﾞを読む", "ガイド"],
  ["ガイドを読む", "ｶﾞｲﾄﾞ"],
  ["ｔｉｄｅｐｏｏｌ の設定", "tidepool"],
  ["tidepool の設定", "ｔｉｄｅｐｏｏｌ"],
  ["ADR ０１２０ を読む", "0120"],
  ["ADR 0120 を読む", "０１２０"],
  ["wait.done", "ｗａｉｔ．ｄｏｎｅ"],
])("索引と query は全角・半角形の字を NFKC で畳んでから語に割るので、text %j の leaf は query %j で当たる(#1192)", (text, query) => {
  const { db, reader, record } = board();
  record({ title: "leaf", text });
  expect(searchMemory(db, declared, reader, { query }, at).results.map((r) => r.title)).toEqual(["leaf"]);
});

it.each(["かﾞいど", "がいど"])("孤立した ﾞ が畳みで開く結合文字は、畳みの後の NFC で前の字と合成されるので、text「かﾞいどを読む」の leaf は query %j で当たる(#1192)", (query) => {
  const { db, reader, record } = board();
  record({ title: "leaf", text: "かﾞいどを読む" });
  expect(searchMemory(db, declared, reader, { query }, at).results.map((r) => r.title)).toEqual(["leaf"]);
});

it.each(["done", "wait"])("畳むのは全角・半角形の字だけで … は開かないので、text「wait…done here」の leaf は query %j で当たる(#1192)", (query) => {
  const { db, reader, record } = board();
  record({ title: "leaf", text: "wait…done here" });
  expect(searchMemory(db, declared, reader, { query }, at).results.map((r) => r.title)).toEqual(["leaf"]);
});

it("全角・半角形を畳むのは FTS の中だけなので、leaf の text は書いた形のまま返る(#1192)", () => {
  const { db, reader, record } = board();
  const text = "ｶﾞｲﾄﾞと ｔｉｄｅｐｏｏｌ ０１２０";
  const id = record({ title: "leaf", text });

  expect(searchMemory(db, declared, reader, { query: "ガイド tidepool 0120" }, at).results.map((r) => r.id)).toEqual([id]);
  expect(readMemory(db, declared, reader, { ids: [id] }, at).entries[0]).toMatchObject({ text });
});

it("search は英語の stopword を query から落として AND で当て、stopword と記号だけの query は memory_pulled を残さず DomainError になる", () => {
  const { db, reader, record } = board();
  record({ title: "Settings tab is the admin surface", text: "Admin settings live in one tab." });
  record({ title: "Deploy to the Pi", text: "Run deploy-pi on the Pi." });
  const before = searchMemory(db, declared, reader, { query: "settings" }, at).event_id;

  expect(() => searchMemory(db, declared, reader, { query: "The, —" }, at)).toThrow(DomainError);
  const hit = searchMemory(db, declared, reader, { query: "the settings tab" }, at);
  expect(hit.results.map((r) => r.title)).toEqual(["Settings tab is the admin surface"]);
  expect(hit.event_id).toBe(before + 1);
});

it("INDEX は prefix 直下の子だけ —— sub-prefix の名前と定義(未定義は null)、その path に置かれた leaf の id + title", () => {
  const { db, reader, record, define } = board();
  define("build/tests", "How the test suite runs.");
  const node = record({ path: "build", title: "Build uses tsc" });
  record({ path: "build/tests", title: "Tests need Node 22" });
  record({ path: "build/tests/e2e", title: "E2E uses Playwright" });
  record({ path: "build/lint", title: "Lint is biome" });
  record({ path: "deploy", title: "Deploy to the Pi" });

  expect(browseMemory(db, declared, reader, {}, at)).toEqual({
    children: [
      { name: "build", definition: null },
      { name: "deploy", definition: null },
    ],
    entries: [],
    event_id: expect.any(Number),
  });
  expect(browseMemory(db, declared, reader, { prefix: "build" }, at)).toEqual({
    children: [
      { name: "build/lint", definition: null },
      { name: "build/tests", definition: "How the test suite runs." },
    ],
    entries: [{ id: node, title: "Build uses tsc" }],
    event_id: expect.any(Number),
  });
});

it("定義だけの枝も子として出て、定義は親の子一覧でもその枝自身でも leaf に数えられない", () => {
  const { db, reader, define } = board();
  define("runbooks", "Step-by-step procedures for operating the board.");
  define("runbooks/deploy", "How a release reaches the Pi.");

  expect(browseMemory(db, declared, reader, {}, at)).toMatchObject({
    children: [{ name: "runbooks", definition: "Step-by-step procedures for operating the board." }],
    entries: [],
  });
  expect(browseMemory(db, declared, reader, { prefix: "runbooks" }, at)).toMatchObject({
    children: [{ name: "runbooks/deploy", definition: "How a release reaches the Pi." }],
    entries: [],
  });
  expect(browseMemory(db, declared, reader, { prefix: "runbooks/deploy" }, at)).toMatchObject({ children: [], entries: [] });
});

it("INDEX は盤面全体と workspace を重ねた1本の木 —— 盤面全体の定義は定義を持たない workspace の枝も定義し、どの scope にも定義の無い path の盤面全体の leaf の枝はどの workspace でも未定義と出る(ADR 0178 決定1・4)", () => {
  const { db, reader, record, define } = board();
  define("deploy", "Board-wide deploy conventions.", null);
  record({ scope: null, path: "build", title: "Build uses tsc" });

  for (const scope of ["tidepool", "charts"]) {
    expect(browseMemory(db, declared, { ...reader, scope }, {}, at)).toMatchObject({
      children: [
        { name: "build", definition: null },
        { name: "deploy", definition: "Board-wide deploy conventions." },
      ],
    });
  }
});

it("search は Definition を workspace・盤面全体のどちらも当てず、memory_pulled の候補にも載せない", () => {
  const { db, reader, record, define } = board();
  define("build", "How this workspace builds tides.");
  define("deploy", "Board-wide deploy of tides.", null);
  const leaf = record({ path: "build", title: "tides leaf", text: "tides" });

  const search = searchMemory(db, declared, reader, { query: "tides" }, at);

  expect(search.results.map((r) => r.id)).toEqual([leaf]);
  expect(getEvent(db, search.event_id)?.payload).toMatchObject({ hits: [{ id: leaf, dropped: null }] });
});

it("read は見える Definition の本文を workspace・盤面全体のどちらも返す(ADR 0178 決定6)", () => {
  const { db, reader, define } = board();
  const own = define("build", "How this workspace is built.");
  const boardWide = define("deploy", "Board-wide deploy conventions.", null);

  expect(readMemory(db, declared, reader, { ids: [own, boardWide] }, at).entries.map((e) => e.text)).toEqual(["How this workspace is built.", "Board-wide deploy conventions."]);
});

it("scope null の読み手も盤面全体の Definition の read は本文を返す", () => {
  const { db, reader, define } = board();
  const boardWide = define("deploy", "Board-wide deploy conventions.", null);

  expect(readMemory(db, declared, { ...reader, scope: null }, { ids: [boardWide] }, at).entries.map((e) => e.text)).toEqual(["Board-wide deploy conventions."]);
});

it("read は本文・path・出所の参照と、書いた時点で決めた出所の種別(ADR 0449 決定2 —— 系譜の外の commit は record、自身の decision は inference)を返す", () => {
  const { db, task, reader } = board();
  // 出所を持つのは AI の書き込みだけ —— 読み手自身が書いた candidate は読み手に届く(ADR 0449 決定1)
  const written = (fields: { scope: string | null; title: string; text: string; source: { commit: string } | { event_id: number } }) =>
    recordKnowledge(db, fixtureMemoryWrites(declared), { ...fields, path: "build", author: { activity: "worker_verb", name: "deckhand" } }, "worker", at, task.id).entry_id;
  const record = written({ scope: "tidepool", title: "Build uses tsc", text: "The build runs tsc.", source: { commit: "0a46a46" } });
  const decision = logDecision(db, task, "chose tsc over esbuild", "deckhand", at, "worker");
  const inference = written({ scope: null, title: "esbuild was slower", text: "esbuild was judged slower here.", source: { event_id: decision } });

  expect(readMemory(db, declared, reader, { ids: [inference, record] }, at)).toMatchObject({
    entries: [
      { id: record, title: "Build uses tsc", path: "build", text: "The build runs tsc.", source_kind: "record", source: { kind: "commit", ref: FIXTURE_COMMIT_OID } },
      { id: inference, title: "esbuild was slower", path: "build", text: "esbuild was judged slower here.", source_kind: "inference", source: { kind: "decision", ref: decision } },
    ],
  });
});

it("無効化済み・candidate・宛先外・他 workspace のエントリは INDEX / search / read のどれにも本文が出ない", () => {
  const { db, reader, record } = board();
  const shown = record({ path: "tide", title: "tide shown", text: "tide chart" });
  const boardWide = record({ path: "tide", title: "tide board-wide", text: "tide chart", scope: null });
  const other = record({ path: "tide", title: "tide other workspace", text: "tide chart", scope: "sandbox" });
  const invalidated = record({ path: "tide", title: "tide invalidated", text: "tide chart" });
  invalidateMemoryEntry(db, { entry_id: invalidated, reason: "environment" }, "human", "webui", at);
  const behavior = (addressee: string) =>
    createBehaviorCandidate(
      db,
      fixtureMemoryWrites(declared),
      { scope: "tidepool", path: "tide", title: `tide for ${addressee}`, text: "tide chart", addressee, source: { commit: "0a46a46" }, author: { activity: "rca", name: "auditor" } },
      "board",
      at,
    ).entry_id;
  const candidate = behavior("deckhand");
  const elsewhere = behavior("someone-else");
  const addressed = behavior("deckhand");
  approve(db, elsewhere);
  approve(db, addressed);
  const all = [shown, boardWide, other, invalidated, candidate, elsewhere, addressed];
  const expected = [shown, boardWide, addressed];

  expect(browseMemory(db, declared, reader, { prefix: "tide" }, at).entries.map((e) => e.id)).toEqual(expected);
  expect(searchMemory(db, declared, reader, { query: "tide" }, at).results.map((e) => e.id).sort()).toEqual(expected);
  expect(readMemory(db, declared, reader, { ids: all }, at).entries.map((e) => e.id)).toEqual(expected);
});

const INTERVIEW = { type: "interview" as const, title: "interview", hypothesis: "the targets write the parser", tier: "standard" };
const POSE = { title: "add a parser", probe: "write a parser", completion_criteria: "the parser works", rubric: "tests pass" };
const opus = { provider: "anthropic", model: "claude-opus-5-5", effort: "high" };
const haiku = { provider: "anthropic", model: "claude-haiku-4-5", effort: null };

/** 受験者の盤面(ADR 0263 決定7): Interview A の pin の子2つ(読み手と兄弟)と、別の Interview B の pin の子。`write` は書き手の
 *  task の書き込みの記録つきで Knowledge を書く。読み手 `examinee` は A の1つ目、`reader` は本番の task。 */
function examineeBoard() {
  const { db, task, reader } = board();
  const interview = (targets: object[]) =>
    poseAccepted(db, registerTask(db, { ...INTERVIEW, interview_targets: targets as never }, at, ...HUMAN_WEBUI), POSE, "auditor", at, "worker", POSED_HEAD);
  const [examinee, sibling] = interview([opus, haiku]);
  const [otherPinChild] = interview([opus]);
  const write = (writer: { id: string }, title: string, path = "tide") =>
    recordKnowledge(
      db,
      fixtureMemoryWrites(declared),
      { scope: "tidepool", path, title, text: `tide ${title}`, source: { commit: "0a46a46" }, author: { activity: "worker_verb", name: "deckhand" } },
      "worker",
      at,
      writer.id,
    ).entry_id;
  /** 人間が書く approved(誰の視界にも入りうる)。AI の `write` は candidate で、書き手の親の部分木にだけ届く(ADR 0449 決定1)。 */
  const approved = (title: string, path = "tide") => recordKnowledge(db, fixtureMemoryWrites(declared), { scope: "tidepool", path, title, text: `tide ${title}`, author: human }, "webui", at).entry_id;
  return { db, task, reader, examinee: { ...reader, taskId: examinee!.id }, sibling: sibling!, otherPinChild: otherPinChild!, write, approved };
}

it("読み手が pin の子のとき、どの Interview の root が書いたエントリ(移された複製も)も search・browse・read に出ず、search の候補にも載らない —— root と本番の task には見える(ADR 0264 決定3)", () => {
  const { db, reader, examinee, otherPinChild, write, approved } = examineeBoard();
  const root = { id: examineeRootId(db, examinee.taskId) };
  const otherRoot = { id: examineeRootId(db, otherPinChild.id) };
  const production = approved("production");
  // root の書き込みは candidate で root の部分木にだけ届くので、受験者にはどちらにしても届かない(ADR 0449 決定1)
  const rootEntry = write(root, "root", "tide/probes");
  const moved = moveMemory(db, declared, { entry_id: write(otherRoot, "moved"), scope: "tidepool", path: "elsewhere", mover: human }, "webui", at).entry_id;
  const ids = [production, rootEntry, moved];

  const search = searchMemory(db, declared, examinee, { query: "tide" }, at);

  expect(search.results.map((r) => r.id)).toEqual([production]);
  expect((getEvent(db, search.event_id)!.payload as { hits: Array<{ id: number }> }).hits.map((c) => c.id)).toEqual([production]);
  expect(browseMemory(db, declared, examinee, { prefix: "tide" }, at)).toMatchObject({ children: [], entries: [{ id: production }] });
  expect(readMemory(db, declared, examinee, { ids }, at)).toMatchObject({ entries: [{ id: production }], dropped: [] });
  for (const [seer, seen] of [
    [reader, [production]],
    [{ ...reader, taskId: root.id }, [production, rootEntry]],
    [{ ...reader, taskId: otherRoot.id }, [production, moved]],
  ] as const) {
    expect(searchMemory(db, declared, seer, { query: "tide" }, at).results.map((r) => r.id).sort((a, b) => a - b)).toEqual(seen);
    expect(readMemory(db, declared, seer, { ids }, at).entries.map((e) => e.id)).toEqual(seen);
  }
});

it("読み手が pin の子のとき、自分の event を出所に他の書き手が書いたエントリは見えず、出所が commit のものは hash が木の event の id と同じ数字でも当たらない(ADR 0264 決定3)", () => {
  const { db, reader, examinee } = examineeBoard();
  const posed = listEvents(db, examineeRootId(db, examinee.taskId)).find((e) => e.kind === "decision_logged")!.id;
  const knowledge = (title: string, source: { event_id: number } | { commit: string }, writer: { id: string }) =>
    recordKnowledge(db, fixtureMemoryWrites(declared), { scope: "tidepool", path: "tide", title, text: `tide ${title}`, source, author: { activity: "worker_verb", name: "deckhand" } }, "worker", at, writer.id)
      .entry_id;
  const onOwnDecision = recordBehavior(
    db,
    declared,
    humanEntryInput(db, {
      workspace: "tidepool",
      path: "tide",
      title: "tide behavior",
      text: "tide behavior",
      addressee: null,
      source_event_id: logDecision(db, getTask(db, examinee.taskId)!, "chose the tide table", "deckhand", at, "worker"),
    }),
    "webui",
    at,
  ).entry_id;
  // AI の Knowledge は書き手の親の部分木にだけ届く(ADR 0449 決定1)—— 受験者の視界に入れるため受験者自身の書き込みとして組む
  // (受験者は記憶を書かない(ADR 0268 決定2)ので本番には無い形)
  const digitsCommit = knowledge("commit", { commit: String(posed).padStart(40, "0") }, { id: examinee.taskId });
  const ids = [onOwnDecision, digitsCommit];

  expect(readMemory(db, declared, examinee, { ids }, at)).toMatchObject({ entries: [{ id: digitsCommit }], dropped: [] });
  expect(readMemory(db, declared, reader, { ids }, at).entries.map((e) => e.id)).toEqual([onOwnDecision]);
});

/** 受験者の視界に入る本番の定義(人間の approved)と、Interview の root が書いてそれを置き換える定義(AI の candidate —— 置き換えは承認のとき、
 *  ADR 0449 決定7)。 */
function rootReplacing(db: Db, root: string) {
  const own = defineMemoryBranch(db, declared, { scope: "tidepool", path: "tide", text: "What the production work files.", author: HUMAN_AUTHOR }, "webui", at).entry_id;
  const author = { activity: "worker_verb" as const, name: "deckhand" };
  const replacing = defineMemoryBranch(db, declared, { scope: "tidepool", path: "tide", text: "What the root files.", author, supersedes: [own] }, "worker", at, root).entry_id;
  approveCandidateForTest(db, replacing, [own], at);
  return { own, replacing, author };
}

it("読み手の視界に無い後継による無効化はその読み手には起きていない —— 本番の task の定義と Knowledge を Interview の root が置き換えても、受験者には置き換えられた定義が INDEX に生きて出て、read は鎖をそこで止めて本文を返し、search は root の後継で置き換えられた Knowledge を落とさない(ADR 0264 決定4)", () => {
  const { db, examinee, approved } = examineeBoard();
  const root = examineeRootId(db, examinee.taskId);
  const { own, author } = rootReplacing(db, root);
  // 本番の Knowledge は受験者の視界に入る approved(人間の書き込み)。root の後継は candidate で、置き換えは承認まで root の部分木の中だけ(ADR 0449 決定7)
  const ownFact = approved("own");
  recordKnowledge(db, fixtureMemoryWrites(declared), { scope: "tidepool", path: "tide", title: "root", text: "tide root", source: { commit: "0a46a46" }, author, supersedes: [ownFact] }, "worker", at, root);

  expect(browseMemory(db, declared, examinee, {}, at).children).toEqual([{ name: "tide", definition: "What the production work files." }]);
  expect(readMemory(db, declared, examinee, { ids: [own, ownFact] }, at)).toMatchObject({ entries: [{ id: own, text: "What the production work files." }, { id: ownFact }], dropped: [] });
  const search = searchMemory(db, declared, examinee, { query: "tide" }, at);
  expect(search.results.map((r) => r.id)).toEqual([ownFact]);
  expect(getEvent(db, search.event_id)!.payload).toMatchObject({ hits: [{ id: ownFact, dropped: null }] });
});

it("読み手の視界に無い後継がその後に落とされても、その読み手には置き換えられた定義の無効化が起きていないまま —— 生きて INDEX に出て read が本文を返す(ADR 0264 決定4)", () => {
  const { db, examinee } = examineeBoard();
  const { own, replacing } = rootReplacing(db, examineeRootId(db, examinee.taskId));
  invalidateMemoryEntry(db, { entry_id: replacing, reason: "environment" }, "human", "webui", at);

  expect(browseMemory(db, declared, examinee, {}, at).children).toEqual([{ name: "tide", definition: "What the production work files." }]);
  expect(readMemory(db, declared, examinee, { ids: [own] }, at)).toMatchObject({ entries: [{ id: own }], dropped: [] });
});

it("読み手の視界に無い後継の先で視界にある後継に置き換えられた行は、read の dropped が視界に無い後継を飛ばして視界にある後継を指す(ADR 0264 決定4)", () => {
  const { db, examinee } = examineeBoard();
  const { own, replacing } = rootReplacing(db, examineeRootId(db, examinee.taskId));
  const production = defineMemoryBranch(db, declared, { scope: "tidepool", path: "tide", text: "What this workspace files.", author: HUMAN_AUTHOR, supersedes: [replacing] }, "webui", at).entry_id;

  expect(readMemory(db, declared, examinee, { ids: [own] }, at)).toMatchObject({ entries: [], dropped: [{ id: own, reason: "superseded", successor: production }] });
});

it("読み手が pin の子のとき、出所が帰責(objection_attributed)のエントリは帰責 event の task でなくその entry_id の判断ログの行の task で判定し、meta-review が畳んだ後継は追わない(ADR 0264 決定3)", () => {
  const { db, task, reader, examinee, sibling, write } = examineeBoard();
  const root = examineeRootId(db, examinee.taskId);
  const attributed = (entryTask: { id: string }, eventTask: { id: string }) => {
    const entry_id = logDecision(db, getTask(db, entryTask.id)!, "chose the tide table", "deckhand", at, "worker");
    const payload = { kind: "objection_attributed" as const, entry_id, objection_event_ids: [], cause: "capability" as const, evidence: "e", wrong_memory_entries: null, round: "initial" as const };
    const event_id = appendEvent(db, { taskId: eventTask.id, actorId: "board", origin: "board", payload, at });
    const candidate = createBehaviorCandidate(
      db,
      fixtureMemoryWrites(declared),
      { scope: "tidepool", path: "tide", title: "tide call", text: "tide call", addressee: null, source: { event_id }, author: { activity: "rca", name: "auditor" } },
      "board",
      at,
    ).entry_id;
    approve(db, candidate);
    return candidate;
  };
  const onRootDecision = attributed({ id: root }, task);
  const onProductionDecision = attributed(task, sibling);
  const metaReview = registerTask(db, { type: "review", title: "t", purpose: "p", completion_criteria: "c", meta_review_subject: "memory" }, at, ...HUMAN_WEBUI);
  const folded = write({ id: root }, "folded");
  const successor = foldMemory(
    db,
    fixtureMemoryWrites(declared),
    metaReview.id,
    {
      scope: "tidepool",
      path: "tide",
      title: "tide fold",
      text: "tide fold",
      replaces: [folded],
      based_on_decision: logDecision(db, metaReview, "these say the same", "auditor", at, "worker"),
      author: { activity: "meta_review", name: "auditor" },
    },
    "worker",
    at,
  ).entry_id;
  const ids = [onRootDecision, onProductionDecision, folded, successor];

  // 畳みの後継は candidate で承認まで誰にも届かず、畳まれた root の書き込みは root の部分木の外に届かない(ADR 0449 決定1・7)
  expect(readMemory(db, declared, examinee, { ids }, at)).toMatchObject({ entries: [{ id: onProductionDecision }], dropped: [] });
  expect(searchMemory(db, declared, examinee, { query: "tide" }, at).results.map((r) => r.id)).toEqual([onProductionDecision]);
  expect(readMemory(db, declared, reader, { ids }, at).entries.map((e) => e.id)).toEqual([onRootDecision, onProductionDecision]);
});

it("読み手が Interview の root のとき、browse・search・read の応答はエントリごとに not_shown_to_examinees を持ち、受験者の視界に無いもの(root の書き込みとその移動の複製・Interview の木を出所にするもの)で true —— 本番の worker と pin の子の応答には欄が無い(ADR 0264 決定6)", () => {
  const { db, reader, examinee, write, approved } = examineeBoard();
  const root = { ...reader, taskId: examineeRootId(db, examinee.taskId) };
  const posed = listEvents(db, root.taskId).find((e) => e.kind === "decision_logged")!.id;
  // root に届くもの: 人間の approved と、root 自身の candidate(ADR 0449 決定1)
  const production = approved("production");
  const rootNote = write({ id: root.taskId }, "root");
  const moved = moveMemory(db, declared, { entry_id: write({ id: root.taskId }, "moved", "elsewhere"), scope: "tidepool", path: "tide", mover: human }, "webui", at).entry_id;
  const cited = recordBehavior(
    db,
    declared,
    humanEntryInput(db, { workspace: "tidepool", path: "tide", title: "cited", text: "tide cited", addressee: null, source_event_id: posed }),
    "webui",
    at,
  ).entry_id;
  defineMemoryBranch(db, declared, { scope: "tidepool", path: "tide/probes", text: "How probes are set.", author: { activity: "worker_verb", name: "deckhand" } }, "worker", at, root.taskId);
  const ids = [production, rootNote, moved, cited];
  const marked = ids.map((id) => ({ id, not_shown_to_examinees: id !== production }));
  const pulls = (seer: typeof reader) => [
    browseMemory(db, declared, seer, { prefix: "tide" }, at),
    searchMemory(db, declared, seer, { query: "tide" }, at),
    readMemory(db, declared, seer, { ids }, at),
  ] as const;

  const [browse, search, read] = pulls(root);

  expect(browse).toMatchObject({ children: [{ name: "tide/probes", not_shown_to_examinees: true }] });
  expect(browse.entries.map(({ id, not_shown_to_examinees }) => ({ id, not_shown_to_examinees }))).toEqual(marked);
  expect(search.results.map(({ id, not_shown_to_examinees }) => ({ id, not_shown_to_examinees })).sort((a, b) => a.id - b.id)).toEqual(marked);
  expect(read.entries.map(({ id, not_shown_to_examinees }) => ({ id, not_shown_to_examinees }))).toEqual(marked);
  for (const seer of [reader, examinee]) {
    const [browse, search, read] = pulls(seer);
    for (const item of [...browse.children, ...browse.entries, ...search.results, ...read.entries]) expect(item).not.toHaveProperty("not_shown_to_examinees");
    expect(browse.entries.length + search.results.length + read.entries.length).toBeGreaterThan(0);
  }
});

/** #386 のフィクスチャの session(worker_spawned 5、decision 6・7・8、完了 9)を投影した盤面と、その task の reader。 */
async function projectedBoard() {
  const db = seedFixtureBoard(FIXTURE_TREE_CONTEXT);
  projectAndPersist(db, {
    workerSpawnedEventId: FIXTURE_SPAWNED_EVENT_ID,
    transcriptPath: writeFixtureTranscript(await tempDir("tidepool-case-"), `${FIXTURE_TASK}.${FIXTURE_SPAWNED_EVENT_ID}.stream.jsonl`),
  });
  return { db, reader: { taskId: FIXTURE_TASK, scope: "sandbox", agent: "tako" } };
}

const approvedBehavior = (db: ReturnType<typeof openDb>, title: string, source?: { event_id: number }) => {
  const id = createBehaviorCandidate(
    db,
    fixtureMemoryWrites(declared),
    { scope: "sandbox", path: "notes", title, text: "Keep notes short.", addressee: null, source, author: { activity: source ? "rca" : "human", name: "auditor" } },
    "board",
    at,
  ).entry_id;
  approve(db, id);
  return id;
};
/** decision entry を直接出所に持つのは人間が事例を添えた Behavior(出所の種別は event)。createBehaviorCandidate に decision_logged の
 *  id を渡すと推論(decision 種別)になり case を描かない(issue #954)。 */
const citedBehavior = (db: ReturnType<typeof openDb>, title: string, source_event_id: number) =>
  recordBehavior(
    db,
    declared,
    humanEntryInput(db, { workspace: "sandbox", path: "notes", title, text: "Keep notes short.", addressee: null, source_event_id }),
    "webui",
    at,
  ).entry_id;

const FIXTURE_RESULT = "Created notes.md with 3 bullets on tide pools; logged 3 decisions (2 identical); used 1 subagent and 1 advisor consult.";
/** fixture の session の記録(判断3行と完了)を case が描く文。 */
const FIXTURE_LOG = ["kept the note to three bullets", "kept the note to three bullets", "subagent reported notes.md word count as 62", `completion report: ${FIXTURE_RESULT}`];
/** フィクスチャの task の木の文脈(既定でない欄名)と、その描画の逐語。 */
const FIXTURE_TREE_CONTEXT = [{ name: "verification", title: "Outcome", text: "Created notes.md." }];

it("RCA が起草した Behavior の read は、帰責 event から辿った異議の decision 本文・その entry への異議の steering(event 順)・その session の記録を case に持つ", async () => {
  const { db, reader } = await projectedBoard();
  const objection = (entry_id: number, comment: string) =>
    appendEvent(db, { taskId: FIXTURE_TASK, actorId: "human", origin: "webui", payload: { kind: "objection_raised", entry_id, comment, session_id: 1 }, at });
  const first = objection(6, "three bullets is too few");
  objection(8, "not about this entry");
  const second = objection(6, "cover the tide cycle too");
  const attributed = appendEvent(db, {
    taskId: FIXTURE_TASK,
    actorId: "board",
    origin: "board",
    payload: { kind: "objection_attributed", entry_id: 6, objection_event_ids: [first, second], cause: "capability", evidence: "e", wrong_memory_entries: null, round: "initial" },
    at,
  });
  const id = approvedBehavior(db, "Cover the topic", { event_id: attributed });
  // 完了 entry は decision マーカーを持たないので、その完了を記録した session から記録を引く
  const completion = approvedBehavior(db, "Report the outcome", { event_id: 9 });

  expect(readMemory(db, declared, reader, { ids: [id, completion] }, at).entries.map((e) => e.case)).toEqual([
    {
      decision: "kept the note to three bullets",
      steering: ["three bullets is too few", "cover the tide cycle too"],
      task_log: FIXTURE_LOG,
    },
    { decision: `completion report: ${FIXTURE_RESULT}`, steering: [], task_log: FIXTURE_LOG },
  ]);
});

/** 同じ entry 6 に session 1 と session 2 から異議を積んだ盤面(#958)。 */
async function objectedInTwoSessions() {
  const { db, reader } = await projectedBoard();
  const objection = (comment: string, session_id: number) =>
    appendEvent(db, { taskId: FIXTURE_TASK, actorId: "human", origin: "webui", payload: { kind: "objection_raised", entry_id: 6, comment, session_id }, at });
  objection("three bullets is too few", 1);
  objection("cover the tide cycle too", 2);
  return { db, reader };
}

/** 同じ entry 6 に、commit 済みの triage session 1(requirement_change = 起草しない)と session 2(preference)から異議を通した盤面(#1132)。 */
async function objectedInTwoCommittedSessions() {
  const { db, reader } = await projectedBoard();
  const attributionClient = new FakeAttributionClient();
  const settle = async (comment: string, cause: "requirement_change" | "preference") => {
    const session = startTriage(db, at);
    raiseObjection(db, 6, comment, at);
    attributionClient.scriptJudgment(6, { cause, evidence: "e" });
    commitTriage(db, at, [], await attributeObjections(db, { ...noRetrospectiveCalls, attributionClient }, session.id, () => at));
  };
  await settle("three bullets is too few", "requirement_change");
  await settle("cover the tide cycle too", "preference");
  return { db, reader };
}

it("2つ目の session の帰責を出所に持つ Behavior の case の steering は、その session の異議だけで、同じ帰責の AttributionInput.steering と一致する", async () => {
  const { db, reader } = await objectedInTwoCommittedSessions();
  const behaviorDraftClient = new FakeBehaviorDraftClient();
  // pickup が書く記録(ADR 0399 決定1)—— 起草は記録が今の宣言と一致する task からだけ(ADR 0435 決定1)
  stampTaskRecord(db, FIXTURE_TASK, declared("sandbox"));
  refireRetrospectiveCalls(db, { ...noRetrospectiveCalls, behaviorDraftClient, workspace: declared("sandbox") }, () => at);
  // sweep は fire-and-forget: fake の返答が着地するまで回す
  await new Promise((resolve) => setImmediate(resolve));
  const preference = listEvents(db, FIXTURE_TASK).find((e) => e.payload.kind === "objection_attributed" && e.payload.cause === "preference");
  const id = approvedBehavior(db, "Cover the topic", { event_id: preference!.id });

  const steering = (readMemory(db, declared, reader, { ids: [id] }, at).entries[0]?.case as { steering: string[] } | undefined)?.steering;
  expect(steering).toEqual(["cover the tide cycle too"]);
  expect(behaviorDraftClient.calls.map((c) => c.input.steering)).toEqual([steering]);
});

it("decision entry を直接出所に持つ Behavior の case の steering は、全 session の異議を event 順に並べたもの", async () => {
  const { db, reader } = await objectedInTwoSessions();
  const id = citedBehavior(db, "Cover the topic", 6);

  expect(readMemory(db, declared, reader, { ids: [id] }, at).entries[0]?.case).toMatchObject({
    steering: ["three bullets is too few", "cover the tide cycle too"],
  });
});

it("worker_spawned を出所に持つ Behavior の case は、その session の記録の全部(event id 順)", async () => {
  const { db, reader } = await projectedBoard();
  const id = approvedBehavior(db, "Session", { event_id: FIXTURE_SPAWNED_EVENT_ID });

  expect(readMemory(db, declared, reader, { ids: [id] }, at).entries[0]?.case).toEqual({
    task_log: FIXTURE_LOG,
  });
});

it("停止の帰責を出所に持つ Behavior の case は、止められた session の記録と停止の行(理由)で、行動列は無い(ADR 0310 決定5)", () => {
  const db = seedFixtureBoard(FIXTURE_TREE_CONTEXT);
  const append = (payload: TaskScopedPayload) => appendEvent(db, { taskId: FIXTURE_TASK, actorId: "tako", origin: "worker", payload, at });
  const spawned = append(WORKER_SPAWNED);
  append({ kind: "decision_logged", line: "cleaned the parent directory" });
  const stop = append({ kind: "session_stopped_by_human", reason: "deleting files outside the workspace" });
  append({ kind: "worker_exited", model_swaps: [], refusals: [], ...QUIET_EXIT, exit_code: 1, worker_spawned_event_id: spawned, output_closed: true, usage: null });
  const attributed = append({ kind: "stop_attributed", stop_event_id: stop, cause: "preference", evidence: "e", wrong_memory_entries: null, round: "initial" });
  const id = approvedBehavior(db, "Stay in the workspace", { event_id: attributed });

  expect(readMemory(db, declared, { taskId: FIXTURE_TASK, scope: "sandbox", agent: "tako" }, { ids: [id] }, at).entries[0]?.case).toEqual({
    task_log: ["cleaned the parent directory"],
    human_stop: { reason: "deleting files outside the workspace" },
  });
});

it("人間が書いた Behavior(出所 = 自身の作成 event)と Knowledge の case は null", async () => {
  const { db, reader } = await projectedBoard();
  const human = approvedBehavior(db, "Human");
  const knowledge = recordKnowledge(
    db,
    fixtureMemoryWrites(declared),
    { scope: "sandbox", path: "notes", title: "k", text: "x", source: { event_id: 6 }, author: { activity: "worker_verb", name: "tako" } },
    "worker",
    at,
    reader.taskId,
  ).entry_id;

  expect(readMemory(db, declared, reader, { ids: [human, knowledge] }, at).entries.map((e) => e.case)).toEqual([null, null]);
});

it("episode 行の無い session の decision / 完了 entry の case も、events から その session の記録を持つ", () => {
  const db = seedFixtureBoard(FIXTURE_TREE_CONTEXT);
  const decision = citedBehavior(db, "Unprojected", 6);
  const completion = approvedBehavior(db, "Unprojected completion", { event_id: 9 });

  expect(readMemory(db, declared, { taskId: FIXTURE_TASK, scope: "sandbox", agent: "tako" }, { ids: [decision, completion] }, at).entries.map((e) => e.case)).toEqual([
    { decision: "kept the note to three bullets", steering: [], task_log: FIXTURE_LOG },
    { decision: `completion report: ${FIXTURE_RESULT}`, steering: [], task_log: FIXTURE_LOG },
  ]);
});

it("episode 行の無い同じ task の複数 session は、それぞれの窓の decision(event id 順)と完了だけを case に持ち、前後の session と混ざらない", () => {
  const db = seedFixtureBoard(FIXTURE_TREE_CONTEXT);
  const append = (payload: TaskScopedPayload) => appendEvent(db, { taskId: FIXTURE_TASK, actorId: "tako", origin: "worker", payload, at });
  // 2つ目の session: decision を書かずに exit
  const silent = append(WORKER_SPAWNED);
  append({ kind: "worker_exited", model_swaps: [], refusals: [], ...QUIET_EXIT, exit_code: 1, worker_spawned_event_id: silent, output_closed: true, usage: null });
  // 3つ目の session: decision を書いたが完了していない(exit も無い)
  const open = append(WORKER_SPAWNED);
  const retried = append({ kind: "decision_logged", line: "retried with a shorter note" });
  const ids = [FIXTURE_SPAWNED_EVENT_ID, silent, open, retried].map((ref) => citedBehavior(db, `Session ${ref}`, ref));

  expect(readMemory(db, declared, { taskId: FIXTURE_TASK, scope: "sandbox", agent: "tako" }, { ids }, at).entries.map((e) => e.case)).toEqual([
    {
      task_log: FIXTURE_LOG,
    },
    { task_log: [] },
    { task_log: ["retried with a shorter note"] },
    { decision: "retried with a shorter note", steering: [], task_log: ["retried with a shorter note"] },
  ]);
});

const fixtureExemplar = (db: ReturnType<typeof openDb>, source_event_id: number, annotations: unknown[]) =>
  recordExemplar(db, declared, humanEntryInput(db, { workspace: "sandbox", path: "notes", title: `Case ${source_event_id}`, addressee: null, source_event_id, annotations }), "webui", at).entry_id;

it("Exemplar の read は annotations(原文を除く)と、出所の decision entry / session から描いた case を返す(ADR 0153 決定3)", () => {
  const db = seedFixtureBoard(FIXTURE_TREE_CONTEXT);
  const avoid = { anchor: { field: "decision", quote: "three bullets" }, polarity: "avoid", text: "Three bullets is too thin for a topic note." };
  const fromSession = [{ anchor: { field: "task_log", quote: "Created notes.md" }, polarity: "imitate", text: "State the outcome first in the completion." }];
  const ids = [fixtureExemplar(db, 6, [{ ...avoid, original: "3点では薄い" }]), fixtureExemplar(db, FIXTURE_SPAWNED_EVENT_ID, fromSession)];

  const { entries } = readMemory(db, declared, { taskId: FIXTURE_TASK, scope: "sandbox", agent: "tako" }, { ids }, at);
  // 原文は worker に渡らない(ADR 0015)
  expect(entries[0]?.annotations).toEqual([avoid]);
  expect(entries).toMatchObject([
    {
      case: { decision: "kept the note to three bullets", steering: [], task_log: FIXTURE_LOG },
    },
    {
      annotations: fromSession,
      case: {
        task_log: FIXTURE_LOG,
      },
    },
  ]);
});

it("search_memory は Exemplar に注釈の text で当たる", () => {
  const db = seedFixtureBoard();
  const id = fixtureExemplar(db, 6, [{ anchor: "whole", polarity: "avoid", text: "Cover the tide cycle before the bullets." }]);
  expect(searchMemory(db, declared, { taskId: FIXTURE_TASK, scope: "sandbox", agent: "tako" }, { query: "tide cycle" }, at).results.map((e) => e.id)).toEqual([id]);
});

it("異議を打てる記録なら、指摘も完了も事例に選べ、その文が decision の欄になる。判明は選べない(#5678)", () => {
  const db = seedFixtureBoard(FIXTURE_TREE_CONTEXT);
  const append = (payload: TaskScopedPayload) => appendEvent(db, { taskId: FIXTURE_TASK, actorId: "tako", origin: "worker", at, payload });
  append(WORKER_SPAWNED);
  const finding = append({ kind: "finding_recorded", finding: "the legend is old", handling: "left", reason: "nobody reads it" });
  const completion = append({ kind: "completion_reported", completion_report: null, tree_context: null, completion: { conclusion: "charted", checked: [], not_done: ["the north channel"] } });
  const fact = append({ kind: "fact_recorded", fact: "the ink is dry" });
  const quoting = (quote: string) => [{ anchor: { field: "decision", quote }, polarity: "imitate", text: "Say it like this." }];

  expect(previewCase(db, finding).decision).toBe("Finding (left): the legend is old\nReason: nobody reads it");
  expect(previewCase(db, completion).decision).toBe("Completion: charted\nNot done: the north channel");
  const ids = [fixtureExemplar(db, finding, quoting("the legend is old")), fixtureExemplar(db, completion, quoting("the north channel"))];
  expect(readMemory(db, declared, { taskId: FIXTURE_TASK, scope: "sandbox", agent: "tako" }, { ids }, at).entries.map((e) => e.source.ref)).toEqual([finding, completion]);

  expect(() => previewCase(db, fact)).toThrow(DomainError);
  expect(() => fixtureExemplar(db, fact, quoting("the ink is dry"))).toThrow(DomainError);
});

it("case preview は事例に選べる event id(判断の行 / session)の描画を返し、他の event は domain error", () => {
  const db = seedFixtureBoard(FIXTURE_TREE_CONTEXT);
  expect(previewCase(db, 6)).toEqual({ decision: "kept the note to three bullets", steering: [], task_log: FIXTURE_LOG });
  expect(previewCase(db, FIXTURE_SPAWNED_EVENT_ID)).toEqual({ task_log: FIXTURE_LOG });
  expect(() => previewCase(db, 1)).toThrow(DomainError);
});

it("pull は1回ごとに task 帰属の memory_pulled を残す —— verb・入力・返した id・その時点の memory 系 event の最大 id(watermark)", () => {
  const { db, task, reader, record } = board();
  const first = record({ path: "build", title: "Build uses tsc" });
  const second = record({ path: "build/tests", title: "Tests need Node 22" });
  const browse = browseMemory(db, declared, reader, { prefix: "build" }, at);
  // pull 自身は店を変えないので watermark を動かさない
  const read = readMemory(db, declared, reader, { ids: [second, 999] }, at);

  expect(getEvent(db, browse.event_id)).toMatchObject({
    task_id: task.id,
    actor_id: "deckhand",
    origin: "worker",
    payload: { kind: "memory_pulled", verb: "browse_memory", input: { prefix: "build" }, returned_ids: [first], watermark: second },
  });
  expect(getEvent(db, read.event_id)?.payload).toEqual({
    kind: "memory_pulled",
    verb: "read_memory",
    input: { ids: [second, 999] },
    returned_ids: [second],
    watermark: second,
    dropped: [],
  });
});

const human = { activity: "human" as const, name: "human" };

it("read は移された(path_moved)id を移動先の本文で返して requested_id を添え、移動 → 移動の鎖も末尾までたどる —— pull の returned_ids は移動先", () => {
  const { db, reader, record } = board();
  const once = record({ title: "moved once", text: "Once." });
  const twice = record({ title: "moved twice", text: "Twice." });
  const copy = moveMemory(db, declared, { entry_id: once, scope: "tidepool", path: "elsewhere", mover: human }, "webui", at).entry_id;
  const tail = moveMemory(db, declared, { entry_id: moveMemory(db, declared, { entry_id: twice, scope: null, path: "a", mover: human }, "webui", at).entry_id, scope: "tidepool", path: "b", mover: human }, "webui", at).entry_id;

  const read = readMemory(db, declared, reader, { ids: [once, twice] }, at);

  expect(read.entries.map(({ id, text, requested_id }) => ({ id, text, requested_id }))).toEqual([
    { id: copy, text: "Once.", requested_id: once },
    { id: tail, text: "Twice.", requested_id: twice },
  ]);
  expect(read.dropped).toEqual([]);
  expect(getEvent(db, read.event_id)?.payload).toMatchObject({ returned_ids: [copy, tail], dropped: [] });
});

it("後継なしで無効化(capability)したあと人間が復元した id の read は、復元の複製の本文を requested_id つきで返す", () => {
  const { db, reader, record } = board();
  const old = record({ title: "was wrong", text: "Restored." });
  invalidateMemoryEntry(db, { entry_id: old, reason: "capability" }, "human", "webui", at);
  const copy = restoreMemoryEntry(db, declared, { entry_id: old, restorer: human }, "webui", at).entry_id;

  const read = readMemory(db, declared, reader, { ids: [old] }, at);

  expect(read.entries).toMatchObject([{ id: copy, requested_id: old, text: "Restored." }]);
  expect(read.dropped).toEqual([]);
});

it("複数の旧 id が同じ末尾に着くと entry は1件で、requested_id は最初に求めた id", () => {
  const { db, reader, record } = board();
  const first = record({ title: "moved twice", text: "Twice." });
  const middle = moveMemory(db, declared, { entry_id: first, scope: null, path: "a", mover: human }, "webui", at).entry_id;
  const tail = moveMemory(db, declared, { entry_id: middle, scope: "tidepool", path: "b", mover: human }, "webui", at).entry_id;

  expect(readMemory(db, declared, reader, { ids: [middle, first] }, at).entries.map(({ id, requested_id }) => ({ id, requested_id }))).toEqual([{ id: tail, requested_id: middle }]);
});

it("移動 → 復元 → 移動の鎖も末尾までたどり、復元の複製が畳まれていれば dropped に末尾の理由と後継を載せる", () => {
  const { db, reader, record } = board();
  const moved = record({ title: "moved then restored", text: "Chain." });
  const wrong = moveMemory(db, declared, { entry_id: moved, scope: "tidepool", path: "a", mover: human }, "webui", at).entry_id;
  invalidateMemoryEntry(db, { entry_id: wrong, reason: "capability" }, "human", "webui", at);
  const restored = restoreMemoryEntry(db, declared, { entry_id: wrong, restorer: human }, "webui", at).entry_id;
  const tail = moveMemory(db, declared, { entry_id: restored, scope: null, path: "b", mover: human }, "webui", at).entry_id;
  const folded = record({ title: "restored then folded", text: "Folded." });
  invalidateMemoryEntry(db, { entry_id: folded, reason: "environment" }, "human", "webui", at);
  const copy = restoreMemoryEntry(db, declared, { entry_id: folded, restorer: human }, "webui", at).entry_id;
  const successor = record({ title: "successor", text: "New." });
  invalidateMemoryEntry(db, { entry_id: copy, reason: "superseded", successor_id: successor }, "human", "webui", at);

  expect(readMemory(db, declared, reader, { ids: [moved, folded] }, at)).toMatchObject({
    entries: [{ id: tail, requested_id: moved, text: "Chain." }],
    dropped: [{ id: folded, reason: "superseded", successor }],
  });
});

it("superseded の id は本文を返さず、dropped に理由と見える後継を載せ、pull の event にも同じ dropped を残す", () => {
  const { db, reader, record } = board();
  const old = record({ title: "old", text: "Old." });
  const successor = record({ title: "new", text: "New." });
  invalidateMemoryEntry(db, { entry_id: old, reason: "superseded", successor_id: successor }, "human", "webui", at);

  const read = readMemory(db, declared, reader, { ids: [old] }, at);

  expect(read.entries).toEqual([]);
  expect(read.dropped).toEqual([{ id: old, reason: "superseded", successor }]);
  expect(getEvent(db, read.event_id)?.payload).toMatchObject({ returned_ids: [], dropped: [{ id: old, reason: "superseded", successor }] });
});

it.each(["capability", "environment", "requirement_change"] as const)("理由コード %s で無効化した id は dropped に理由を載せ、successor は null", (reason) => {
  const { db, reader, record } = board();
  const old = record({ title: "stale", text: "Stale." });
  invalidateMemoryEntry(db, { entry_id: old, reason }, "human", "webui", at);

  expect(readMemory(db, declared, reader, { ids: [old] }, at)).toMatchObject({ entries: [], dropped: [{ id: old, reason, successor: null }] });
});

it("後継が読み手に見えない scope へ移された id は、本文を返さず dropped に path_moved・successor null で載る", () => {
  const { db, reader, record } = board();
  const old = record({ title: "moved away", text: "Away." });
  moveMemory(db, declared, { entry_id: old, scope: "sandbox", path: "notes", mover: human }, "webui", at);

  expect(readMemory(db, declared, reader, { ids: [old] }, at)).toMatchObject({ entries: [], dropped: [{ id: old, reason: "path_moved", successor: null }] });
});

it("盤面全体の Definition を移した後にその旧 path を workspace が定義しても、旧 id の read は移動先を requested_id つきで返す", () => {
  const { db, reader, define } = board();
  const old = define("build", "Board-wide build conventions.", null);
  const copy = moveMemoryBranch(db, declared, { scope: null, path: "build", to_scope: null, to_path: "staging", mover: human }, "webui", at).moved[0]!.successor_id;
  define("build", "How this workspace is built.");

  expect(readMemory(db, declared, reader, { ids: [old] }, at)).toMatchObject({ entries: [{ id: copy, requested_id: old }], dropped: [] });
});

it("scope・宛先・candidate で見えない無効化済みの id と存在しない id は、結果の dropped にも event にも載らない", () => {
  const { db, reader, record } = board();
  const other = record({ title: "other workspace", scope: "sandbox" });
  invalidateMemoryEntry(db, { entry_id: other, reason: "capability" }, "human", "webui", at);
  const behavior = (addressee: string) =>
    createBehaviorCandidate(
      db,
      fixtureMemoryWrites(declared),
      { scope: "tidepool", path: "notes", title: `for ${addressee}`, text: "x", addressee, source: { commit: "0a46a46" }, author: { activity: "rca", name: "auditor" } },
      "board",
      at,
    ).entry_id;
  const elsewhere = behavior("someone-else");
  approve(db, elsewhere);
  invalidateMemoryEntry(db, { entry_id: elsewhere, reason: "environment" }, "human", "webui", at);
  const candidate = behavior("deckhand");
  invalidateMemoryEntry(db, { entry_id: candidate, reason: "rejected" }, "human", "webui", at);

  const read = readMemory(db, declared, reader, { ids: [other, elsewhere, candidate, 999] }, at);

  expect(read).toMatchObject({ entries: [], dropped: [] });
  expect(getEvent(db, read.event_id)?.payload).toMatchObject({ dropped: [] });
});

it.each([
  ["旧 → 複製", (old: number, copy: number) => [old, copy]],
  ["複製 → 旧", (old: number, copy: number) => [copy, old]],
])("旧 id と移動先の id を同時に求めると(%s)、entry は移動先の1件で requested_id は付かない", (_, order) => {
  const { db, reader, record } = board();
  const old = record({ title: "both", text: "Both." });
  const copy = moveMemory(db, declared, { entry_id: old, scope: "tidepool", path: "elsewhere", mover: human }, "webui", at).entry_id;

  const { entries, dropped } = readMemory(db, declared, reader, { ids: order(old, copy) }, at);

  expect(entries.map(({ id, requested_id }) => ({ id, requested_id }))).toEqual([{ id: copy, requested_id: undefined }]);
  expect(dropped).toEqual([]);
});

it("search の memory_pulled は FTS の順位どおりの候補と、返さなかった理由(宛先で外れた / 無効化済み / 応答予算で溢れた)を持つ", () => {
  const { db, reader, record } = board();
  const invalidated = record({ title: "tide invalidated", text: "tide tide tide tide" });
  invalidateMemoryEntry(db, { entry_id: invalidated, reason: "capability" }, "human", "webui", at);
  const elsewhere = createBehaviorCandidate(
    db,
    fixtureMemoryWrites(declared),
    { scope: "tidepool", path: "notes", title: "tide for someone else", text: "tide tide tide", addressee: "someone-else", source: { commit: "0a46a46" }, author: { activity: "rca", name: "auditor" } },
    "board",
    at,
  ).entry_id;
  approve(db, elsewhere);
  // 長い title で 21 件が応答予算(40,000 バイト)を超える
  const pages = Array.from({ length: 21 }, (_, i) => record({ title: `tide ${i} ${"y".repeat(2_000)}`, text: `tide and ${"filler ".repeat(i + 1)}` }));

  const search = searchMemory(db, declared, reader, { query: "tide" }, at);
  const shown = pages.slice(0, search.results.length);

  expect(search.results.length).toBeLessThan(21);
  expect(search.remaining).toBe(21 - shown.length);
  expect(search.results.map((r) => r.id)).toEqual(shown);
  expect(getEvent(db, search.event_id)?.payload).toEqual({
    kind: "memory_pulled",
    verb: "search_memory",
    input: { query: "tide" },
    returned_ids: shown,
    watermark: pages[20],
    hits: [
      { id: invalidated, dropped: "invalidated" },
      { id: elsewhere, dropped: "addressee" },
      ...shown.map((id) => ({ id, dropped: null })),
      ...pages.slice(shown.length).map((id) => ({ id, dropped: "response_budget" })),
    ],
  });
  const rest = searchMemory(db, declared, reader, { next: search.next }, at);
  expect(rest.results.map((r) => r.id)).toEqual(pages.slice(shown.length));
  expect(rest).not.toHaveProperty("next");
  // 続きの呼び出しも1回の pull: input は最初の呼び出しの引数、returned_ids はその応答で返した id
  // hits は前の応答で返した候補を持たない —— それらは前の応答の pull に dropped: null で残っている
  expect(getEvent(db, rest.event_id)?.payload).toMatchObject({
    verb: "search_memory",
    input: { query: "tide" },
    returned_ids: pages.slice(shown.length),
    hits: [
      { id: invalidated, dropped: "invalidated" },
      { id: elsewhere, dropped: "addressee" },
      ...pages.slice(shown.length).map((id) => ({ id, dropped: null })),
    ],
  });
});

it("browse の children と entries も応答予算で切られ、続き(next)に children の残り、その後に entries が出る。memory_pulled はその応答で返した entry の id だけを持つ", () => {
  const { db, reader, record, define } = board();
  const names = Array.from({ length: 25 }, (_, i) => `wide/c${String(i).padStart(2, "0")}`);
  for (const name of names) {
    record({ path: name, title: name });
    define(name, `${name} ${"d".repeat(2_000)}`);
  }
  const leaves = Array.from({ length: 25 }, (_, i) => record({ path: "wide", title: `leaf ${i} ${"y".repeat(2_000)}` }));

  const first = browseMemory(db, declared, reader, { prefix: "wide" }, at);
  expect(first.remaining).toBe(names.length + leaves.length - first.children.length - first.entries.length);
  expect(first.children.map((c) => c.name)).toEqual(names.slice(0, first.children.length));

  const responses = [first];
  while (responses.at(-1)!.next) responses.push(browseMemory(db, declared, reader, { next: responses.at(-1)!.next }, at));
  expect(responses.flatMap((r) => r.children.map((c) => c.name))).toEqual(names);
  expect(responses.flatMap((r) => r.entries.map((e) => e.id))).toEqual(leaves);
  for (const r of responses) expect(getEvent(db, r.event_id)?.payload).toMatchObject({ input: { prefix: "wide" }, returned_ids: r.entries.map((e) => e.id) });
});

it("read_memory は予算を超える量を予算分ずつ id 順に返し、next を追うと欠けも重複もなく揃う。dropped は最初の応答だけに載り、各応答の memory_pulled は最初の input とその応答で返した id を持つ", () => {
  const { db, reader, record } = board();
  const ids = Array.from({ length: 30 }, (_, i) => record({ title: `Note ${i} ${"y".repeat(2_000)}`, text: `${i} ${"潮".repeat(700)}` }));
  const gone = record({ title: "gone" });
  invalidateMemoryEntry(db, { entry_id: gone, reason: "capability" }, "human", "webui", at);
  const input = { ids: [gone, ...[...ids].reverse()] };

  const responses = [readMemory(db, declared, reader, input, at)];
  while (responses.at(-1)!.next) responses.push(readMemory(db, declared, reader, { next: responses.at(-1)!.next }, at));

  expect(responses.length).toBeGreaterThan(1);
  expect(responses.flatMap((r) => r.entries.map((e) => e.id))).toEqual(ids);
  expect(responses[0]!.dropped).toEqual([{ id: gone, reason: "capability", successor: null }]);
  for (const r of responses.slice(1)) expect(r).not.toHaveProperty("dropped");
  for (const r of responses) expect(getEvent(db, r.event_id)?.payload).toMatchObject({ verb: "read_memory", input, returned_ids: r.entries.map((e) => e.id) });
});

/** 読取面の export で見た店の姿(版つきの approved 集合、INDEX、search の順位と候補)。 */
function storeView(db: ReturnType<typeof openDb>, reader: { taskId: string; scope: string | null; agent: string }) {
  const { event_id: _b, ...index } = browseMemory(db, declared, reader, { prefix: "build" }, at);
  const { event_id: search, ...results } = searchMemory(db, declared, reader, { query: "派生 tsc" }, at);
  const { watermark: _w, ...candidates } = getEvent(db, search)!.payload as object as { watermark: number };
  return { approved: approvedMemoryEntries(db), index, results, candidates };
}

it("rebuild はエントリ表と FTS を events から作り直し、無効化済みの行も含めて rebuild 前と同じ店に戻して memory_index_rebuilt を残す", () => {
  const { db, reader, record } = board();
  const old = record({ path: "build", title: "old tsc", text: "派生した tsc の設定" });
  const successor = record({ path: "build", title: "new tsc", text: "派生した tsc の設定" });
  record({ path: "build/tests", title: "tests", text: "tsc 派生" });
  invalidateMemoryEntry(db, { entry_id: old, reason: "superseded", successor_id: successor }, "human", "webui", at);
  const before = storeView(db, reader);

  // setup のみ: 前処理の版が古い店を模して、rebuild の唯一の入口(boot の照合)を通す
  db.prepare("UPDATE memory_index_version SET preprocess_version = 'cjk-bigram-0'").run();
  const eventId = ensureMemoryIndex(db, at);

  expect(storeView(db, reader)).toEqual(before);
  expect(before.candidates).toMatchObject({ hits: expect.arrayContaining([{ id: old, dropped: "invalidated" }]) });
  expect(() => invalidateMemoryEntry(db, { entry_id: old, reason: "environment" }, "human", "webui", at)).toThrow(/already invalidated/);
  expect(getEvent(db, eventId!)).toMatchObject({
    task_id: null,
    payload: { kind: "memory_index_rebuilt", tokenizer: "unicode61 remove_diacritics 2 categories 'L* N* Co M*' tokenchars '_-.'", preprocess_version: "cjk-bigram-10" },
  });
});

it("原文 original の列を持つ旧い FTS の店は、open 後の照合が作り直して event を残し、以後は原文の語で当たらない(#1052)", () => {
  const { db, reader } = board();
  const { entry_id } = recordKnowledge(db, fixtureMemoryWrites(declared), humanEntryInput(db, toolchain), "webui", at);

  // setup のみ: original 列を索引していた版(cjk-bigram-5)の店を模す
  db.exec(`DROP TABLE memory_fts; CREATE VIRTUAL TABLE memory_fts USING fts5(text, title, path, original, tokenize = "unicode61 tokenchars '_-.'")`);
  db.prepare("INSERT INTO memory_fts (rowid, text, title, path, original) VALUES (?, 'use node 22.', 'toolchain', 'notes', '道具 具立 立て')").run(entry_id);
  db.prepare("UPDATE memory_index_version SET preprocess_version = 'cjk-bigram-5'").run();
  const eventId = ensureMemoryIndex(db, at);

  expect(getEvent(db, eventId!)).toMatchObject({ payload: { kind: "memory_index_rebuilt", preprocess_version: "cjk-bigram-10" } });
  expect(searchMemory(db, declared, reader, { query: "道具" }, at).results).toEqual([]);
  expect(searchMemory(db, declared, reader, { query: "Toolchain" }, at).results.map((r) => r.title)).toEqual(["Toolchain"]);
});

it("店に刻まれた tokenizer id が今の版と違えば、open 後の照合が rebuild を走らせ event を残す —— 一致していれば何もしない", () => {
  const { db, reader, record } = board();
  record({ path: "build", title: "tsc", text: "派生した設定" });
  expect(ensureMemoryIndex(db, at)).toBeNull();

  // setup のみ: 前の tokenizer で作られた店を模す
  db.prepare("UPDATE memory_index_version SET tokenizer = 'trigram'").run();
  db.prepare("DELETE FROM memory_fts").run();
  const eventId = ensureMemoryIndex(db, at);

  expect(getEvent(db, eventId!)).toMatchObject({ task_id: null, actor_id: "tidepool", origin: "board", payload: { kind: "memory_index_rebuilt" } });
  expect(searchMemory(db, declared, reader, { query: "派生" }, at).results.map((r) => r.title)).toEqual(["tsc"]);
  expect(ensureMemoryIndex(db, at)).toBeNull();
});

