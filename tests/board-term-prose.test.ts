import { expect, it } from "vitest";
import { boardDoctrine, boardProse, type PromptPart, taskPrompt } from "../src/board-prose.js";
import { ClaudeAllocationClient } from "../src/claude-allocation-client.js";
import { ClaudeAttributionClient } from "../src/claude-attribution-client.js";
import { ClaudeBehaviorDraftClient } from "../src/claude-behavior-draft-client.js";
import { ClaudeConversationTextClient } from "../src/claude-conversation-text-client.js";
import { ClaudeDraftClient } from "../src/claude-draft-client.js";
import { ClaudeTranslationClient } from "../src/claude-translation-client.js";
import type { ExecFn } from "../src/claude-worker.js";
import { openDb } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import type { InstructionStop } from "../src/instruction-files.js";
import { instructionReassignText, instructionReworkText } from "../src/instruction-stop.js";
import { MANAGEMENT_MCP_INSTRUCTIONS } from "../src/management-mcp.js";
import { buildMemoryInjection, buildMetaReviewMaterial } from "../src/memory.js";
import { loadRegistry, REVIEWER_AUTHORITY_PROFILE } from "../src/registry.js";
import type { AttributionInput, StopAttributionInput } from "../src/retrospective.js";
import { ITEMS_TO_ANSWER } from "../src/task-log.js";
import { BASE_BOARD_VERBS, type BoardVerbs, boardVerbsOf } from "../src/task-verbs.js";
import {
  CHILD_TAKES_NO_WORKSPACE,
  completeTask,
  declarePremiseBreach,
  getTask,
  HUMAN_ROSTER_AGENT,
  listChildren,
  logDecision,
  pickupTask,
  probeAccepted,
  registerTask,
  type Task,
} from "../src/tasks.js";
import { NO_WORKBENCH } from "../src/workspace.js";
import type { Verb } from "./base-verbs.js";
import { boardReaders, leaks, once, variantSet } from "./board-term-check.js";
import { declared } from "./declared.js";
import { definitionPart, recordPrompt } from "./fakes.js";
import { abandonRepair, endLandingByWorkspaceDeletion, fileRepair, HUMAN_WEBUI, WORK_COMPLETION, WORKER_SPAWNED } from "./harness.js";
import { makeRegistry } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

/** 盤面の語の守り(ADR 0438 決定6)のうち、export された関数が組む文: worker の system prompt の盤面の部分・task prompt・
 *  Board call の prompt・management MCP の instructions・定数から組む verb の応答と拒否の文。tool の説明は
 *  tests/board-term-tools-boundary.test.ts(tools/list でしか描けない)。Codex は同じ文を描く(ADR 0157)。 */

const AT = new Date("2026-12-01T00:00:00.000Z");
const VOCABULARIES = { claude: { delegate: "the Agent tool", workflow: true }, codex: { delegate: "a subagent", workflow: false } };
/** boardProse の部分ごとの扱い(テスト3 の分母): 描く部品の名前の列か、描かない理由。部分の種類が増えると compile で落ちる。
 *  部品の中の分岐は読み手の一覧で拾う(ADR 0438 帰結: 漏れは見つかったら足す)。 */
const PROMPT_PARTS = {
  definition: "the registry's agent definition body: not board-written (ADR 0438 決定4)",
  injected_skill: "an injected skill's body: not board-written (ADR 0438 決定4)",
  pr_body_form: ["pr_body_form"],
  roster: "registry descriptions: not board-written (ADR 0438 決定4; the human line is rendered as roster: human)",
  authority: ["authority: reviewer", "authority: repair"],
  doctrine: [
    "doctrine: split",
    "doctrine: not split",
    "doctrine: pose probe",
    "doctrine: stage first",
    "doctrine: stage premise-breach judgment",
    "doctrine: stage inspection",
    "doctrine: stage settled without completing",
    "doctrine: stage settled without completing, no refile",
  ],
  interview_discipline: ["interview_discipline"],
  protocol: ["protocol: github verbs", "protocol: no github verbs", "protocol: review scope"],
  instruction_files: ["instruction_files"],
  task_diff: ["task_diff: start", "task_diff: none"],
  protected_branch: ["protected_branch"],
  kept_work: ["kept_work"],
  instruction_rework: ["instruction_rework: rework", "instruction_rework: reassign"],
  declined_children: ["declined_children"],
  review_instruction_replacement: ["review_instruction_replacement"],
  write_target_instructions: ["write_target_instructions"],
  historical_definition: ["historical_definition: recorded", "historical_definition: missing"],
  memory: ["memory: index", "memory: meta-review guidance"],
  meta_review_material: ["meta_review_material: memory", "meta_review_material: routing"],
} satisfies Record<PromptPart["part"], string | readonly string[]>;
const NOT_BOARD_WRITTEN = new Set(Object.entries(PROMPT_PARTS).flatMap(([part, kinds]) => (typeof kinds === "string" ? [part] : [])));

