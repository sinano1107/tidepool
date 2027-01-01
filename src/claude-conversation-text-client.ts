import { z } from "zod";
import { type BoardCallAnswer, BoardCallUsageError } from "./board-call-usage.js";
import { runClaudeBoardCallJson } from "./claude-board-call-runner.js";
import type { ExecFn } from "./claude-worker.js";
import type { ConversationTextSetting } from "./conversation-text-setting.js";
import type { ConversationTextClient, ConversationTextInput } from "./conversation-texts.js";
import type { SUPPORTED_DISPLAY_LANGUAGES } from "./display-language.js";

/** What differs between the prompts of the display languages: the wording the tests of #5633 settled for Japanese, and its English counterpart. */
const LANGUAGES: Record<(typeof SUPPORTED_DISPLAY_LANGUAGES)[number], { human: string; recorded: string; into: string; text: string; style: string; terms?: string }> = {
  Japanese: {
    human: "a Japanese human",
    recorded: "an English text that the worker recorded",
    into: "Japanese",
    text: "<Japanese>",
    style: "Write it the way a Japanese colleague would type it in chat, not as a translation. Short sentences, plain です・ます. Drop subjects that are obvious.",
    terms:
      "Use these terms: workbench = 作業台, Interview room = 面接室, baseline = 基準, landing = 着地, release = 解放, pickup = 着手, merge = マージ, ref = ref, " +
      "seam = 継ぎ目, repair = 修理, objection = 異議, finding = 指摘.",
  },
  English: {
    human: "a human",
    recorded: "the text of a formal record that the worker wrote",
    into: "plain English",
    text: "<plain English>",
    style: "Write it the way a colleague would type it in chat, not as a report. Short sentences, everyday words. Drop subjects that are obvious.",
  },
};

const systemPrompt = ({ human, recorded, into, text, style, terms }: (typeof LANGUAGES)[keyof typeof LANGUAGES]): string =>
  [
    `You write what a worker says in a chat-style log that ${human} skims on a phone.`,
    `You get JSON items in the order they are shown. Each has an id, a kind and ${recorded}. Say the same thing in ${into}.`,
    `Respond with ONLY {"items":[{"id":<id>,"text":${text}}]}, one per item, ids unchanged.`,
    "Rules:",
    "- Say exactly what the text says. Add nothing, drop nothing, and do not make it surer or less sure. Do not add greetings or reactions.",
    "- Items that follow each other are read one after another. Word them so they read on naturally, but do not add a cause or a link that the texts do not state, and do not merge or reorder items.",
    `- ${style}`,
    "- Kinds: fact is something the worker found out. decision is what it decided, why is its reason, option is something it turned down, option_why is why it turned that down, caution is a warning that goes with the decision. " +
      "finding is a problem it found, handled is why it was handled that way, where is the place that keeps the problem, repair_instruction is what the worker who repairs it is told. " +
      "conclusion is the result, checked is a check it ran, not_done is something unverified or unmet. line is one line it recorded, broken_premise is why what it was told to rely on does not hold, memory_write is what it wrote to memory. " +
      "note is a line it wrote down while working.",
    "- Keep identifiers, file names, numbers, #N and ADR numbers as they are.",
    ...(terms ? [`- ${terms}`] : []),
    '- "conversation_so_far" is what the reader has already read. It is there so that you word the new items to follow it: use the same names for the same things. ' +
      'Never return, correct or repeat it, and never add anything from it to an item. Write only "items".',
  ].join("\n");

/** The answer's shape: the model's reply is untrusted input, and an empty text would blank a message. */
const answerSchema = z.object({ items: z.array(z.object({ id: z.number(), text: z.string().trim().min(1) })) });

/** The real ConversationTextClient: one `claude -p` call for one session. It holds no limit of its own — the board's translations have theirs in
 *  their own client, and `createConversationTexts` runs one call at a time. */
export class ClaudeConversationTextClient implements ConversationTextClient {
  constructor(private readonly options: { exec: ExecFn }) {}

  async write({ items, conversationSoFar }: ConversationTextInput, language: string, setting: ConversationTextSetting): Promise<BoardCallAnswer<string[]>> {
    const { output, ...answer } = await runClaudeBoardCallJson(
      {
        exec: this.options.exec,
        label: "conversation text",
        systemPrompt: systemPrompt(LANGUAGES[language as keyof typeof LANGUAGES]),
        prompt: JSON.stringify({ conversation_so_far: conversationSoFar, items: items.map(({ kind, text }, id) => ({ id, kind, text })) }),
        setting,
        // the setting's effort is the one the texts were compared at, so the model's reasoning stays as that effort leaves it
        reasoning: true,
      },
      answerSchema,
    );
    // ADR 0552 決定4: 欠け・重複・知らない id があれば全部を使わない —— 別の記録の文として出る。ターンは走ったので使用量は持たせる(ADR 0299 決定3)
    const byId = new Map(output.items.map(({ id, text }) => [id, text]));
    if (output.items.length !== items.length || items.some((_, id) => !byId.has(id))) {
      throw new BoardCallUsageError("conversation text answer ids do not match the items sent", setting, answer.usage, answer.model_swaps, answer.refusals);
    }
    return { output: items.map((_, id) => byId.get(id)!), ...answer };
  }
}
