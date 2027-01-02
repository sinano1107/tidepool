import { expect, it, vi } from "vitest";
import { ClaudeConversationTextClient } from "../src/claude-conversation-text-client.js";
import { ClaudeTranslationClient } from "../src/claude-translation-client.js";
import type { ExecFn } from "../src/claude-worker.js";
import type { ConversationTextInput } from "../src/conversation-texts.js";
import type { DisplayLanguage } from "../src/display-language.js";
import { boardCallStream, CLI_ENVELOPE_USAGE, BOARD_CALL_USAGE as USAGE } from "./fakes.js";

// 会話の文を作る client(ADR 0552 決定4・5)。いつ呼ばれ、作った文がどう出るかは tests/conversation-texts.test.ts。

const SETTING = { provider: "anthropic", model: "sonnet", effort: "low" } as const;
const ITEMS = [{ kind: "decision", text: "use low water" }, { kind: "why", text: "the pilots do" }] as const;
const answering = (items: unknown): ExecFn => async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ items }) });
const write = (exec: ExecFn, language: DisplayLanguage = "Japanese", conversationSoFar: string[] = [], items: ConversationTextInput["items"] = ITEMS) => new ClaudeConversationTextClient({ exec }).write({ items, conversationSoFar }, language, SETTING);

it("session の記録と前の文を1回の呼び出しに載せ、文を記録の順に返す。呼び出しは渡された設定で走る", async () => {
  const calls: Array<{ args: string[]; input: string }> = [];
  const answer = await write(async (_command, args, _env, input) => {
    calls.push({ args, input: input! });
    return answering([{ id: 1, text: "水先人がそうしているからです。" }, { id: 0, text: "最低水面を使います。" }])("", [], {});
  }, "Japanese", ["基準は2つあります。"]);

  expect(answer).toMatchObject({ output: ["最低水面を使います。", "水先人がそうしているからです。"], usage: USAGE, setting: SETTING });
  expect(calls).toHaveLength(1);
  expect(JSON.parse(calls[0]!.input)).toEqual({
    conversation_so_far: ["基準は2つあります。"],
    items: [{ id: 0, kind: "decision", text: "use low water" }, { id: 1, kind: "why", text: "the pilots do" }],
  });
  const { args } = calls[0]!;
  expect([args[args.indexOf("--model") + 1], args[args.indexOf("--effort") + 1]]).toEqual(["sonnet", "low"]);
});

it("指示文は表示言語ごとにあり、日本語にだけ、です・ますと訳語の組がある", async () => {
  const promptIn = async (language: DisplayLanguage) => {
    let prompt = "";
    await write(async (_command, args) => {
      prompt = args[args.indexOf("--system-prompt") + 1]!;
      return answering([{ id: 0, text: "a" }, { id: 1, text: "b" }])("", [], {});
    }, language);
    return prompt;
  };
  const [japanese, english] = [await promptIn("Japanese"), await promptIn("English")];

  expect(japanese).toContain("Say the same thing in Japanese.");
  expect(japanese).toContain("です・ます");
  expect(japanese).toContain("workbench = 作業台");
  expect(english).toContain("Say the same thing in plain English.");
  expect(english).not.toMatch(/Japanese|[\u3040-\u30ff\u4e00-\u9fff]/);
  for (const prompt of [japanese, english]) {
    expect(prompt).toContain("Add nothing, drop nothing");
    expect(prompt).toContain("Never open by naming the kind");
    for (const kind of ["fact", "decision", "why", "option", "option_why", "caution", "finding", "handled", "where", "repair_instruction", "conclusion", "checked", "not_done", "line", "broken_premise", "memory_write", "note"]) expect(prompt).toMatch(new RegExp(`\\b${kind} is `));
  }
});

it.each<[string, Array<"finding" | "handled" | "where">, boolean]>([
  ["指摘への答えの理由", ["handled"], true],
  ["答えの理由と、別の指摘の理由", ["handled", "where", "finding", "handled"], true],
  ["指摘のすぐ後の理由だけ", ["finding", "handled", "where", "finding", "handled"], false],
])("理由の指摘が文脈にあると言う1文は、そういう理由を渡す呼び出しにだけ載る: %s(ADR 0432 決定4)", async (_case, kinds, told) => {
  let prompt = "";
  await write(async (_command, args) => {
    prompt = args[args.indexOf("--system-prompt") + 1]!;
    return answering(kinds.map((_, id) => ({ id, text: "a" })))("", [], {});
  }, "Japanese", [], kinds.map((kind) => ({ kind, text: "t" })));

  expect(prompt.includes('is about a finding in "conversation_so_far". The screen shows that finding right above the item, so do not restate it.')).toBe(told);
});

it.each([
  ["欠け", [{ id: 0, text: "a" }]],
  ["重複", [{ id: 0, text: "a" }, { id: 0, text: "b" }]],
  ["知らない id", [{ id: 0, text: "a" }, { id: 7, text: "b" }]],
  ["余り", [{ id: 0, text: "a" }, { id: 1, text: "b" }, { id: 2, text: "c" }]],
  ["空の文", [{ id: 0, text: "a" }, { id: 1, text: " " }]],
])("答えに%sがあれば全部を使わず、走った分の使用量を持って失敗する", async (_, items) => {
  await expect(write(answering(items))).rejects.toMatchObject({ usage: USAGE, setting: SETTING });
});

it("長い session の文を作っている間も、翻訳は待たされない(ADR 0552 決定5)", async () => {
  const exec: ExecFn = (_command, args, _env, input) =>
    args.includes("sonnet") ? new Promise(() => {}) : answering(JSON.parse(input!.slice(input!.indexOf("{"))).items)("", [], {});
  for (let i = 0; i < 3; i++) void write(exec);
  const translated = vi.fn();
  void new ClaudeTranslationClient({ exec }).translate(["a line"], "Japanese").then(translated);

  await vi.waitFor(() => expect(translated).toHaveBeenCalledWith(expect.objectContaining({ texts: ["a line"] })));
});