/** 盤面の文の部品(テスト3 の分母)。 */
const PARTS = [
  ...Object.values(PROMPT_PARTS).flatMap((kinds) => (typeof kinds === "string" ? [] : kinds)),
  "roster: human",
  "task prompt",
  "board call: attribution",
  "board call: stop attribution",
  "board call: behavior draft",
  "board call: stop behavior draft",
  "board call: allocation review",
  "board call: task draft",
  "board call: child draft",
  "board call: completion draft",
  "board call: issue inspection",
  "board call: translation",
  "management instructions",
  ...Object.keys(verbResponses()).map((name) => `verb response: ${name}`),
];

/** 定数から組む verb の応答と拒否の文のうち、export された定数(#3977 の spec)。module の中の定数は、それを返す verb を
 *  tests/board-term-tools-boundary.test.ts が呼んで描く —— テストのためだけには export しない(ADR 0107 決定5)。 */
function verbResponses(): Record<string, string> {
  return { CHILD_TAKES_NO_WORKSPACE, NO_WORKBENCH };
}

const { variants, rendered, add } = variantSet();
/** 読み手ごとの、盤面 verb の集合と起動時の文(同じ文も読み手ごとに持つ)。 */
const readings: { reader: string; verbs: BoardVerbs; texts: string[] }[] = [];

/** 部分の中の分岐を部品の名前に写す。 */
const PART_KIND: Partial<Record<PromptPart["part"], (part: PromptPart, reader: string) => string | string[]>> = {
  authority: (part) => `authority: ${"source" in part ? part.source : ""}`,
  // adapter の doctrine は別に描くので、boardProse の doctrine の部分に残るのは段階の指示(ADR 0468 決定7)だけ
  doctrine: (part) => {
    const stage = part.text.match(/This review is at (?:its (.+?) stage|the stage where its repair task (settled without completing))/);
    const name = stage?.[1] ?? stage?.[2];
    return `doctrine: stage ${name}${part.text.includes("file the repair again") || name !== "settled without completing" ? "" : ", no refile"}`;
  },
  historical_definition: (_, reader) => `historical_definition: ${reader.startsWith("recorded") ? "recorded" : "missing"}`,
  memory: (part) => (part.text.includes("## Guidance") ? "memory: meta-review guidance" : "memory: index"),
  protocol: (part) => [
    `protocol: ${part.text.includes("`gh_*` tools") ? "github verbs" : "no github verbs"}`,
    ...(part.text.includes("This review's scope") ? ["protocol: review scope"] : []),
  ],
  task_diff: (part) => `task_diff: ${part.text.includes("no ref where the changes start") ? "none" : "start"}`,
  meta_review_material: (_, reader) => `meta_review_material: ${reader.split(" ")[0]}`,
};

