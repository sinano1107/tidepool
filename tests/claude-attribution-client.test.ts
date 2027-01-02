import { expect, it } from "vitest";
import { BOARD_TERMS } from "../src/board-terms.js";
import { ClaudeAttributionClient } from "../src/claude-attribution-client.js";
import { ClaudeBehaviorDraftClient } from "../src/claude-behavior-draft-client.js";
import {
  type AttributionInput,
  attributionInputFields,
  type BehaviorDraftInput,
  type StopAttributionInput,
  type StopBehaviorDraftInput,
  stopAttributionInputFields,
} from "../src/retrospective.js";
import { answerExec, boardCallStream, boardCallSystemPrompt, CLI_ENVELOPE_USAGE } from "./fakes.js";

const input: AttributionInput = {
  entry_id: 7,
  entry: { id: 7, line: "chose plan B" },
  actor: "deckhand",
  steering: ["plan A was the agreed plan"],
  notes: [], commits: null, task_log: [{ id: 7, line: "chose plan B" }, { id: 8, line: "completion report: shipped plan B" }],
  memory_read: [],
  agent_definition: null,
  board_text: [],
  task: null,
  skills: null,
  skills_followed: null,
};

const judgment = { cause: "requirement_change", evidence: "plan A was agreed after the fact" };

const stopInput: StopAttributionInput = {
  human_stop: { reason: "plan A was agreed after the fact" },
  notes: [], commits: null, task_log: input.task_log,
  memory_read: [],
  agent_definition: null,
  board_text: [],
  task: null,
  skills: null,
  skills_followed: null,
  actions: null,
};

/** 省略可能な欄まで値を持つ入力 —— 入力の型の欄ごとの record の文がすべて出る(ADR 0432 決定4)。 */
const rcaFindings: NonNullable<AttributionInput["rca_findings"]> = [
  { review: "self", task_id: "r1", actor: "deckhand", entries: [{ id: 10, line: "no_act: entries 7 — misread the plan" }] },
  { review: "auditor", task_id: "r2", entries: [{ id: 11, line: "no_act: entries 7 — plan A was not written down" }] },
];
/** Claude と Codex の行、位置と本文の null を1つずつ持つ従った skill —— 行の文が全部出る。 */
const fullSkills = {
  skills: { workspace: [], host: ["a"] },
  skills_followed: [
    { name: "a", position: null, tool: "Skill", args: "a", text: null },
    { name: "a", position: 2, tool: "command_execution", args: "cat .agents/skills/a/SKILL.md", text: "x" },
  ],
} satisfies Partial<AttributionInput>;
const workspaceInstructions = "## Workspace instructions (AGENTS.md)\n\nFollow the workspace guide.";
const fullInput: AttributionInput = { ...input, ...fullSkills, human_stop: { reason: "r" }, written: [], rca_findings: rcaFindings, workspace_instructions: workspaceInstructions };
const fullStopInput: StopAttributionInput = { ...stopInput, ...fullSkills, rca_findings: rcaFindings, workspace_instructions: workspaceInstructions };

it("judge は表の行の model / effort をピン留めし、空のツール面・1ターン・advisor 無しの Board call で JSON 判定を返す", async () => {
  const calls: { args: string[]; env: NodeJS.ProcessEnv; input?: string }[] = [];
  const client = new ClaudeAttributionClient({
    exec: answerExec(async (_command, args, env, input) => {
      calls.push({ args, env, input });
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: `\`\`\`json\n${JSON.stringify(judgment)}\n\`\`\`` });
    }),
  });

  await expect(client.judge(input, { provider: "anthropic", model: "fable", effort: "high" })).resolves.toHaveProperty("output", judgment);

  const { args, env, input: prompt } = calls[0]!;
  const argLine = args.join(" ");
  expect(argLine).toContain("--model fable");
  expect(argLine).toContain("--effort high");
  expect(argLine).toContain("--max-turns 1");
  expect(args[args.indexOf("--tools") + 1]).toBe("");
  // ADR 0303 決定1: host / repo の設定の層を1つも読まない
  expect(args).toContain("--safe-mode");
  expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
  expect(env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe("1");
  // the input rides in the prompt — the objected entry, its steering, the log
  expect(prompt).toContain("chose plan B");
  expect(prompt).toContain("plan A was the agreed plan");
});

