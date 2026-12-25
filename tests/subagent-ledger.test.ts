import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeLedgerPath, claudeSubagents, codexLedgerPath, codexSubagents } from "../src/subagent-ledger.js";
import { tempDir } from "./temp-dir.js";

// ADR 0452 決定3: Codex の走っている子の数 = spawn の Post + followup の Post − SubagentStop − 走っていた子への interrupt の Post。
// 入力は #4119 の実測の台帳(codex 0.173.0、cwd を伏せ message を切り詰めたもの)。

/** 台帳の持ち主の Harness。fixture の接頭辞と、盤面の読み口と台帳の置き場所を選ぶ。 */
type Ledgers = "codex" | "claude";
const ledger = (harness: Ledgers, name: string) => readFileSync(new URL(`fixtures/${harness}-ledger-${name}.jsonl`, import.meta.url), "utf8");
/** 実測の台帳の先頭 n 行。 */
const head = (harness: Ledgers, name: string, n: number) => ledger(harness, name).split("\n").slice(0, n).join("\n") + "\n";
const line = (event: Record<string, unknown>) => `${JSON.stringify({ session_id: "s", ...event })}\n`;

/** Codex の子の操作の Pre と Post。 */
const called = (tool: string, input: Record<string, unknown>, response: string) =>
  line({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input }) +
  line({ hook_event_name: "PostToolUse", tool_name: tool, tool_input: input, tool_response: response });
const spawned = (name: string) =>
  called("collaborationspawn_agent", { task_name: name }, JSON.stringify({ task_name: `/root/${name}` })) +
  line({ hook_event_name: "SubagentStart", agent_id: name });
const stopped = (name: string) => line({ hook_event_name: "SubagentStop", agent_id: name });
const sent = (target: unknown) => called("collaborationsend_message", { target, message: "m" }, "");
const withModel = (events: string, model = "sol") => events.replaceAll('{"session_id"', `{"model":"${model}","session_id"`);
const models = JSON.stringify({
  models: [
    { slug: "sol", multi_agent_version: "v2" },
    { slug: "terra", multi_agent_version: "v2" },
    { slug: "other", multi_agent_version: "v3" },
  ],
});

/** 盤面の台帳の置き場所(Codex は Codex home、Claude は worker-logs)の session の台帳に `text` を置き、盤面の読み口で数える。 */
async function count(harness: Ledgers, text: string, cache?: string | null) {
  const dir = await tempDir(`tidepool-${harness}-ledger-`);
  const cachePath = join(dir, "models_cache.json");
  if (cache === null) mkdirSync(cachePath);
  else if (cache !== undefined) writeFileSync(cachePath, cache);
  const path = harness === "codex" ? codexLedgerPath(dir, "task", 1) : claudeLedgerPath(dir, "task", 1);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return (harness === "codex" ? codexSubagents : claudeSubagents)(dir)("task", 1);
}