/** 読み手ごとの system prompt の盤面の部分と task prompt —— `WorkerSessions` と同じ入力で boardProse を組む。 */
async function renderWorkerProse() {
  const db = openDb(":memory:");
  const registryDir = await makeRegistry();
  const registry = loadRegistry(registryDir, "purely-local");
  const recordDir = await tempDir("tidepool-records-");
  // self RCA: 異議された session の prompt を記録したものと、記録の無いもの(ADR 0314 決定1 / ADR 0020)
  const selfRca = (recorded: boolean) => {
    const objected = pickupTask(db, registerTask(db, { type: "work", title: recorded ? "recorded" : "unrecorded", purpose: "p", completion_criteria: "c" }, AT, ...HUMAN_WEBUI), "deckhand", AT, { assignee: "deckhand" })!;
    const spawned = appendEvent(db, { taskId: objected.id, actorId: "deckhand", origin: "board", at: AT, payload: WORKER_SPAWNED });
    if (recorded)
      recordPrompt(recordDir, objected.id, spawned, [
        definitionPart("You index tide charts."),
        { part: "authority", text: "\n\n## Authority\n\nAsk before deleting.", source: "profile", profile: "standard" },
        { part: "roster", text: "\n\n## Roster\n\nreef-crab — crab" },
      ]);
    const entry = logDecision(db, objected, "kept the old index", "deckhand", AT, "worker");
    const objection = appendEvent(db, { taskId: objected.id, actorId: HUMAN_WEBUI[0], origin: "webui", at: AT, payload: { kind: "objection_raised", entry_id: entry, comment: "why?" } });
    return registerTask(db, { type: "review", title: "rca", purpose: "p", completion_criteria: "c", parent_id: objected.id, assignee: "deckhand", opened_on_event_ids: [objection] }, AT, ...HUMAN_WEBUI);
  };
  const readers: Array<[string, Task]> = [...boardReaders(db, AT), ["recorded self rca", selfRca(true)], ["unrecorded self rca", selfRca(false)], ...stagedReviews(db)];
  // 親の主題の読み手(ADR 0283 決定3・追記1): 指針の節を受ける。書き込みの行だけの修理子は判断の行の verb を持たず、work の下の修理子は INDEX を受ける
  const repair = (parent_id: string) => registerTask(db, { type: "memory_repair", title: "repair", purpose: "p", completion_criteria: "c", parent_id }, AT, ...HUMAN_WEBUI);
  const metaReviewId = readers.find(([reader]) => reader === "memory_repair")![1].parent_id!;
  readers.push(
    // 題と purpose は材料の task の題を写す(記録の値)ので、盤面の語の照合に入れない
    ["meta-review rca", { ...listChildren(db, metaReviewId).find((child) => child.title.startsWith("rca (auditor)"))!, title: "rca", purpose: "p" }],
    ["write-row memory_repair", repair(metaReviewId)],
    ["work memory_repair", repair(readers[0]![1].id)],
  );
  for (const [reader, task] of readers) {
    const verbs = boardVerbsOf(db, task.id);
    const accepted = probeAccepted(db, task.id);
    const texts: string[] = [];
    readings.push({ reader, verbs, texts });
    const split = verbs.has("decompose") ? "split" : verbs.has("pose_probe") && !accepted ? "pose probe" : "not split";
    for (const [harness, vocabulary] of Object.entries(VOCABULARIES)) {
      const doctrine = boardDoctrine(vocabulary, verbs, accepted);
      texts.push(doctrine);
      add(`doctrine: ${split}`, `${reader} (${harness}): doctrine`, doctrine);
    }
    // 宛先の question への「登録しない」は、process を持たなかった試行を越えて次の実行に届く(ADR 0459 決定6 / ADR 0316 決定4)。
    if (reader === "work") {
      appendEvent(db, { taskId: task.id, actorId: HUMAN_WEBUI[0], origin: "webui", at: AT, payload: { kind: "child_registration_declined", title: "child", question_id: "q1" } });
      appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", at: AT, payload: WORKER_SPAWNED });
      appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", at: AT, payload: { kind: "spawn_failed", error_code: "ENOENT", message: "worker did not start" } });
    }
    const memory = buildMemoryInjection(db, task, null, "deckhand");
    const material = buildMetaReviewMaterial(db, task.id, declared, Object.values(registry.agents));
    const parts = boardProse({
      db,
      recordDir,
      registry,
      task,
      // 書く先の側の版から届けた指示を言う文(ADR 0536 決定5)は spawn の記録から出る
      spawnedEventId: appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", at: AT, payload: { ...WORKER_SPAWNED, ...(reader === "conflict resolver" && { write_target_instructions: [{ path: "AGENTS.md" }] }) } }),
      definition: { systemPrompt: "", version: "0.0.0" },
      ...(reader === "work" && { prBodyForm: { workspace: "charts", name: "pr", path: ".claude/skills/pr/SKILL.md", body: "" } }),
      profile: REVIEWER_AUTHORITY_PROFILE,
      doctrine: "",
      allowedDomains: reader === "work" ? ["example.com"] : undefined,
      protectedBranch: "main",
      // GitHub の verb が面に出る session の文と出ない session の文(ADR 0455 決定7)
      githubVerbs: reader === "work" ? ["gh_issue_list"] : [],
      proxied: reader === "work" ? [{ server: "blender", tools: ["render"] }] : [],
      // web の道具がある session の通信先の文と無い session の文(ADR 0559 決定5)
      web: reader === "work" ? { search: true, fetch: ["example.com"] } : { search: false },
      verbs,
      memory: { section: memory?.section ?? null },
      material: material && { section: material.section },
    });
    for (const part of parts)
      // adapter の doctrine は上で語ごとに描く(ここでは空)。profile の Authority は registry の文(ADR 0438 決定4)
      if (!NOT_BOARD_WRITTEN.has(part.part) && !(part.part === "authority" && part.source === "profile")) {
        // 材料の JSON の行は記録の値で、盤面が書いた文ではない(ADR 0438 決定4)
        const text = part.text.split("\n").filter((line) => !line.startsWith("{")).join("\n");
        texts.push(text);
        for (const kind of [PART_KIND[part.part]?.(part, reader) ?? part.part].flat()) add(kind, `${reader}: ${part.part}`, text);
      }
    texts.push(taskPrompt(task));
    add("task prompt", `${reader}: task prompt`, taskPrompt(task));
  }
}