it("帰責の判定は、用途に依らない盤面の system prompt を --system-prompt で渡す(ADR 0296 決定6)", async () => {
  const calls: { args: string[]; env: NodeJS.ProcessEnv; input?: string }[] = [];
  const client = new ClaudeAttributionClient({
    exec: async (_command, args, env, input) => {
      calls.push({ args, env, input });
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: `\`\`\`json\n${JSON.stringify(judgment)}\n\`\`\`` });
    },
  });

  await expect(client.judge(input, { provider: "anthropic", model: "fable", effort: "high" })).resolves.toHaveProperty("output", judgment);

  const { args } = calls[0]!;
  expect(args[args.indexOf("--system-prompt") + 1]).toBe(await boardCallSystemPrompt());
});

it("語彙の外の cause や JSON でない応答は reject する(未検証の model 出力を events に載せない)", async () => {
  const outOfVocabulary = new ClaudeAttributionClient({
    exec: async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ cause: "laziness", evidence: "e" }) }),
  });
  await expect(outOfVocabulary.judge(input, { provider: "anthropic", model: "fable", effort: "high" })).rejects.toThrow();

  const prose = new ClaudeAttributionClient({
    exec: async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: "looks like a preference to me" }),
  });
  await expect(prose.judge(input, { provider: "anthropic", model: "fable", effort: "high" })).rejects.toThrow();
});

it("prompt は cause の memory と、wrong_memory_entries を読んだ記憶から名指すことを言い、判定は wrong_memory_entries を運ぶ(ADR 0166 決定3)", async () => {
  const prompts: string[] = [];
  const memory = { cause: "memory", evidence: "followed the squash note", wrong_memory_entries: [3] };
  const client = new ClaudeAttributionClient({
    exec: async (_command, _args, _env, input) => {
      prompts.push(input!);
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(memory) });
    },
  });

  await expect(
    client.judge({ ...input, memory_read: [{ id: 3, kind: "behavior", title: "Squash", text: "Squash before merge." }] }, { provider: "anthropic", model: "fable", effort: "high" }),
  ).resolves.toHaveProperty("output", memory);

  expect(prompts[0]).toContain("memory is when a memory entry the worker read before the decision, and followed, was itself wrong");
  expect(prompts[0]).toContain('"wrong_memory_entries"');
  expect(prompts[0]).toContain("Squash before merge.");
});

it("prompt は evidence を英語で書かせる —— 記録に残る欄の言語を入力や設定に動かさせない(ADR 0303 決定3)", async () => {
  const prompts: string[] = [];
  const client = new ClaudeAttributionClient({
    exec: async (_command, _args, _env, input) => {
      prompts.push(input!);
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(judgment) });
    },
  });

  await client.judge(input, { provider: "anthropic", model: "fable", effort: "high" });

  expect(prompts[0]).toContain('"evidence" (string — the concrete observations your judgment rests on, in English)');
});

it.each(["judge", "judgeStop"] as const)("%s: memory 以外の判定が wrong_memory_entries を null で返しても判定は失われず、wrong_memory_entries の無い判定として届く", async (method) => {
  const client = new ClaudeAttributionClient({
    exec: async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ ...judgment, wrong_memory_entries: null }) }),
  });

  const answer = method === "judge" ? client.judge(input, { provider: "anthropic", model: "fable", effort: "high" }) : client.judgeStop(stopInput, { provider: "anthropic", model: "fable", effort: "high" });
  await expect(answer).resolves.toHaveProperty("output", judgment);
});

it.each(["judge", "judgeStop"] as const)("%s: memory 以外の判定の空の wrong_memory_entries は schema をそのまま通る", async (method) => {
  const client = new ClaudeAttributionClient({
    exec: async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ ...judgment, wrong_memory_entries: [] }) }),
  });

  const answer = method === "judge" ? client.judge(input, { provider: "anthropic", model: "fable", effort: "high" }) : client.judgeStop(stopInput, { provider: "anthropic", model: "fable", effort: "high" });
  await expect(answer).resolves.toHaveProperty("output", { ...judgment, wrong_memory_entries: [] });
});

