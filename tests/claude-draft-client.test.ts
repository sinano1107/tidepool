import { describe, expect, it } from "vitest";
import { ClaudeDraftClient } from "../src/claude-draft-client.js";
import { CliAuthError, quarantineCliAuthForProvider, RowRefusalError } from "../src/cli-auth.js";
import { TREE_CONTEXT_FIELDS } from "../src/completion-records.js";
import { type Db, openDb } from "../src/db.js";
import { applyExecutionSettingsChange } from "../src/execution-setting.js";
import { type ProviderUsageWindow, reportProviderUsage } from "../src/throttle.js";
import { answerExec, boardCallStream, boardCallSystemPrompt, CLI_ENVELOPE_USAGE, noUsageReread } from "./fakes.js";

const db = openDb(":memory:");
const NOW = new Date("2026-10-02T00:00:00Z");

describe("ClaudeDraftClient", () => {
  it("draftTask は CLI の JSON エンベロープ内から TaskDraft を組み立てて返す", async () => {
    const draftJson = JSON.stringify({
      title: "set up the greenhouse sensor",
      purpose: "know soil moisture without walking out",
      completion_criteria: "dashboard shows a live moisture reading",
      assignee: "reef-crab",
      workspace: "tidepool",
      risk_flag: false,
    });
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: draftJson }),
    });

    await expect(
      client.draftTask("set up the greenhouse sensor, sloppy is fine here", "English"),
    ).resolves.toHaveProperty("output", {
      title: "set up the greenhouse sensor",
      purpose: "know soil moisture without walking out",
      completion_criteria: "dashboard shows a live moisture reading",
      assignee: "reef-crab",
      workspace: "tidepool",
      risk_flag: false,
    });
  });

  it("コードフェンスや前後の散文に包まれていても JSON を抽出する(issue #25 の「安全に抽出」要件)", async () => {
    const draftJson = JSON.stringify({
      title: "set up the greenhouse sensor",
      purpose: "know soil moisture without walking out",
      completion_criteria: "dashboard shows a live moisture reading",
    });
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async () =>
        boardCallStream({
          ...CLI_ENVELOPE_USAGE,
          result: `Sure! Here's the draft:\n\n\`\`\`json\n${draftJson}\n\`\`\`\n\nLet me know if you'd like changes.`,
        }),
    });

    await expect(client.draftTask("set up the greenhouse sensor", "English")).resolves.toHaveProperty("output", {
      title: "set up the greenhouse sensor",
      purpose: "know soil moisture without walking out",
      completion_criteria: "dashboard shows a live moisture reading",
    });
  });

  it("CLI 出力が JSON でない場合、draftTask は reject する(#12 の 503 フォールバック契約を守る)", async () => {
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: "sure, here's your task: not actually JSON" }),
    });

    await expect(client.draftTask("set up the greenhouse sensor", "English")).rejects.toThrow();
  });

  it("エンベロープに result フィールド(文字列)が無い場合、draftTask は reject する", async () => {
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: 123 }),
    });

    await expect(client.draftTask("set up the greenhouse sensor", "English")).rejects.toThrow();
  });

  it("CLI が is_error と共に返した result は、全 one-shot 呼び出し元へ診断として運ぶ(issue #306)", async () => {
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async () =>
        boardCallStream({
          is_error: true,
          terminal_reason: "api_error",
          result: "Failed to authenticate: OAuth session expired and could not be refreshed",
        }),
    });

    const expected = "Failed to authenticate: OAuth session expired and could not be refreshed";
    await expect(client.draftTask("dump", "English")).rejects.toThrow(expected);
    await expect(client.draftCompletion("dump", "English", TREE_CONTEXT_FIELDS)).rejects.toThrow(expected);
    await expect(client.inspectIssue({ title: "t", body: "b", comments: [] })).rejects.toThrow(expected);
  });

  // 行の拒否の証拠(ADR 0202 決定1): 共有の一発呼び出しの口が envelope に述語を当て、cause と撃った行を持つ拒否を投げる
  const refusals = {
    api_404: { is_error: true, api_error_status: 404 },
    cli_version_too_old: { is_error: true, api_error_status: 400, api_error_code: "claude_code_version_too_old", result: "update the CLI" },
  } as const;
  const delivered = {
    "非ゼロ終了の stdout": (envelope: object) => async () => {
      throw Object.assign(new Error("Command failed"), { stdout: `${boardCallStream(envelope)}\n` });
    },
    "ゼロ終了の is_error": (envelope: object) => async () => boardCallStream(envelope),
  } as const;
  for (const [cause, envelope] of Object.entries(refusals)) {
    for (const [how, exec] of Object.entries(delivered)) {
      it(`${cause} が${how}で届くと、cause と撃った行を持つ行の拒否を投げる(ADR 0202 決定1)`, async () => {
        const client = new ClaudeDraftClient({ ...noUsageReread, db, exec: exec(envelope) });
        const err = await client.draftTask("dump", "English").catch((e: unknown) => e);
        expect(err).toBeInstanceOf(RowRefusalError);
        expect(err).toMatchObject({ cause, provider: "anthropic", model: "claude-sonnet-5-6" });
      });
    }
  }

  it("401 は今までどおり CliAuthError、それ以外の失敗は今の error のまま(ADR 0202)", async () => {
    const unauthorized = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async () => {
        throw Object.assign(new Error("Command failed"), { stdout: boardCallStream({ is_error: true, api_error_status: 401, result: "expired" }) });
      },
    });
    await expect(unauthorized.draftTask("dump", "English")).rejects.toBeInstanceOf(CliAuthError);
    const failed = Object.assign(new Error("Command failed"), { stdout: boardCallStream({ is_error: true, api_error_status: 500 }) });
    const broken = new ClaudeDraftClient({ ...noUsageReread, db, exec: async () => { throw failed; } });
    await expect(broken.draftTask("dump", "English")).rejects.toBe(failed);
  });

  it("必須フィールド(title/purpose/completion_criteria)が欠けている場合、draftTask は reject する", async () => {
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async () =>
        boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ title: "set up the greenhouse sensor" }) }),
    });

    await expect(client.draftTask("set up the greenhouse sensor", "English")).rejects.toThrow();
  });

  it("RegistryCandidates が渡されている場合、プロンプトに assignee/workspace 候補名が埋め込まれる", async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      candidates: () => ({
        assignees: ["reef-crab", "deckhand"],
        builtIns: [],
        workspaces: ["tidepool", "sandbox"],
        icons: {},
      }),
      exec: async (_command, args, _env, input) => {
        calls.push({ args, input });
        return boardCallStream({
          ...CLI_ENVELOPE_USAGE,
          result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c" }),
        });
      },
    });

    await client.draftTask("set up the greenhouse sensor", "English");

    const prompt = calls[0]!.input!;
    expect(prompt).toContain("reef-crab");
    expect(prompt).toContain("deckhand");
    expect(prompt).toContain("tidepool");
    expect(prompt).toContain("sandbox");
  });

  it("下書きは work のフォームを埋めるので、Known assignees に組み込み agent に解決される名前を出さない(ADR 0235 決定2)", async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      candidates: () => ({ assignees: ["deckhand", "fugu", "human"], builtIns: ["fugu"], workspaces: ["tidepool"], icons: {} }),
      exec: async (_command, args, _env, input) => {
        calls.push({ args, input });
        return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c" }) });
      },
    });

    await client.draftTask("set up the greenhouse sensor", "English");

    expect(calls[0]!.input!).toContain("Known assignees: deckhand, human. ");
  });

  // ADR 0044: 下書きは Board call であり advisor を持たない。既に渡している
  // `--safe-mode` は advisor を塞がない —— 実測(2026-08-04)では登録画面の JIT
  // ポーリング1回あたり opus が焼け、そのコストはどこにも記録されなかった。
  it("advisor を閉じる env を渡す(Board call / ADR 0044)", async () => {
    const envs: NodeJS.ProcessEnv[] = [];
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async (_command, _args, env) => {
        envs.push(env);
        return boardCallStream({
          ...CLI_ENVELOPE_USAGE,
          result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c" }),
        });
      },
    });

    await client.draftTask("set up the greenhouse sensor", "English");

    expect(envs[0]!.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe("1");
    expect(envs[0]!.PATH).toBe(process.env.PATH);
  });

  it("draftTask: プロンプトにフラグメント保存 + 指定言語での散文指示が注入される(issue #46)", async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async (_command, args, _env, input) => {
        calls.push({ args, input });
        return boardCallStream({
          ...CLI_ENVELOPE_USAGE,
          result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c" }),
        });
      },
    });

    await client.draftTask("set up the greenhouse sensor", "Japanese");

    const prompt = calls[0]!.input!;
    expect(prompt).toContain(
      "Preserve the language of the dump: keep each fragment in the language it was written in — " +
        "English technical terms, quoted error messages, and criteria stay exactly as given. Any " +
        "connective prose you add yourself, write in Japanese.",
    );
  });

  it("draftTask: 言語設定を変えるとプロンプトに注入される言語名も変わる", async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async (_command, args, _env, input) => {
        calls.push({ args, input });
        return boardCallStream({
          ...CLI_ENVELOPE_USAGE,
          result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c" }),
        });
      },
    });

    await client.draftTask("set up the greenhouse sensor", "French");

    const prompt = calls[0]!.input!;
    expect(prompt).toContain("connective prose you add yourself, write in French.");
  });

  it("下書きの3用途は、表の anthropic × economy の最安の行の --model / --effort で spawn する(ADR 0192)", async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async (_command, args, _env, input) => {
        calls.push({ args, input });
        return boardCallStream({
          ...CLI_ENVELOPE_USAGE,
          result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c", ok: true }),
        });
      },
    });

    await client.draftTask("set up the greenhouse sensor", "English");
    await client.draftCompletion("mounted the sensor", "English", TREE_CONTEXT_FIELDS);
    await client.inspectIssue({ title: "t", body: "b", comments: [] });

    expect(calls).toHaveLength(3);
    for (const { args } of calls) {
      expect(args.join(" ")).toContain("--model claude-sonnet-5-6 --effort medium");
    }
  });

  it("settings タブの保存口で表を書き換えると、次の下書きから最安の economy 行が効く(ADR 0192)", async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const board = openDb(":memory:");
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db: board,
      exec: async (_command, args, _env, input) => {
        calls.push({ args, input });
        return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c" }) });
      },
    });

    await client.draftTask("dump", "English");
    applyExecutionSettingsChange(
      board,
      { setting: "row", row: { provider: "anthropic", tier: "economy", model: "claude-haiku-4-5", effort: null, price_in: 1, price_out: 5 } },
      "webui",
      NOW,
    );
    await client.draftTask("dump", "English");

    expect(calls[0]!.args.join(" ")).toContain("--model claude-sonnet-5-6 --effort medium");
    // effort「無い」の行の Board call は --effort を省く(ADR 0218 決定5)
    expect(calls[1]!.args.join(" ")).toContain("--model claude-haiku-4-5");
    expect(calls[1]!.args).not.toContain("--effort");
  });

  it("盤面既定の段を選び直すと、次の下書きはその段の anthropic の最安の行で走る(ADR 0200 決定4)", async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const board = openDb(":memory:");
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db: board,
      exec: async (_command, args, _env, input) => {
        calls.push({ args, input });
        return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c" }) });
      },
    });

    applyExecutionSettingsChange(board, { setting: "default_tier", value: "standard" }, "webui", NOW);
    await client.draftTask("dump", "English");

    expect(calls[0]!.args.join(" ")).toContain("--model claude-opus-5-6 --effort medium");
  });

  it("表に anthropic × economy の行が無い・Anthropic の窓が閉じているときは、CLI を spawn せずに理由付きで reject する(ADR 0192)", async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const exec = async (_command: string, args: string[], _env: NodeJS.ProcessEnv, input?: string) => {
      calls.push({ args, input });
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c" }) });
    };
    const noRow = openDb(":memory:");
    applyExecutionSettingsChange(noRow, { setting: "delete_row", provider: "anthropic", model: "claude-sonnet-5-6", effort: "medium" }, "webui", NOW);
    const closed = openDb(":memory:");
    // 行の model の窓だけが閉じている —— Provider 全体の除外では、行の model を窓の確認に渡していることが釘にならない
    const later = new Date(NOW.getTime() + 3_600_000);
    reportProviderUsage(closed, {
      provider: "anthropic",
      status: "observed",
      plan: null,
      cliVersion: null,
      observedAt: NOW,
      windows: [
        { window: "sonnet", model: "claude-sonnet-5-6", usedPercent: 100, durationMs: 3_600_000, resetsAt: later },
      ],
    });

    await expect(new ClaudeDraftClient({ ...noUsageReread, db: noRow, exec }).draftTask("dump", "English")).rejects.toThrow(
      "draft not made: the board's execution-setting table has no row for anthropic / economy",
    );
    await expect(new ClaudeDraftClient({ ...noUsageReread, now: () => NOW, db: closed, exec }).draftTask("dump", "English")).rejects.toThrow(
      "draft not made: the Anthropic window is closed until 2026-10-02T01:00:00.000Z",
    );
    expect(calls).toEqual([]);
  });

  it("最安の行の model 固有の窓だけが閉じていれば、同じ段の次に安い行の model / effort で走る(#1445)", async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const board = openDb(":memory:");
    applyExecutionSettingsChange(
      board,
      { setting: "row", row: { provider: "anthropic", tier: "economy", model: "claude-haiku-4-5", effort: null, price_in: 1, price_out: 5 } },
      "webui",
      NOW,
    );
    const later = new Date(NOW.getTime() + 3_600_000);
    reportProviderUsage(board, {
      provider: "anthropic",
      status: "observed",
      plan: null,
      cliVersion: null,
      observedAt: NOW,
      windows: [{ window: "haiku", model: "haiku", usedPercent: 100, durationMs: 3_600_000, resetsAt: later }],
    });
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      now: () => NOW,
      db: board,
      exec: async (_command, args, _env, input) => {
        calls.push({ args, input });
        return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c" }) });
      },
    });

    await client.draftTask("dump", "English");

    expect(calls[0]!.args.join(" ")).toContain("--model claude-sonnet-5-6 --effort medium");
  });

  it("--max-turns 1 を指定する(MCPツールを持たない単発JSON生成のため)", async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async (_command, args, _env, input) => {
        calls.push({ args, input });
        return boardCallStream({
          ...CLI_ENVELOPE_USAGE,
          result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c" }),
        });
      },
    });

    await client.draftTask("set up the greenhouse sensor", "English");

    expect(calls[0]!.args.join(" ")).toContain("--max-turns 1");
  });

  // ADR 0062 決定1: 答えを取りに行く Board call は空のツール面を明示的に宣言する。
  // `--allowedTools` では足りない —— あれは permission 面を絞るだけで、ツール定義は
  // システムプロンプトに載ったままである(実測: 入力 22k → 3.9k)。ここが見るのは
  // 「この呼び出しが宣言していること」で、綴りの危うさ(`--tools <tools...>` が
  // 可変長ゆえ次の引数を食いうる)は翻訳側のテストが1回だけ見る。
  it("--tools \"\" を渡してツール面を空と宣言する(ADR 0062 決定1)", async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async (_command, args, _env, input) => {
        calls.push({ args, input });
        return boardCallStream({
          ...CLI_ENVELOPE_USAGE,
          result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c" }),
        });
      },
    });

    await client.draftTask("set up the greenhouse sensor", "English");

    const args = calls[0]!.args;
    expect(args[args.indexOf("--tools") + 1]).toBe("");
  });

  it("draftTask と inspectIssue は、用途に依らない盤面の system prompt を --system-prompt で渡す(ADR 0296 決定6)", async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async (_command, args, _env, input) => {
        calls.push({ args, input });
        return boardCallStream({
          ...CLI_ENVELOPE_USAGE,
          result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c", ok: true }),
        });
      },
    });

    await client.draftTask("set up the greenhouse sensor", "English");
    await client.inspectIssue({ title: "t", body: "b", comments: [] });

    expect(calls).toHaveLength(2);
    for (const { args } of calls) expect(args[args.indexOf("--system-prompt") + 1]).toBe(await boardCallSystemPrompt());
  });

  it("draftTask / draftCompletion / inspectIssue は --safe-mode と --setting-sources \"\" を指定し、ボードの起動ディレクトリと host の設定の層を拾わない(ADR 0303 決定1)", async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: answerExec(async (_command, args, _env, input) => {
        calls.push({ args, input });
        return boardCallStream({
          ...CLI_ENVELOPE_USAGE,
          result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c", ok: true }),
        });
      }),
    });

    await client.draftTask("set up the greenhouse sensor", "English");
    await client.draftCompletion("set up the greenhouse sensor", "English", TREE_CONTEXT_FIELDS);
    await client.inspectIssue({ title: "t", body: "b", comments: [] });

    expect(calls).toHaveLength(3);
    for (const { args } of calls) {
      expect(args).toContain("--safe-mode");
      expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    }
  });

  it("draftTask: 子の文脈(親の title/purpose/completion_criteria・兄弟 title・分解理由)がプロンプトに注入される(issue #129)", async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async (_command, args, _env, input) => {
        calls.push({ args, input });
        return boardCallStream({
          ...CLI_ENVELOPE_USAGE,
          result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c" }),
        });
      },
    });

    await client.draftTask("handle the edge case", "English", {
      parentTitle: "build the toolchain",
      parentPurpose: "ship the compiler",
      parentCompletionCriteria: "all stages pass",
      siblingTitles: ["build the lexer", "build the printer"],
      decomposeReason: "splitting off the edge case first",
    });

    const prompt = calls[0]!.input!;
    expect(prompt).toContain("build the toolchain");
    expect(prompt).toContain("ship the compiler");
    expect(prompt).toContain("all stages pass");
    expect(prompt).toContain("build the lexer");
    expect(prompt).toContain("build the printer");
    expect(prompt).toContain("splitting off the edge case first");
    // ADR 0384 決定1: 子は workspace を入力に持たない —— 子の下書きには workspace を求めない
    expect(prompt).not.toContain("workspace");
  });

  it("draftTask: context が無いプロンプトには子の文脈セクションが含まれない(ルート登録は今までどおり)", async () => {
    const calls: Array<{ args: string[]; input?: string }> = [];
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async (_command, args, _env, input) => {
        calls.push({ args, input });
        return boardCallStream({
          ...CLI_ENVELOPE_USAGE,
          result: JSON.stringify({ title: "t", purpose: "p", completion_criteria: "c" }),
        });
      },
    });

    await client.draftTask("set up the greenhouse sensor", "English");

    const prompt = calls[0]!.input!;
    expect(prompt).not.toContain("CHILD of an existing parent");
  });

  it("inspectIssue は issue 全体(title/本文/コメント)をプロンプトに入れ、CLI の応答から IssueInspection を返す(issue #49 設計点4)", async () => {
    const verdict = JSON.stringify({
      ok: false,
      missing: "completion criteria cannot be derived",
      suggested_comment: "## Completion criteria\n- the login form submits cleanly",
    });
    const calls: Array<{ args: string[]; input?: string }> = [];
    const client = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async (_command, args, _env, input) => {
        calls.push({ args, input });
        return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: verdict });
      },
    });

    const { output: inspection } = await client.inspectIssue({
      title: "曖昧なメモ",
      body: "なんとかする",
      comments: ["補足です"],
    });

    expect(inspection).toEqual({
      ok: false,
      missing: "completion criteria cannot be derived",
      suggested_comment: "## Completion criteria\n- the login form submits cleanly",
    });
    // 「issue」= タイトル + 本文 + 全コメント(GLOSSARY.md)を検査対象に渡す
    const prompt = calls[0]!.input!;
    expect(prompt).toContain("曖昧なメモ");
    expect(prompt).toContain("なんとかする");
    expect(prompt).toContain("補足です");
  });

  it("inspectIssue: 合格応答は ok:true だけで通り、JSON でない応答は reject する", async () => {
    const pass = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ ok: true }) }),
    });
    await expect(pass.inspectIssue({ title: "t", body: "b", comments: [] })).resolves.toHaveProperty("output", {
      ok: true,
    });

    const garbage = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: "not json at all" }),
    });
    await expect(garbage.inspectIssue({ title: "t", body: "b", comments: [] })).rejects.toThrow();
  });

  it("inspectIssue: ok:false なのに missing / suggested_comment を欠く応答は reject する(不合格は必ずサジェストを運ぶ — issue #49 設計点4)", async () => {
    const missingFields = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async () => boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ ok: false }) }),
    });
    await expect(
      missingFields.inspectIssue({ title: "t", body: "b", comments: [] }),
    ).rejects.toThrow();

    const missingComment = new ClaudeDraftClient({
      ...noUsageReread,
      db,
      exec: async () =>
        boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify({ ok: false, missing: "no criteria" }) }),
    });
    await expect(
      missingComment.inspectIssue({ title: "t", body: "b", comments: [] }),
    ).rejects.toThrow();
  });
});

