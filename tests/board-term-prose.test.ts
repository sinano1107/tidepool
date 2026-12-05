import { expect, it } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { boardDoctrine, boardProse, type PromptPart, taskPrompt } from "../src/board-prose.js";
import { ClaudeAllocationClient } from "../src/claude-allocation-client.js";
import { ClaudeAttributionClient } from "../src/claude-attribution-client.js";
import { ClaudeBehaviorDraftClient } from "../src/claude-behavior-draft-client.js";
import { ClaudeDraftClient } from "../src/claude-draft-client.js";
import { ClaudeTranslationClient } from "../src/claude-translation-client.js";
import type { ExecFn } from "../src/claude-worker.js";
import { openDb } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import type { InstructionStop } from "../src/instruction-files.js";
import { instructionReassignText, instructionReworkText } from "../src/instruction-stop.js";
import { MANAGEMENT_MCP_INSTRUCTIONS } from "../src/management-mcp.js";
import { buildMemoryInjection, buildMetaReviewMaterial, humanEntryInput, recordBehavior, recordKnowledge } from "../src/memory.js";
import { registerMetaReview } from "../src/meta-review.js";
import { loadRegistry, REVIEWER_AUTHORITY_PROFILE } from "../src/registry.js";
import type { AttributionInput, StopAttributionInput } from "../src/retrospective.js";
import { CHILD_TAKES_NO_WORKSPACE, completeTask, getTask, HUMAN_ROSTER_AGENT, listBoard, listChildren, logDecision, pickupTask, poseProbe, registerTask, type Task, taskVerbSwap } from "../src/tasks.js";
import { NO_WORKBENCH } from "../src/workspace.js";
import { TERM_EXCEPTIONS, undefinedTerms } from "./board-term-check.js";
import { declared, fixtureMemoryWrites } from "./declared.js";
import { definitionPart, recordPrompt } from "./fakes.js";
import { auditorRcaOn, HUMAN_WEBUI, interviewExaminee, judgmentRepairTask, POSED_HEAD, poseAccepted, routingJudgmentRepairTask, WORK_COMPLETION, WORKER_SPAWNED } from "./harness.js";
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
  injected_skill: "an injected skill's body: not board-written",
  roster: "registry descriptions: not board-written (the human line is rendered as roster: human)",
  authority: ["authority: reviewer", "authority: repair"],
  doctrine: ["doctrine: split", "doctrine: not split", "doctrine: pose probe"],
  interview_discipline: ["interview_discipline"],
  protocol: ["protocol"],
  instruction_rework: ["instruction_rework: rework", "instruction_rework: reassign"],
  review_instruction_replacement: ["review_instruction_replacement"],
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
  "verb response",
];

const variants = new Map<string, string>();
const rendered = new Set<string>();
/** `part` は PARTS の部品、`variant` はその文の出どころ(読み手と部分)。同じ文は1度だけ照合する。 */
const add = (part: string, variant: string, text: string) => {
  if (text.trim() === "") return;
  rendered.add(part);
  if (![...variants.values()].includes(text)) variants.set(variant, text);
};

/** 部分の中の分岐を部品の名前に写す。 */
const PART_KIND: Partial<Record<PromptPart["part"], (part: PromptPart, reader: string) => string>> = {
  authority: (part) => `authority: ${"source" in part ? part.source : ""}`,
  historical_definition: (_, reader) => `historical_definition: ${reader.startsWith("recorded") ? "recorded" : "missing"}`,
  memory: (part) => (part.text.includes("## Guidance") ? "memory: meta-review guidance" : "memory: index"),
  meta_review_material: (_, reader) => `meta_review_material: ${reader.split(" ")[0]}`,
};