it("prompt は environment を worker の外側の事情として判断の妥当性で線を引き、escalate せず迂回・推測したなら capability と言う(ADR 0213 決定1・2)", async () => {
  const prompts: string[] = [];
  const client = new ClaudeAttributionClient({
    exec: async (_command, _args, _env, input) => {
      prompts.push(input!);
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(judgment) });
    },
  });

  await client.judge(input, { provider: "anthropic", model: "fable", effort: "high" });

  expect(prompts[0]).toContain(
    "environment is the worker's surroundings — board tooling, network or sandbox trouble, or an upstream change — when the worker's judgment was sound given what it had",
  );
  expect(prompts[0]).toContain("working around or guessing past such trouble instead of escalating is capability");
});

it.each(["agent_definition", "workspace_document"])("cause %s の判定は語彙の内側として届く(ADR 0291 決定1・3)", async (cause) => {
  const client = new ClaudeAttributionClient({
    exec: async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ cause, evidence: "e" }) }),
  });

  await expect(client.judge(input, { provider: "anthropic", model: "fable", effort: "high" })).resolves.toHaveProperty("output", { cause, evidence: "e" });
});

it("prompt は agent_definition と workspace_document を説明し、盤面の文に従った結果は environment、文書は記録かメモが引いたときだけと言う(ADR 0291 決定1〜4 / ADR 0314 決定4・5)", async () => {
  const prompts: string[] = [];
  const client = new ClaudeAttributionClient({
    exec: async (_command, _args, _env, input) => {
      prompts.push(input!);
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(judgment) });
    },
  });

  // ADR 0432 決定4: 値に依る文はその値を持つ入力にだけ出る —— 組み込みで Authority も Roster も無い当時版で言う
  const builtin: AttributionInput = { ...input, agent_definition: { registry_commit: "c", builtin: true, body: "b", authority: null, roster: null } };
  await client.judge(builtin, { provider: "anthropic", model: "fable", effort: "high" });

  const prompt = prompts[0]!;
  // ADR 0324 決定3: roster / Authority は agent_definition の入れ子の文で定義し、authority.source は3値とも書く
  expect(prompt).toContain(`agent_definition is when ${attributionInputFields(builtin).agent_definition} was itself wrong`);
  expect(prompt).toContain("the worker's agent definition as it stood then (agent_definition: its body, authority and roster as given at its spawn — ");
  expect(prompt).toContain(
    `authority (the Authority section. ${BOARD_TERMS.authority.definition}; null when the worker was given none)`,
  );
  expect(prompt).toContain(
    `roster (the Roster section. ${BOARD_TERMS.roster.definition}; null when the worker was given none)`,
  );
  expect(prompt).toContain(
    "authority.source (where that text came from: profile when it is a registry authority profile, reviewer when it is the board's own fixed reviewer Authority, repair when it is the board's own notice for a memory or routing repair task)",
  );
  expect(prompt).toContain("workspace_document is when a document placed in the task's workspace (AGENTS.md, a README) was itself wrong");
  expect(prompt).toContain("only when the task log or a note cites that document");
  expect(prompt).toContain(
    "following the board's own text the worker was given (board_text: the board's doctrine, protocol and any further section it was given, as given at its spawn) as written is environment, while misreading that text is capability",
  );
  expect(prompt).not.toContain("Interview root");
});

it("prompt treats human_stop as the human's account, preserves unanswered reasons and excludes no-longer-needed as a cause", async () => {
  const prompts: string[] = [];
  const client = new ClaudeAttributionClient({
    exec: async (_command, _args, _env, input) => {
      prompts.push(input!);
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(judgment) });
    },
  });

  await client.judge({ ...input, human_stop: { reason: "not yet answered" } }, { provider: "anthropic", model: "fable", effort: "high" });

  expect(prompts[0]).toContain("the human's account of why they stopped the session");
  expect(prompts[0]).toContain("a reason saying the work is no longer needed is not a cause of the objection");
  expect(prompts[0]).toContain("leave an unanswered reason unanswered");
  expect(prompts[0]).toContain('"human_stop": {\n    "reason": "not yet answered"\n  }');
});

