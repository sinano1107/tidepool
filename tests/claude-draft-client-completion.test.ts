import { describe, expect, it } from "vitest";
import { ClaudeDraftClient } from "../src/claude-draft-client.js";
import { openDb } from "../src/db.js";
import { ITEMS_TO_ANSWER } from "../src/task-log.js";
import { boardCallStream, boardCallSystemPrompt, CLI_ENVELOPE_USAGE } from "./fakes.js";

const db = openDb(":memory:");

describe("ClaudeDraftClient.draftCompletion(issue #13 / ADR 0551)", () => {
  it("渡された答える項目を名前と問いでプロンプトに名指し、その欄の部分集合を起草として返す", async () => {
    const items = [
      { item: "proof", question: "What did you run and see?" },
      { item: "gotchas", question: "What surprised you?" },
    ];
    const draft = { conclusion: "sensor mounted and reading", checked: ["read the dashboard", "tugged the bracket"], not_done: ["the night reading"], answers: { proof: "read the dashboard after mounting" } };
    const calls: (string | undefined)[] = [];
    const client = new ClaudeDraftClient({
      now: () => new Date(),
      db,
      exec: async (_command, _args, _env, input) => {
        calls.push(input);
        return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(draft) });
      },
    });

    await expect(
      client.draftCompletion("mounted the sensor on the north wall, used the spare bracket", "English", items),
    ).resolves.toHaveProperty("output", draft);

    for (const field of ["conclusion", "checked", "not_done", "answers"]) expect(calls[0]).toContain(`"${field}" (`);
    for (const { item, question } of items) expect(calls[0]).toContain(`${item}: ${question}`);
    expect(calls[0]).toContain('What was checked always goes in "checked"');
  });

  it("PR 本文の形を渡されると、その形をプロンプトに載せて pr_body も起草し、渡されなければ求めない(ADR 0453 決定6)", async () => {
    const draft = { conclusion: "charted", pr_body: "Charts the reef." };
    const calls: (string | undefined)[] = [];
    const client = new ClaudeDraftClient({
      now: () => new Date(),
      db,
      exec: async (_command, _args, _env, input) => {
        calls.push(input);
        return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(draft) });
      },
    });

    await expect(client.draftCompletion("charted it", "English", ITEMS_TO_ANSWER, "Summary, then evidence.")).resolves.toHaveProperty("output", draft);
    await client.draftCompletion("charted it", "English", ITEMS_TO_ANSWER);

    expect(calls[0]).toContain("in this form:\nSummary, then evidence.");
    expect(calls[1]).not.toContain("pr_body");
  });

  it("CLI 出力が JSON でない場合、draftCompletion は reject する", async () => {
    const client = new ClaudeDraftClient({
      now: () => new Date(),
      db,
      exec: async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: "not actually JSON" }),
    });

    await expect(client.draftCompletion("mounted the sensor", "English", ITEMS_TO_ANSWER)).rejects.toThrow();
  });

  it("プロンプトにフラグメント保存 + 指定言語での散文指示が注入される(issue #46)", async () => {
    const calls: (string | undefined)[] = [];
    const client = new ClaudeDraftClient({
      now: () => new Date(),
      db,
      exec: async (_command, _args, _env, input) => {
        calls.push(input);
        return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ conclusion: "done" }) });
      },
    });

    await client.draftCompletion("mounted the sensor", "Japanese", ITEMS_TO_ANSWER);

    const prompt = calls[0];
    expect(prompt).toContain(
      "Preserve the language of the dump: keep each fragment in the language it was written in — " +
        "English technical terms, quoted error messages, and criteria stay exactly as given. Any " +
        "connective prose you add yourself, write in Japanese.",
    );
  });

  it("用途に依らない盤面の system prompt を --system-prompt で渡す(ADR 0296 決定6)", async () => {
    const calls: string[][] = [];
    const client = new ClaudeDraftClient({
      now: () => new Date(),
      db,
      exec: async (_command, args) => {
        calls.push(args);
        return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ conclusion: "o" }) });
      },
    });

    await client.draftCompletion("mounted the sensor", "English", ITEMS_TO_ANSWER);

    const args = calls[0]!;
    expect(args[args.indexOf("--system-prompt") + 1]).toBe(await boardCallSystemPrompt());
  });
});