/** 初回の後の段階にいる統合レビュー(ADR 0468 決定7)—— 初回の読み手は boardReaders の review。帰り先を失った系譜の review は立て直しを言わない。 */
function stagedReviews(db: ReturnType<typeof openDb>): Array<[string, Task]> {
  const review = (title: string) => {
    const work = registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c", workspace: "reef" }, AT, ...HUMAN_WEBUI);
    completeTask(db, work, WORK_COMPLETION, "reef-crab", AT, "worker");
    return listChildren(db, work.id).find((child) => child.type === "review")!;
  };
  const breached = review("ship 1");
  declarePremiseBreach(db, fileRepair(db, breached, AT), "the premise is false", "reef-crab", AT, "worker");
  const inspecting = review("ship 2");
  completeTask(db, fileRepair(db, inspecting, AT), WORK_COMPLETION, "reef-crab", AT, "worker");
  const limited = review("ship 5");
  for (let i = 0; i < 2; i++) completeTask(db, fileRepair(db, limited, AT), WORK_COMPLETION, "reef-crab", AT, "worker");
  const settled = review("ship 3");
  abandonRepair(db, fileRepair(db, settled, AT), AT);
  const lost = review("ship 4");
  abandonRepair(db, fileRepair(db, lost, AT), AT);
  endLandingByWorkspaceDeletion(db, lost.parent_id!, "reef", AT);
  return ([["premise-breach judgment review", breached], ["inspecting review", inspecting], ["repair-limited review", limited], ["settled review", settled], ["lost-lineage settled review", lost]] as const).map(
    ([reader, task]) => [reader, getTask(db, task.id)!],
  );
}