it("停止の帰責の prompt は理由を人間の証言と名乗らせ、要らなくなった理由は requirement_change、行動列だけにある挙動は証拠と言い、停止用の入力を描く(ADR 0310 決定2)", async () => {
  const prompts: string[] = [];
  const client = new ClaudeAttributionClient({
    exec: async (_command, _args, _env, input) => {
      prompts.push(input!);
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(judgment) });
    },
  });
  const stop: StopAttributionInput = {
    human_stop: { reason: "deleting files outside the workspace" },
    notes: [], commits: null, task_log: [{ id: 7, line: "chose plan B" }],
    memory_read: [],
    agent_definition: null,
    board_text: [],
    task: null,
    skills: null,
    skills_followed: null,
    actions: { calls: [{ index: 0, tool: "Bash", args: "rm -rf ../other", failed: false }], decisions: [{ id: 7, position: 1 }], notes: [] },
  };

  await expect(client.judgeStop(stop, { provider: "anthropic", model: "fable", effort: "high" })).resolves.toHaveProperty("output", judgment);

  expect(prompts[0]).toContain("human_stop.reason is the human's testimony");
  expect(prompts[0]).toContain("A reason saying the work is no longer needed, or that what was wanted from this task alone changed, is requirement_change");
  // ADR 0551: 記録に無いことを、規則を破った証拠に読ませない
  expect(prompts[0]).toContain("a stopped session usually has little or none, and that is no sign of a shortfall: judge what the worker did from its notes and its actions.");
  expect(prompts[0]).not.toContain("seldom logs");
  expect(prompts[0]).toContain("memory is when a memory entry the worker read before the stop, and followed, was itself wrong");
  expect(prompts[0]).not.toContain("objected");
  expect(prompts[0]).toContain('"evidence" (string — the concrete observations your judgment rests on, in English)');
  expect(prompts[0]).toContain("deleting files outside the workspace");
  expect(prompts[0]).toContain('"args": "rm -rf ../other"');
});

it("停止と異議の帰責の prompt は task を spawn で渡した文面と説明し、capability などをそれに照らし、頼まれたとおりの行動を落ち度と読まない(ADR 0320 決定3)", async () => {
  const prompts: string[] = [];
  const client = new ClaudeAttributionClient({
    exec: async (_command, _args, _env, input) => {
      prompts.push(input!);
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(judgment) });
    },
  });
  const task = "First call get_current_task for task t, then complete this task: wait for the signal\n\nPurpose: wait\nCompletion criteria: the signal file exists";
  const setting = { provider: "anthropic", model: "fable", effort: "high" } as const;

  await client.judge({ ...input, task }, setting);
  await client.judgeStop(stopInput, setting);

  for (const prompt of prompts) {
    expect(prompt).toContain(
      "task is the task text the worker was given at its spawn (title, purpose and completion criteria; excluding board-authored context); judge " +
        "capability, task_ambiguity and missing_information against it, and conduct the task asked for is not a shortfall; ",
    );
  }
  expect(prompts[0]).toContain(JSON.stringify(task));
  expect(prompts[1]).toContain('"task": null');
});

it("停止と異議の帰責の prompt は、skills_followed の skill に文面どおり従った外れを skills.host なら environment・skills.workspace なら workspace_document と読み、読み違えを capability と読む(ADR 0325 決定3)", async () => {
  const prompts: string[] = [];
  const client = new ClaudeAttributionClient({
    exec: async (_command, _args, _env, input) => {
      prompts.push(input!);
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(judgment) });
    },
  });
  const setting = { provider: "anthropic", model: "fable", effort: "high" } as const;

  await client.judge(input, setting);
  await client.judgeStop(stopInput, setting);

  for (const prompt of prompts) {
    expect(prompt).toContain(
      "following a skill in skills_followed as written is environment when its name is in skills.host and workspace_document when it is in skills.workspace, " +
        "while misreading the skill's text is capability",
    );
  }
  // 位置不明の読み方は異議の判事の prompt が持ち(下の表)、欄の文は null の意味だけを言う(ADR 0324 決定2)
  expect(attributionInputFields(fullInput).skills_followed).not.toContain("yourself");
});