// --- 観測できなかった記録は、撃つ前に1回読み直す(ADR 0530 決定3・4) ---

const usageRecord = (board: Db, status: "observed" | "unobservable", windows: ProviderUsageWindow[] = []) =>
  void reportProviderUsage(board, { provider: "anthropic", status, plan: null, cliVersion: null, observedAt: NOW, windows });

/** 使用量が観測できなかった記録を持つ盤面と、読み直しに `reread` を行う client。撃った CLI と読み直しを数える。 */
function unreadableBoard(reread: (board: Db) => void, answer: unknown = {}, now = () => NOW) {
  const board = openDb(":memory:");
  usageRecord(board, "unobservable");
  const count = { calls: 0, rereads: 0 };
  const client = new ClaudeDraftClient({
    db: board,
    now,
    rereadUsage: async () => {
      count.rereads += 1;
      reread(board);
    },
    exec: async () => {
      count.calls += 1;
      return boardCallStream({ ...CLI_ENVELOPE_USAGE, result: JSON.stringify(answer) });
    },
  });
  return { board, client, count };
}

it.each<[string, unknown, (client: ClaudeDraftClient) => Promise<unknown>]>([
  ["issue の検査", { ok: true }, (client) => client.inspectIssue({ title: "t", body: "b", comments: [] })],
  ["task の下書き", { title: "t", purpose: "p", completion_criteria: "c" }, (client) => client.draftTask("dump", "English")],
  ["完了の下書き", {}, (client) => client.draftCompletion("dump", "English", TREE_CONTEXT_FIELDS)],
])("%s は、使用量が観測できなかった記録を1回読み直し、観測できて窓が開いていれば撃つ", async (_, answer, call) => {
  const { client, count } = unreadableBoard((board) => usageRecord(board, "observed"), answer);

  await call(client);

  expect(count).toEqual({ calls: 1, rereads: 1 });
});