/** Board call の prompt —— 組み立ては client の中なので、注入した exec が受けた引数と stdin を写す。 */
async function renderBoardCalls() {
  const captured: string[] = [];
  const exec: ExecFn = async (_command, args, _env, input) => {
    captured.push([...args, input ?? ""].join("\n"));
    throw new Error("captured");
  };
  const capture = async (variant: string, call: () => Promise<unknown>) => {
    captured.length = 0;
    await call().catch(() => undefined);
    // 入力の JSON は入力の中身で、盤面の文ではない(ADR 0324 決定3)
    add(variant.split(",")[0]!.replace(/ \(full\)$/, ""), variant, captured.join("\n").split("\n\nInput:\n")[0]!);
  };
  const setting = { provider: "anthropic" as const, model: "fable", effort: "high" };
  const rows = [{ id: 7, line: "chose plan B" }, { id: 8, line: "completion report: shipped plan B" }];
  const skills = {
    skills: { workspace: ["w"], host: ["a"] },
    skills_followed: [
      { name: "a", position: null, tool: "Skill", args: "a", text: null },
      { name: "a", position: 2, tool: "command_execution", args: "cat .agents/skills/a/SKILL.md", text: "x" },
    ],
  };
  const findings = [
    { review: "self" as const, task_id: "r1", actor: "deckhand", entries: [{ id: 10, line: "no_act: entries 7 — misread the plan" }] },
    { review: "auditor" as const, task_id: "r2", entries: [{ id: 11, line: "no_act: entries 7 — plan A was not written down" }] },
  ];
  const definitions: AttributionInput["agent_definition"][] = [
    null,
    { registry_commit: "c0ffee", builtin: false, body: "b", authority: { source: "profile", profile: "standard", text: "a" }, roster: "reef-crab — crab" },
    { registry_commit: "c0ffee", builtin: true, body: "", authority: { source: "reviewer", text: "a" }, roster: null },
    { registry_commit: "c0ffee", builtin: false, body: "b", authority: { source: "repair", text: "a" }, roster: null },
    { registry_commit: "c0ffee", builtin: false, body: "b", authority: null, roster: null },
  ];
  const base = { notes: [], commits: null, task_log: rows, memory_read: [], board_text: [], task: null, skills: null, skills_followed: null };
  const full = { memory_read: [{ id: 3, kind: "knowledge", title: "t", text: "x" }], board_text: ["## Board doctrine"], task: "do it", ...skills, rca_findings: findings, workspace_instructions: "w" };
  const attribution = new ClaudeAttributionClient({ exec });
  const behavior = new ClaudeBehaviorDraftClient({ exec });
  const forDrafter = <I extends AttributionInput | StopAttributionInput>({ notes: _, commits: __, ...input }: I) => input;
  for (const agent_definition of definitions) {
    const objection: AttributionInput = { ...base, entry_id: 7, entry: rows[0]!, actor: "deckhand", steering: ["plan A"], agent_definition };
    const stop: StopAttributionInput = { ...base, human_stop: { reason: "r" }, agent_definition, actions: null };
    for (const [suffix, extra] of [["", {}], [" (full)", full]] as const) {
      const label = `${agent_definition === null ? "no definition" : (agent_definition.authority?.source ?? "no authority")}${suffix}`;
      const actions = { calls: [{ index: 0, tool: "Bash", args: null, failed: true }], decisions: [{ id: 7, position: null }], notes: [] };
      await capture(`board call: attribution, ${label}`, () => attribution.judge({ ...objection, ...extra, ...(suffix && { human_stop: { reason: "r" }, written: [] }) }, setting));
      await capture(`board call: stop attribution, ${label}`, () => attribution.judgeStop({ ...stop, ...extra, ...(suffix && { actions }) }, setting));
      await capture(`board call: behavior draft, ${label}`, () => behavior.draft({ ...forDrafter(objection), ...extra, index: suffix ? "## Memory" : null }, setting));
      await capture(`board call: stop behavior draft, ${label}`, () => behavior.draftFromStop({ ...forDrafter(stop), ...extra, index: suffix ? "## Memory" : null }, setting));
    }
  }
  const allocation = new ClaudeAllocationClient({ exec });
  const allocationInput = { verdict: "accepted", review_log: [{ id: 3, line: "fine" }], setting: { provider: "anthropic" as const, model: "sonnet", effort: "high", source: { tier: "board" as const, provider: "only" as const } }, tier: "economy", usage: null };
  await capture("board call: allocation review", () => allocation.judge({ ...allocationInput, output_observations: null, actions: null }, setting));
  await capture("board call: allocation review (full)", () =>
    allocation.judge({ ...allocationInput, output_observations: { model_swaps: [], refusals: [] }, actions: { compactions: 0, commits: 2 } } as never, setting),
  );
  const draft = new ClaudeDraftClient({ now: () => new Date(), db: openDb(":memory:"), exec, candidates: () => ({ assignees: ["deckhand", "fugu"], builtIns: ["fugu"], workspaces: ["charts"], icons: {} }) });
  await capture("board call: task draft", () => draft.draftTask("fix the parser", "English"));
  await capture("board call: child draft", () => draft.draftTask("fix the parser", "Japanese", { parentTitle: "p", parentPurpose: "p", parentCompletionCriteria: "c", siblingTitles: ["s"], decomposeReason: "r" }));
  await capture("board call: completion draft", () => draft.draftCompletion("shipped it", "English", ITEMS_TO_ANSWER));
  await capture("board call: issue inspection", () => draft.inspectIssue({ number: 1, title: "t", body: "b", url: "u", comments: [] } as never));
  const texts = { items: [{ kind: "decision" as const, text: "use low water" }], conversationSoFar: [] };
  // the Japanese prompt differs in its style and in its pairs of translations, which name board terms without using them
  await capture("board call: conversation text", () => new ClaudeConversationTextClient({ exec }).write(texts, "English", { provider: "anthropic", model: "sonnet", effort: "low" }));
  await capture("board call: translation", () => new ClaudeTranslationClient({ exec }).translate(["a line"], "Japanese"));
}