/** 停止と異議の判事・Behavior の起草(異議と停止)の4つの prompt。 */
async function skillPrompts(objection: AttributionInput = input, stop: StopAttributionInput = stopInput): Promise<string[]> {
  const prompts: string[] = [];
  const exec = (result: unknown) => async (_command: string, _args: string[], _env: NodeJS.ProcessEnv, input?: string) => {
    prompts.push(input!);
    return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(result) });
  };
  const judge = new ClaudeAttributionClient({ exec: exec(judgment) });
  const drafter = new ClaudeBehaviorDraftClient({ exec: exec({ path: "p", title: "t", text: "x", addressee: "all" }) });
  const setting = { provider: "anthropic", model: "fable", effort: "high" } as const;
  await judge.judge(objection, setting);
  await judge.judgeStop(stop, setting);
  await drafter.draft({ ...objection, index: null }, setting);
  await drafter.draftFromStop({ ...stop, index: null }, setting);
  return prompts;
}

it("停止と異議の判事・Behavior の起草の prompt は、従った skill の行の出所の行動(tool / args)を説明し、届いた文が skill の文面とは限らないと言う(ADR 0340 決定1・2)", async () => {
  // ADR 0432 決定4: Claude の行と Codex の行の文は、その行を持つ入力に出る
  const prompts = await skillPrompts({ ...input, ...fullSkills }, { ...stopInput, ...fullSkills });

  expect(prompts).toHaveLength(4);
  for (const prompt of prompts) {
    expect(prompt).toContain(
      "tool (the tool of the call it came from: Skill when the worker's CLI supplied the skill, command_execution when the worker ran a command naming the skill's file), " +
        "args (that call's extracted argument: the skill's name for Skill, the command for command_execution)",
    );
    expect(prompt).toContain(
      "text (the text that reached the worker in that call: what its CLI supplied (a short notice when the skill was already loaded), or the " +
        "output of the worker's own command — the whole skill, a part, or a transformation of it — so not necessarily the skill's own text;",
    );
  }
  for (const [prompt, followed] of [
    [prompts[0]!, "the skills the worker used before the objected entry"],
    [prompts[1]!, "the skills the worker used in the session"],
  ]) {
    expect(prompt).toContain(`a followed skill row carries the text that reached the worker when it used the skill — ${followed}`);
  }
});

it("帰責の prompt の skill の節は、capability を文面の読み違えにだけ結び、加工した読みに結ぶ規則を持たない(ADR 0340 決定3)", async () => {
  const [objection, stop] = await skillPrompts();

  for (const prompt of [objection!, stop!]) {
    const start = prompt.indexOf("a followed skill row carries ");
    const clause = prompt.slice(start, prompt.indexOf("judge from the rest", start));
    expect(clause.match(/capability/g)).toEqual(["capability"]);
    expect(clause).toContain("while misreading the skill's text is capability");
  }
});

it("skill の欄の文は盤面の語(harness・transcript)を定義なしに使わない(ADR 0324 決定3)", () => {
  for (const sentence of [attributionInputFields(fullInput).skills, attributionInputFields(fullInput).skills_followed, stopAttributionInputFields(fullStopInput).skills_followed]) {
    expect(sentence).not.toMatch(/harness|transcript/);
  }
});

it("停止と異議の帰責の prompt は 行の id と rca_findings の review / actor を説明し、異議だけが裁く行の actor を説明する(ADR 0322 決定5 / 追記、#2675)", async () => {
  const prompts: string[] = [];
  const client = new ClaudeAttributionClient({
    exec: async (_command, _args, _env, input) => {
      prompts.push(input!);
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(judgment) });
    },
  });
  const setting = { provider: "anthropic", model: "fable", effort: "high" } as const;

  await client.judge(fullInput, setting);
  await client.judgeStop(fullStopInput, setting);

  for (const prompt of prompts) {
    expect(prompt).toContain("Each row's id is the board's entry id: text naming entry 3 means the row whose id is 3, while memory entry 3 names a memory entry, not a row. A row's line is one entry of the decision log as its author or the board wrote it.");
    expect(prompt).toContain("review is self when the review was assigned to the worker who made the decisions under review — its own account of why it decided, and actor names that worker");
    expect(prompt).toContain("or auditor when it was assigned not to that worker but to the board's reviewer role — an outside account; entries are");
    // ADR 0432 決定4: auditor の所見は actor を持たないので、その null を説明する文も無い
    expect(prompt).not.toContain("(actor is null)");
  }
  expect(prompts[0]).toContain("The top-level actor is who wrote the objected entry");
  expect(prompts[1]).not.toContain("The top-level actor is who wrote the objected entry");
  expect(prompts[1]).toContain("actions.decisions places the decisions, findings and answers to findings of task_log in that sequence");
});

