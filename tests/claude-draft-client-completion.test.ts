import { describe, expect, it } from "vitest";
import { ClaudeDraftClient } from "../src/claude-draft-client.js";
import { TREE_CONTEXT_FIELDS } from "../src/completion-records.js";
import { openDb } from "../src/db.js";
import { boardCallStream, boardCallSystemPrompt, CLI_ENVELOPE_USAGE, noUsageReread } from "./fakes.js";

const db = openDb(":memory:");

describe("ClaudeDraftClient.draftCompletion(issue #13 / ADR 0453)", () => {
  it("CLI の JSON エンベロープ内から完了報告と既定の木の文脈の欄の部分集合を組み立てて返す", async () => {
    const draft = {
      completion_report: "sensor mounted and reading",
      tree_context: { verification: "read the dashboard after mounting", known_issues: "spare bracket left in the shed" },
    };
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(draft) }),
    });

    await expect(
      client.draftCompletion("mounted the sensor on the north wall, used the spare bracket", "English"),
    ).resolves.toHaveProperty("output", draft);
  });

  it("プロンプトは既定の木の文脈の欄を名前と書き方で名指す", async () => {
    const calls: (string | undefined)[] = [];
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async (_command, _args, _env, input) => {
        calls.push(input);
        return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ completion_report: "done" }) });
      },
    });

    await client.draftCompletion("mounted the sensor", "English");

    expect(calls[0]).toContain("completion_report");
    for (const { name, guide } of TREE_CONTEXT_FIELDS) expect(calls[0]).toContain(`${name}: ${guide}`);
  });

  it("CLI 出力が JSON でない場合、draftCompletion は reject する", async () => {
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: "not actually JSON" }),
    });

    await expect(client.draftCompletion("mounted the sensor", "English")).rejects.toThrow();
  });

  it("プロンプトにフラグメント保存 + 指定言語での散文指示が注入される(issue #46)", async () => {
    const calls: (string | undefined)[] = [];
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async (_command, _args, _env, input) => {
        calls.push(input);
        return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ completion_report: "done" }) });
      },
    });

    await client.draftCompletion("mounted the sensor", "Japanese");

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
      ...noUsageReread,
      db,
      exec: async (_command, args) => {
        calls.push(args);
        return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ completion_report: "o" }) });
      },
    });

    await client.draftCompletion("mounted the sensor", "English");

    const args = calls[0]!;
    expect(args[args.indexOf("--system-prompt") + 1]).toBe(await boardCallSystemPrompt());
  });
});