/** 読み手ごとの system prompt の盤面の部分と task prompt —— adapter と同じ入力で boardProse を組む。 */
async function renderWorkerProse() {
  const db = openDb(":memory:");
  const registryDir = await makeRegistry();
  const registry = loadRegistry(registryDir, "purely-local");
  const recordDir = await tempDir("tidepool-records-");
  const work = (title: string) => registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c" }, AT, ...HUMAN_WEBUI);
  recordKnowledge(db, fixtureMemoryWrites(declared), { scope: null, path: "build", title: "Run the tests", text: "Run the tests.", source: { commit: "0a46a46" }, author: { activity: "worker_verb", name: "deckhand" } }, "worker", AT);
  recordBehavior(db, declared, humanEntryInput(db, { workspace: null, path: "review", title: "Fold duplicates first", text: "x", addressee: null }), "webui", AT);

  const shipped = work("shipped");
  completeTask(db, shipped, WORK_COMPLETION, "reef-crab", AT, "worker");
  const integration = listChildren(db, shipped.id).find((child) => child.type === "review")!;
  // 置き換えた指示の file を読む review(ADR 0448 決定5): この session の checkout に置き換えの記録がある
  for (const payload of [
    { kind: "task_checkout_opened" as const, path: "/checkout" },
    { kind: "review_instruction_replacement" as const, checkout: "/checkout", tip: "0".repeat(40), versions: [{ path: "AGENTS.md", version: "1" }] },
  ])
    appendEvent(db, { taskId: integration.id, actorId: BOARD_ACTOR_ID, origin: "board", at: AT, payload: payload as never });
  const interview = (fields = {}) =>
    registerTask(db, { type: "interview", title: "interview", hypothesis: "h", tier: "standard", interview_targets: [{ provider: "anthropic", model: "claude-opus-5-5", effort: "high" }], ...fields }, AT, ...HUMAN_WEBUI);
  const probe = { title: "add a parser", probe: "write a parser", completion_criteria: "the parser works", rubric: "tests pass" };
  const posedRoot = interview();
  poseAccepted(db, posedRoot, probe, "auditor", AT, "worker", POSED_HEAD);
  // self RCA: 異議された session の prompt を記録したものと、記録の無いもの(ADR 0314 決定1 / ADR 0020)
  const selfRca = (recorded: boolean) => {
    const objected = pickupTask(db, work(recorded ? "recorded" : "unrecorded"), "deckhand", AT, { assignee: "deckhand" })!;
    const spawned = appendEvent(db, { taskId: objected.id, actorId: "deckhand", origin: "board", at: AT, payload: WORKER_SPAWNED });
    if (recorded)
      recordPrompt(recordDir, objected.id, spawned, [
        definitionPart("You index tide charts."),
        { part: "authority", text: "\n\n## Authority\n\nAsk before deleting.", source: "profile", profile: "standard" },
        { part: "roster", text: "\n\n## Roster\n\nreef-crab — crab" },
      ]);
    const entry = logDecision(db, objected, "kept the old index", "deckhand", AT, "worker");
    const objection = appendEvent(db, { taskId: objected.id, actorId: HUMAN_WEBUI[0], origin: "webui", at: AT, payload: { kind: "objection_raised", entry_id: entry, comment: "why?", session_id: 0 } });
    return registerTask(db, { type: "review", title: "rca", purpose: "p", completion_criteria: "c", parent_id: objected.id, assignee: "deckhand", opened_on_event_ids: [objection] }, AT, ...HUMAN_WEBUI);
  };
  // 修理子の fixture は前の周期の meta-review を閉じるので、先に作る
  const memoryRepair = judgmentRepairTask(db, AT, { rows: "both" });
  const routingRepair = routingJudgmentRepairTask(db, AT);
  registerMetaReview(db, "memory", AT);
  registerMetaReview(db, "routing", AT);
  const metaReview = (subject: string) => getTask(db, listBoard(db).find((task) => task.meta_review_subject === subject && task.status === "todo")!.id)!;

  const readers: Array<[string, Task]> = [
    ["work", work("ship")],
    ["integration review", integration],
    ["interview root", interview()],
    ["posed interview root", posedRoot],
    ["examinee", interviewExaminee(db, AT)],
    ["audit", poseProbe(db, interview(), probe, "auditor", AT, "worker", POSED_HEAD)],
    ["auditor rca", auditorRcaOn(db, work("objected"), AT)],
    ["recorded self rca", selfRca(true)],
    ["unrecorded self rca", selfRca(false)],
    ["memory_repair", memoryRepair],
    ["routing_repair", routingRepair],
    ["memory meta-review", metaReview("memory")],
    ["routing meta-review", metaReview("routing")],
  ];
  for (const [reader, task] of readers) {
    const verbs = taskVerbSwap(db, task.id);
    const split = verbs.withheld.includes("decompose") ? (verbs.added.includes("pose_probe") && !verbs.probeAccepted ? "pose probe" : "not split") : "split";
    for (const [harness, vocabulary] of Object.entries(VOCABULARIES)) add(`doctrine: ${split}`, `${reader} (${harness}): doctrine`, boardDoctrine(vocabulary, verbs));
    const memory = buildMemoryInjection(db, task, null, "deckhand");
    const material = buildMetaReviewMaterial(db, task.id, declared, Object.values(registry.agents));
    const parts = boardProse({
      db,
      recordDir,
      registry,
      task,
      spawnedEventId: appendEvent(db, { taskId: task.id, actorId: "deckhand", origin: "board", at: AT, payload: WORKER_SPAWNED }),
      definition: { systemPrompt: "", version: "0.0.0" },
      profile: REVIEWER_AUTHORITY_PROFILE,
      doctrine: "",
      allowedDomains: reader === "work" ? ["example.com"] : undefined,
      verbs,
      memory: { section: memory?.section ?? null },
      material: material && { section: material.section },
    });
    for (const part of parts)
      // doctrine は上で adapter の語ごとに描く。profile の Authority は registry の文
      if (!NOT_BOARD_WRITTEN.has(part.part) && part.part !== "doctrine" && !(part.part === "authority" && part.source === "profile"))
        // 材料の JSON の行は記録の値で、盤面の文ではない
        add(PART_KIND[part.part]?.(part, reader) ?? part.part, `${reader}: ${part.part}`, part.text.split("\n").filter((line) => !line.startsWith("{")).join("\n"));
    add("task prompt", `${reader}: task prompt`, taskPrompt(task));
  }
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
  const base = { decision_log: rows, memory_read: [], board_text: [], task: null, skills: null, skills_followed: null };
  const full = { memory_read: [{ id: 3, kind: "knowledge", title: "t", text: "x" }], board_text: ["## Board doctrine"], task: "do it", ...skills, rca_findings: findings, workspace_instructions: "w" };
  const attribution = new ClaudeAttributionClient({ exec });
  const behavior = new ClaudeBehaviorDraftClient({ exec });
  for (const agent_definition of definitions) {
    const objection: AttributionInput = { ...base, entry_id: 7, entry: rows[0]!, actor: "deckhand", steering: ["plan A"], agent_definition };
    const stop: StopAttributionInput = { ...base, human_stop: { reason: "r" }, agent_definition, actions: null };
    for (const [suffix, extra] of [["", {}], [" (full)", full]] as const) {
      const label = `${agent_definition?.authority?.source ?? "no authority"}${suffix}`;
      const actions = { calls: [{ index: 0, tool: "Bash", args: null, failed: true }], decisions: [{ id: 7, position: null, line: "chose plan B" }] };
      await capture(`board call: attribution, ${label}`, () => attribution.judge({ ...objection, ...extra, ...(suffix && { human_stop: { reason: "r" }, written: [] }) }, setting));
      await capture(`board call: stop attribution, ${label}`, () => attribution.judgeStop({ ...stop, ...extra, ...(suffix && { actions }) }, setting));
      await capture(`board call: behavior draft, ${label}`, () => behavior.draft({ ...objection, ...extra, index: suffix ? "## Memory" : null }, setting));
      await capture(`board call: stop behavior draft, ${label}`, () => behavior.draftFromStop({ ...stop, ...extra, index: suffix ? "## Memory" : null }, setting));
    }
  }
  const allocation = new ClaudeAllocationClient({ exec });
  const allocationInput = { verdict: "accepted", findings: "fine", setting: { provider: "anthropic" as const, model: "sonnet", effort: "high", advisor: null, source: { tier: "board" as const, provider: "only" as const } }, tier: "economy", usage: null };
  await capture("board call: allocation review", () => allocation.judge({ ...allocationInput, output_observations: null, actions: null }, setting));
  await capture("board call: allocation review (full)", () =>
    allocation.judge({ ...allocationInput, output_observations: { model_swaps: [], refusals: [], advisor: null }, actions: { advisor_consultations: 1, compactions: 0, commits: 2 } } as never, setting),
  );
  const draft = new ClaudeDraftClient({ db: openDb(":memory:"), exec, candidates: { assignees: ["deckhand", "fugu"], builtIns: ["fugu"], workspaces: ["charts"], icons: {} } });
  await capture("board call: task draft", () => draft.draftTask("fix the parser", "English"));
  await capture("board call: child draft", () => draft.draftTask("fix the parser", "Japanese", { parentTitle: "p", parentPurpose: "p", parentCompletionCriteria: "c", siblingTitles: ["s"], decomposeReason: "r" }));
  await capture("board call: completion draft", () => draft.draftCompletion("shipped it", "English"));
  await capture("board call: issue inspection", () => draft.inspectIssue({ number: 1, title: "t", body: "b", url: "u", comments: [] } as never));
  await capture("board call: translation", () => new ClaudeTranslationClient({ exec }).translate(["a line"], "Japanese"));
}