it.each([
  ["judge", attributionInputFields(fullInput)],
  ["judgeStop", stopAttributionInputFields(fullStopInput)],
] as const)("%s: prompt は入力の型の欄ごとに record の文を含む(ADR 0324 決定1)", async (method, record) => {
  const prompts: string[] = [];
  const client = new ClaudeAttributionClient({
    exec: async (_command, _args, _env, input) => {
      prompts.push(input!);
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(judgment) });
    },
  });
  const setting = { provider: "anthropic", model: "fable", effort: "high" } as const;

  await (method === "judge" ? client.judge(fullInput, setting) : client.judgeStop(fullStopInput, setting));

  for (const sentence of Object.values(record)) expect(prompts[0]).toContain(sentence);
});

type Variant = Partial<AttributionInput & StopAttributionInput & { index: string | null }>;
type PromptName = "judge" | "judgeStop" | "draft" | "draftFromStop";

/** 4本の prompt の文(末尾の JSON の入力を除く —— 入力の値の文字列に釘が当たらないように)。異議と停止の入力に同じ値を重ねる。 */
async function proses(variant: Variant): Promise<Record<PromptName, string>> {
  const prompts: string[] = [];
  const exec = (result: unknown) => async (_command: string, _args: string[], _env: NodeJS.ProcessEnv, input?: string) => {
    prompts.push(input!.slice(0, input!.indexOf("\n\nInput:")));
    return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(result) });
  };
  const judge = new ClaudeAttributionClient({ exec: exec(judgment) });
  const drafter = new ClaudeBehaviorDraftClient({ exec: exec({ path: "p", title: "t", text: "x", addressee: "all" }) });
  const setting = { provider: "anthropic", model: "fable", effort: "high" } as const;
  await judge.judge({ ...input, ...variant } as AttributionInput, setting);
  await judge.judgeStop({ ...stopInput, ...variant } as StopAttributionInput, setting);
  // 起草は判事の入力からメモと commit を除いて受ける(ADR 0551 決定5)
  const forDrafter = <I extends AttributionInput | StopAttributionInput>({ notes: _, commits: __, ...rest }: I) => rest;
  await drafter.draft({ ...forDrafter({ ...input, ...variant } as AttributionInput), index: "- a/ — b", ...("index" in variant && { index: variant.index }) } as BehaviorDraftInput, setting);
  await drafter.draftFromStop({ ...forDrafter({ ...stopInput, ...variant } as StopAttributionInput), index: "- a/ — b", ...("index" in variant && { index: variant.index }) } as StopBehaviorDraftInput, setting);
  const [judgeProse, judgeStopProse, draftProse, draftFromStopProse] = prompts as [string, string, string, string];
  return { judge: judgeProse, judgeStop: judgeStopProse, draft: draftProse, draftFromStop: draftFromStopProse };
}

const OBJECTION: PromptName[] = ["judge", "draft"];
const STOP: PromptName[] = ["judgeStop", "draftFromStop"];
const JUDGES: PromptName[] = ["judge", "judgeStop"];
const DRAFTS: PromptName[] = ["draft", "draftFromStop"];
const ALL: PromptName[] = ["judge", "judgeStop", "draft", "draftFromStop"];