describe("Codex の台帳から走っている子を数える(ADR 0452 決定3)", () => {
  it("待たずに終えた子は走っている", async () => {
    expect(await count("codex", ledger("codex", "B2"))).toEqual({ running: 1 });
  });

  it("待った子は走っていない", async () => {
    expect(await count("codex", ledger("codex", "G"))).toEqual({ running: 0 });
    // spawn して待つまで(Stop の前)は走っている
    expect(await count("codex", head("codex", "C", 4))).toEqual({ running: 1 });
  });

  it("再開した子は、再開の Post から次の Stop まで走っている", async () => {
    expect(await count("codex", head("codex", "C", 8))).toEqual({ running: 1 });
    expect(await count("codex", head("codex", "C", 9))).toEqual({ running: 0 });
  });

  it("走っていた子を打ち切れば走っていない —— 打ち切りに Stop は出ない", async () => {
    expect(await count("codex", head("codex", "C", 14))).toEqual({ running: 1 });
    expect(await count("codex", head("codex", "C", 16))).toEqual({ running: 0 });
  });

  it("起動に失敗した子(Pre だけで Post が無い)は数えない", async () => {
    expect(await count("codex", head("codex", "C", 17))).toEqual({ running: 0 });
  });

  it("孫(agent_id 付きの子の中の event)も数える", async () => {
    expect(await count("codex", head("codex", "C", 24))).toEqual({ running: 2 });
    expect(await count("codex", ledger("codex", "C"))).toEqual({ running: 0 });
  });

  it("frontier の model でも、待つ・再開・打ち切りの後は走っていない", async () => {
    expect(await count("codex", ledger("codex", "D"))).toEqual({ running: 0 });
  });

  it("wait_agent と list_agents は数に効かず、門も閉じない", async () => {
    expect(await count("codex", called("collaborationwait_agent", {}, '{"message":"Wait completed.","timed_out":false}'))).toEqual({ running: 0 });
    expect(await count("codex", ledger("codex", "B2") + called("collaborationlist_agents", {}, '{"agents":[]}'))).toEqual({ running: 1 });
  });

  // #4877 に記録された操作の順番(開発用 VM の same の review と、門の盤面の #3979 の review)から組み直した台帳で、実測の台帳そのものではない。
  it("子から /root への send_message は数に効かず、門も閉じない", async () => {
    const oneSendPerChild = spawned("a") + spawned("b") + spawned("c") + sent("/root") + stopped("a") + sent("/root") + stopped("b") + sent("/root") + stopped("c");
    expect(await count("codex", oneSendPerChild)).toEqual({ running: 0 });
    const sevenSends =
      spawned("a") + spawned("b") + spawned("c") + sent("/root").repeat(4) + stopped("a") + sent("/root") + stopped("b") + sent("/root").repeat(2) + stopped("c");
    expect(await count("codex", sevenSends)).toEqual({ running: 0 });
  });

  it("台帳が無ければ子の操作が無いので 0", async () => {
    expect(await codexSubagents(await tempDir("tidepool-codex-ledger-"))("task", 1)).toEqual({ running: 0 });
  });

  it("盤面の知らない子の操作を見たら、Pre だけでも閉じる", async () => {
    expect(await count("codex", ledger("codex", "G") + line({ hook_event_name: "PreToolUse", tool_name: "collaborationresume_agent" }))).toEqual({
      closed: "an unknown subagent operation collaborationresume_agent",
    });
  });

  it("/root への send_message の後も、止まっていない子は走っている", async () => {
    expect(await count("codex", spawned("a") + spawned("b") + sent("/root") + stopped("a"))).toEqual({ running: 1 });
  });

  it("model の一覧が無く v2 と確かめられなければ、/root 以外への send_message は Pre だけでも Post だけでも閉じる", async () => {
    for (const input of [{ target: "/root/a" }, { target: "a" }, {}, { target: ["/root"] }, undefined]) {
      for (const hook_event_name of ["PreToolUse", "PostToolUse"]) {
        const send = line({ model: "sol", hook_event_name, tool_name: "collaborationsend_message", tool_input: input, tool_response: "" });
        expect(await count("codex", send), send).toMatchObject({ closed: expect.stringMatching(/send_message.*v2/) });
      }
    }
  });

  it("v2 の親が走っている子に send_message を送っても、その子は走っている", async () => {
    expect(await count("codex", withModel(spawned("a")) + withModel(sent("a"), "terra"), models)).toEqual({ running: 1 });
  });

  it("台帳のどの行でも model が v2 と確かめられなければ send_message で閉じる", async () => {
    const send = withModel(sent("a"));
    const closed = { closed: expect.stringMatching(/send_message.*v2/) };
    expect(await count("codex", withModel(spawned("a")) + send + withModel(stopped("a"), "other"), models)).toMatchObject(closed);
    expect(await count("codex", withModel(spawned("a"), "other") + send, models)).toMatchObject(closed);
    expect(await count("codex", spawned("a") + send, models)).toMatchObject(closed);
    expect(await count("codex", withModel(sent("a"), "unknown"), models)).toMatchObject(closed);
    for (const cache of [
      null, // 読めない file を directory で再現
      "{",
      "{}",
      '{"models":[{"slug":"sol","multi_agent_version":null}]}',
      '{"models":[{"slug":"sol","multi_agent_version":"v2"},{"slug":"sol","multi_agent_version":"v3"}]}',
    ]) {
      expect(await count("codex", send, cache), cache ?? "directory").toMatchObject(closed);
    }
  });

  // #4219 の4つの review の操作順を再現。子からの送信先はどれも /root。
  it("v2 では走っている子・止まった子への送信を挟んでも、全員が止まれば 0 に戻る", async () => {
    const wait = called("collaborationwait_agent", { targets: ["spec"] }, '{"timed_out":true}');
    const followup = called("collaborationfollowup_task", { target: "spec" }, "");
    const review = spawned("standards") + spawned("spec");
    const traces = {
      "697e2289.2981": spawned("quality") + spawned("standards") + spawned("spec") +
        sent("/root") + stopped("standards") + stopped("quality") + sent("/root") + wait + stopped("spec") + sent("spec"),
      "697e2289.3009": review + spawned("pony") + stopped("standards") + stopped("spec") +
        sent("/root") + sent("pony") + sent("/root") + stopped("pony"),
      "9822299b.582": review + spawned("ponytail") + sent("/root") + stopped("standards") +
        sent("/root") + stopped("spec") + sent("/root") + sent("ponytail") + stopped("ponytail"),
      "a0475aa9.2929": review + spawned("quality") + stopped("standards") + sent("/root") +
        stopped("quality") + sent("/root") + wait + stopped("spec") + sent("spec") + followup + stopped("spec"),
    };
    for (const [session, events] of Object.entries(traces)) {
      expect(await count("codex", withModel(events), models), session).toEqual({ running: 0 });
    }
  });

  it("v1 の子の操作は、知らない操作として閉じる", async () => {
    expect(await count("codex", line({ hook_event_name: "PostToolUse", tool_name: "spawn_agent", tool_response: "{}" }))).toEqual({
      closed: "an unknown subagent operation spawn_agent",
    });
  });

  it("0 未満の数は丸めずに閉じる", async () => {
    expect(await count("codex", ledger("codex", "G") + line({ hook_event_name: "SubagentStop", agent_id: "a" }))).toEqual({
      closed: "a subagent count below zero (-1)",
    });
  });

  it("途中で 0 未満になった数は、後の spawn で戻っても閉じたまま", async () => {
    expect(await count("codex", stopped("a") + spawned("a"))).toEqual({ closed: "a subagent count below zero (-1)" });
  });

  it("読めない行は飛ばさずに閉じる", async () => {
    expect(await count("codex", ledger("codex", "B2") + '{"hook_event_name":"PostToolUse","tool_na\n')).toEqual({ closed: "an unreadable line 4 in the ledger" });
    const interrupted = line({ hook_event_name: "PostToolUse", tool_name: "collaborationinterrupt_agent", tool_response: "not json" });
    expect(await count("codex", ledger("codex", "B2") + interrupted)).toEqual({ closed: "an unreadable line 4 in the ledger" });
  });
});