it("観測できている記録は、窓が閉じていても読み直さずに断り、時計が再開時刻を過ぎれば、そのまま撃つ", async () => {
  const HOUR = 60 * 60 * 1000;
  let now = NOW;
  const { board, client, count } = unreadableBoard(() => {}, {}, () => now);
  const resetsAt = new Date(NOW.getTime() + HOUR);
  usageRecord(board, "observed", [{ window: "session", model: null, usedPercent: 100, durationMs: 5 * HOUR, resetsAt }]);

  await expect(client.draftCompletion("dump", "English", TREE_CONTEXT_FIELDS)).rejects.toThrow("draft not made: the Anthropic window is closed");
  expect(count).toEqual({ calls: 0, rereads: 0 });

  now = resetsAt;
  await client.draftCompletion("dump", "English", TREE_CONTEXT_FIELDS);
  expect(count).toEqual({ calls: 1, rereads: 0 });
});

it("読み直しても観測できなければ、CLI を起こさず、使用量が読めないことを言って断る", async () => {
  const { client, count } = unreadableBoard(() => {});

  await expect(client.draftTask("dump", "English")).rejects.toThrow("draft not made: Anthropic usage cannot be read");
  expect(count).toEqual({ calls: 0, rereads: 1 });
});

it("読み直しが認証の Quarantine を立てたら、その question の回答待ちを言って断り、開いている間は読み直さない", async () => {
  const { client, count } = unreadableBoard((board) => void quarantineCliAuthForProvider(board, "anthropic", NOW));
  const refusal = "draft not made: the question about anthropic authentication is waiting for an answer";

  await expect(client.draftTask("dump", "English")).rejects.toThrow(refusal);
  await expect(client.draftTask("dump", "English")).rejects.toThrow(refusal);
  expect(count).toEqual({ calls: 0, rereads: 1 });
});