const definition = (patch: Partial<NonNullable<AttributionInput["agent_definition"]>>): Variant => ({
  agent_definition: { registry_commit: "c", builtin: false, body: "b", authority: { source: "profile", profile: "p", text: "a" }, roster: "r", ...patch },
});
const followed = (...rows: Array<Partial<NonNullable<AttributionInput["skills_followed"]>[number]>>): Variant => ({
  skills: { workspace: [], host: ["a"] },
  skills_followed: rows.map((row) => ({ name: "a", position: 2, tool: "Skill", args: "a", text: "x", ...row })),
});
const skillRow = { tool: "Skill", args: "a" };
const commandRow = { tool: "command_execution", args: "cat .agents/skills/a/SKILL.md" };
const typedDecision = { id: 7, decision: "Kept the old tokenizer.", why: "The tests rely on it." };
const actions = (position: number | null): Variant => ({ actions: { calls: [], decisions: [{ id: 7, position }], notes: [] } });

// ADR 0432 決定4: 一部の入力にしか要らない説明は、入力がその値を持つときだけ出る —— 値を持つ入力と持たない入力の対で言う
it.each<[string, string, Variant, Variant, PromptName[]]>([
  ["written", "When the input carries written, the objected entry is a memory write the worker applied directly", { written: [] }, {}, OBJECTION],
  ["human_stop", "When present, human_stop is the human's account of why they stopped the session", { human_stop: { reason: "r" } }, {}, OBJECTION],
  ["workspace_instructions", "the verbatim workspace-authored instruction section the worker received at spawn (workspace_instructions) as evidence about that session", { workspace_instructions: workspaceInstructions }, {}, ALL],
  ["rca_findings", "When the input carries rca_findings, ", { rca_findings: rcaFindings }, {}, ALL],
  ["rca_findings", "rca_findings holds one object per root-cause review", { rca_findings: rcaFindings }, {}, ALL],
  ["auditor の所見", "auditor when it was assigned not to that worker but to the board's reviewer role — an outside account", { rca_findings: rcaFindings }, { rca_findings: [rcaFindings[0]!] }, ALL],
  ["self の所見", "self when the review was assigned to the worker who made the decisions under review — its own account of why it decided, and actor names that worker", { rca_findings: rcaFindings }, { rca_findings: [rcaFindings[1]!] }, ALL],
  ["task の null", "task is null when the session's record could not be read: judge from the rest; ", { task: null }, { task: "t" }, JUDGES],
  ["task の null", "excluding board-authored context); null when not recorded)", { task: null }, { task: "t" }, DRAFTS],
  ["agent_definition の null", "; never answer agent_definition when agent_definition is null", { agent_definition: null }, definition({}), JUDGES],
  ["agent_definition の null", "authority.text (the section as the worker was given it)) (null when not recorded)", { agent_definition: null }, definition({}), DRAFTS],
  ...(
    [
      ["builtin", definition({ builtin: true })],
      ["authority.source reviewer", definition({ authority: { source: "reviewer", text: "a" } })],
      ["authority.source repair", definition({ authority: { source: "repair", text: "a" } })],
    ] as const
  ).map(
    ([name, held]) =>
      [
        `${name} の board code`,
        "; but when agent_definition.builtin is true the body is board code, and when agent_definition.authority.source is reviewer " +
          "or repair rather than profile, that Authority is board code: that is environment; ",
        held,
        definition({}),
        JUDGES,
      ] as [string, string, Variant, Variant, PromptName[]],
  ),
  [
    "authority の null",
    `authority (the Authority section. ${BOARD_TERMS.authority.definition}; null when the worker was given none)`,
    definition({ authority: null }),
    definition({}),
    ALL,
  ],
  [
    "roster の null",
    `roster (the Roster section. ${BOARD_TERMS.roster.definition}; null when the worker was given none)`,
    definition({ roster: null }),
    definition({}),
    ALL,
  ],
  ["authority.profile", "authority.profile (the registry authority profile's name, only when source is profile)", definition({}), definition({ authority: { source: "reviewer", text: "a" } }), ALL],
  ["skills の null", "; skills and skills_followed are null when the session's record could not be read: judge from the rest", { skills: null, skills_followed: null }, followed(), JUDGES],
  ["skills の null", " (both null when not recorded)", { skills: null, skills_followed: null }, followed(), DRAFTS],
  // 位置不明の読み方は異議の判事の prompt が持つ(ADR 0324 決定2)
  [
    "skills_followed の position の null",
    "When skills_followed positions are null, the objected entry could not be placed among the session's tool calls: read the skills' order against the notes and the log yourself.",
    followed({ position: null }),
    followed({}),
    ["judge"],
  ],
  [
    "skills_followed の position の null",
    "its index among the session's tool calls; null when the objected entry could not be placed among them, and the list then holds every skill the session used",
    followed({ position: null }),
    followed({}),
    OBJECTION,
  ],
  // Harness ごとの文は行の tool の値で選ぶ —— Skill だけの入力に Codex の文は出ず、逆も同じ
  ...["Skill when the worker's CLI supplied the skill", "the skill's name for Skill", "what its CLI supplied (a short notice when the skill was already loaded)"].map(
    (sentence) => ["Skill の行", sentence, followed(skillRow), followed(commandRow), ALL] as [string, string, Variant, Variant, PromptName[]],
  ),
  ...[
    "command_execution when the worker ran a command naming the skill's file",
    "the command for command_execution",
    "the output of the worker's own command — the whole skill, a part, or a transformation of it",
  ].map((sentence) => ["command_execution の行", sentence, followed(commandRow), followed(skillRow), ALL] as [string, string, Variant, Variant, PromptName[]]),
  // 本文が null になる2つ目の理由(固定版 2.1.286 の実測: subagent の呼び出しの本文は親の session の記録に届かない)
  [
    "skills_followed の text の null",
    "; null when the session's record could not be read, or when a subagent invoked the skill — that text never reaches the session's record",
    followed({ text: null }),
    followed({}),
    ALL,
  ],
  ["memory_read の空", "; never answer memory when memory_read is empty", { memory_read: [] }, { memory_read: [{ id: 3, kind: "behavior", title: "t", text: "x" }] }, JUDGES],
  ["actions の null", " actions is null when the session's action sequence could not be read: judge from the rest.", { actions: null }, actions(0), ["judgeStop"]],
  ["actions の null", "; actions is null when the sequence could not be read", { actions: null }, actions(0), ["draftFromStop"]],
  ["actions.decisions の position の null", "position (the number of calls before it; null = not placed)", actions(null), actions(0), STOP],
  // メモを指さない記録には、決めた後に読んだものも届く(ADR 0551 帰結)。起草はメモを受け取らないので、メモの語で言わない
  ["memory_read の範囲", "read before the decision, or in its whole session, also after the decision, when the objected entry names no note of its session (memory_read)", { entry: typedDecision }, {}, ["judge"]],
  ["memory_read の範囲", "read before the decision, or in its whole session, also after the decision, when the objected entry has no recorded time of decision (memory_read)", { entry: typedDecision }, {}, ["draft"]],
  ["actions.decisions の位置", "; a decision, finding or answer to a finding that names no note of its session is placed after the last call, which does not mean that it was decided at the end", { ...actions(0), task_log: [typedDecision] }, actions(0), ["judgeStop"]],
  ["actions.decisions の位置", "; a decision, finding or answer to a finding that has no recorded time of decision is placed after the last call, which does not mean that it was decided at the end", { ...actions(0), task_log: [typedDecision] }, actions(0), ["draftFromStop"]],
  ["commits の null", "; null when the board has not taken the session's work yet, left work of it off the task branch, or could not read the commits", { commits: null }, { commits: [] }, JUDGES],
  ["index", "; place it under an existing branch of the index when one fits", { index: "- a/ — b" }, { index: null }, DRAFTS],
  ["index の null", " (null when it could see none)", { index: null }, { index: "- a/ — b" }, DRAFTS],
])("%s の説明は、入力がその値を持つときだけ prompt に出る(ADR 0432 決定4、#3937)", async (_name, sentence, withValue, without, names) => {
  const [held, unheld] = [await proses(withValue), await proses(without)];
  for (const name of names) {
    expect(held[name]).toContain(sentence);
    expect(unheld[name]).not.toContain(sentence);
  }
});

it("一番上の actor の定義の文は、actor が人間でない入力にも出る(ADR 0432 決定4、#3937)", async () => {
  const prompts = await proses({ actor: "deckhand" });

  for (const name of OBJECTION) expect(prompts[name]).toContain("The top-level actor is who wrote the objected entry.");
});