/** 2つのテストが同じ描画を読む(tempDir は test の中でしか呼べない)。 */
let rendering: Promise<void> | undefined;
const renderAll = () =>
  (rendering ??= (async () => {
    await renderWorkerProse();
    await renderBoardCalls();
    add("roster: human", "roster: human", HUMAN_ROSTER_AGENT.description);
    const stop = { entries: [{ path: "AGENTS.md", version: "1", commit: "c0ffee" }], moves: [] } as unknown as InstructionStop;
    add("instruction_rework: rework", "instruction_rework: rework", instructionReworkText(stop, "keep the guide"));
    add("instruction_rework: reassign", "instruction_rework: reassign", instructionReassignText(stop, { id: "t1", title: "child" }, "- keeper", undefined));
    add("management instructions", "management instructions", MANAGEMENT_MCP_INSTRUCTIONS);
    add("verb response", "verb response: CHILD_TAKES_NO_WORKSPACE", CHILD_TAKES_NO_WORKSPACE);
    add("verb response", "verb response: NO_WORKBENCH", NO_WORKBENCH);
  })());

it("テスト3: 描画した文の和は、盤面の文の部品をすべて1回以上含む", async () => {
  await renderAll();
  expect(PARTS.filter((part) => !rendered.has(part))).toEqual([]);
});

it("テスト2: 盤面の文に出た盤面の語は、出所の定義を運ぶか例外の一覧に載る", async () => {
  await renderAll();
  const leaks = [...variants].flatMap(([variant, text]) => {
    const terms = undefinedTerms(text, TERM_EXCEPTIONS);
    return terms.length === 0 ? [] : [`${variant}: ${terms.join(", ")}`];
  });
  expect(leaks).toEqual([]);
});