// ADR 0452 決定3: Claude の子は、agent_id ごとの最後の event が SubagentStart なら走っている。入力は #4119 の実測の台帳(Claude Code
// 2.1.335、hook の stdin のうち SubagentStart / SubagentStop の行。cwd と transcript の path を伏せたもの)。A と E は盤面の spawn で
// 子を待ったもの、S は素の `-p` で子を待ってから `SendMessage` で再開して待ったもの。待たない子の台帳は測っていない —— 実測の行の
// 先頭(Stop の前)で代える。
describe("Claude の台帳から走っている子を数える(ADR 0452 決定3)", () => {
  it("待った子は走っていない", async () => {
    expect(await count("claude", ledger("claude", "A"))).toEqual({ running: 0 });
    expect(await count("claude", ledger("claude", "E"))).toEqual({ running: 0 });
  });

  it("待たない子(Start の後に Stop が無い)は走っている", async () => {
    expect(await count("claude", head("claude", "A", 1))).toEqual({ running: 1 });
  });

  it("SendMessage で再開した子は、同じ agent_id の次の Start から Stop まで走っている", async () => {
    expect(await count("claude", head("claude", "S", 3))).toEqual({ running: 1 });
    expect(await count("claude", ledger("claude", "S"))).toEqual({ running: 0 });
  });

  it("session の全 event を agent_id ごとに数える", async () => {
    expect(await count("claude", head("claude", "A", 1) + head("claude", "S", 3))).toEqual({ running: 2 });
    expect(await count("claude", ledger("claude", "A") + head("claude", "S", 3))).toEqual({ running: 1 });
  });

  it("台帳が無ければ子が居ないので 0", async () => {
    expect(await claudeSubagents(await tempDir("tidepool-claude-ledger-"))("task", 1)).toEqual({ running: 0 });
  });

  it("読めない行は飛ばさずに閉じる —— hook が JSON として読めなかった入力は文字列の行として書かれる", async () => {
    expect(await count("claude", ledger("claude", "A") + '{"hook_event_name":"SubagentSt\n')).toEqual({ closed: "an unreadable line 3 in the ledger" });
    expect(await count("claude", `${JSON.stringify("not json")}\n`)).toEqual({ closed: "an unreadable line 1 in the ledger" });
  });

  it("盤面が宣言していない event は、版で出方が変わったものとして閉じる", async () => {
    expect(await count("claude", ledger("claude", "A") + line({ hook_event_name: "SubagentResume", agent_id: "a" }))).toEqual({
      closed: "an unknown hook event SubagentResume in the ledger",
    });
  });

  it("Start の無い Stop は、Start の書き損じとして閉じる —— 0 と数えて門を開けない", async () => {
    const lostStart = ledger("claude", "S").split("\n")[1] + "\n";
    expect(await count("claude", lostStart)).toEqual({ closed: "a SubagentStop without its SubagentStart on line 1 of the ledger" });
    // 再開の Start が落ちた形: 同じ agent_id の Stop が2つ続く
    expect(await count("claude", head("claude", "S", 2) + lostStart)).toEqual({ closed: "a SubagentStop without its SubagentStart on line 3 of the ledger" });
  });

  it("agent_id の無い event は、どの子のものか分からないので閉じる", async () => {
    expect(await count("claude", line({ hook_event_name: "SubagentStart", agent_type: "general-purpose" }))).toEqual({
      closed: "a subagent event without an agent_id on line 1 of the ledger",
    });
  });
});