const renderAll = once(async () => {
    await renderWorkerProse();
    await renderBoardCalls();
    add("roster: human", "roster: human", HUMAN_ROSTER_AGENT.description);
    const stop = { entries: [{ path: "AGENTS.md", version: "1", commit: "c0ffee" }], moves: [] } as unknown as InstructionStop;
    add("instruction_rework: rework", "instruction_rework: rework", instructionReworkText(stop, "keep the guide"));
    add("instruction_rework: reassign", "instruction_rework: reassign", instructionReassignText(stop, { id: "t1", title: "child" }, "- keeper", undefined));
    add("management instructions", "management instructions", MANAGEMENT_MCP_INSTRUCTIONS);
    for (const [name, text] of Object.entries(verbResponses())) add(`verb response: ${name}`, `verb response: ${name}`, text);
});

it("テスト3: 描画した文の和は、盤面の文の部品をすべて1回以上含む", async () => {
  await renderAll();
  expect(PARTS.filter((part) => !rendered.has(part))).toEqual([]);
});

it("起動時の文(doctrine・規則・注入の節・task prompt)が名指す盤面 verb は、その読み手がすべて持つ(ADR 0438 決定1)", async () => {
  await renderAll();
  // 名前の分母は基本の一覧と読み手の集合の和 —— どの集合にも無い登録名は tests/board-term-tools-boundary.test.ts のテスト3が落とす
  const names = [...new Set([...BASE_BOARD_VERBS, ...readings.flatMap(({ verbs }) => [...verbs])])];
  const named = readings.map(({ reader, verbs, texts }) => ({ reader, verbs, names: names.filter((name) => texts.some((text) => new RegExp(`(?<![a-z_])${name}(?![a-z_])`).test(text))) }));
  expect(named.flatMap(({ reader, verbs, names }) => names.filter((name) => !verbs.has(name)).map((name) => `${reader}: ${name}`))).toEqual([]);
  // 記憶の節と指針の節が描かれ、それぞれの読み口を名指している(#2303 / #2342 が起きた節)
  const naming = (verb: Verb) => named.filter(({ names }) => names.includes(verb)).map(({ reader }) => reader);
  expect(naming("read_memory")).toEqual(expect.arrayContaining(["work", "examinee", "work memory_repair"]));
  expect(naming("read_memory_entries")).toEqual(expect.arrayContaining(["memory meta-review", "routing_repair", "meta-review rca", "write-row memory_repair"]));
});

it("テスト2: 盤面の文に出た盤面の語は、出所の定義を運ぶか例外の一覧に載る", async () => {
  await renderAll();
  expect(leaks(variants)).toEqual([]);
});
