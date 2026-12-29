import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeLedgerPath, claudeSubagents, codexLedgerPath, codexSubagents } from "../src/subagent-ledger.js";
import { tempDir } from "./temp-dir.js";

/** 台帳の持ち主の Harness。fixture の接頭辞と、盤面の読み口と台帳の置き場所を選ぶ。 */
type Ledgers = "codex" | "claude";
const ledger = (harness: Ledgers, name: string) => readFileSync(new URL(`fixtures/${harness}-ledger-${name}.jsonl`, import.meta.url), "utf8");
/** 実測の台帳の先頭 n 行。 */
const head = (harness: Ledgers, name: string, n: number) => ledger(harness, name).split("\n").slice(0, n).join("\n") + "\n";
const line = (event: Record<string, unknown>) => `${JSON.stringify({ session_id: "s", ...event })}\n`;

/** 盤面の台帳の置き場所(Codex は Codex home、Claude は worker-logs)の session の台帳に `text` を置き、盤面の読み口で数える。 */
async function count(harness: Ledgers, text: string) {
  const dir = await tempDir(`tidepool-${harness}-ledger-`);
  const path = harness === "codex" ? codexLedgerPath(dir, "task", 1) : claudeLedgerPath(dir, "task", 1);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return (harness === "codex" ? codexSubagents : claudeSubagents)(dir)("task", 1);
}

let calls = 0;
/** Codex の道具の呼び出しの、台帳に出る Pre と Post。`by` は子が呼んだときの `agent_id`。 */
function called(tool: string, input: Record<string, unknown>, response: string, by: { agent_id?: string } = {}) {
  const call = { tool_name: tool, tool_input: input, tool_use_id: `call_${++calls}`, ...by };
  return {
    pre: line({ hook_event_name: "PreToolUse", ...call }),
    post: line({ hook_event_name: "PostToolUse", ...call, tool_response: response }),
  };
}
/** `list_agents` の応答の形は 0.174.0 の実測(#5221)。親の `/root` は、呼んでいる間いつも走っている。 */
const listResponse = (agents: Record<string, unknown>) =>
  JSON.stringify({ agents: Object.entries({ "/root": "running", ...agents }).map(([agent_name, agent_status]) => ({ agent_name, agent_status })) });
const listing = (agents: Record<string, unknown>, input: Record<string, unknown> = {}, by?: { agent_id?: string }) =>
  called("collaborationlist_agents", input, listResponse(agents), by);
const both = ({ pre, post }: { pre: string; post: string }) => pre + post;
const listed = (...args: Parameters<typeof listing>) => both(listing(...args));

const DONE = { completed: "done" };
const OPEN = { running: 0 };
const UNCONFIRMED = { unconfirmed: true };
const childRow = (hook_event_name: string) => line({ hook_event_name, agent_id: "a" });
const followup = called("collaborationfollowup_task", { target: "/root/a", message: "m" }, "");

// 実測の台帳は #4119 のもの(codex 0.173.0、cwd を伏せ message を切り詰めた)。`list_agents` と `PreModelRequest` の行は持たない。
describe("Codex の子が止まっていることを、親の最後の list_agents の応答で確かめる(ADR 0547)", () => {
  it("台帳が無ければ子を使っていないので開く", async () => {
    expect(await codexSubagents(await tempDir("tidepool-codex-ledger-"))("task", 1)).toEqual(OPEN);
  });

  it.each(["B2", "G", "C", "D"])("子を使い list_agents を呼んでいない台帳 %s は確かめられず、呼んで全員が止まっていれば開く", async (name) => {
    expect(await count("codex", ledger("codex", name))).toEqual(UNCONFIRMED);
    expect(await count("codex", ledger("codex", name) + listed({ "/root/a": DONE }))).toEqual(OPEN);
  });

  it("走っている子への followup_task の後も、エラーで落ちて SubagentStop の無い子の後も、全員が止まっていれば開く", async () => {
    const oneStop = head("codex", "C", 3) + both(followup) + childRow("SubagentStop");
    expect(await count("codex", oneStop + listed({ "/root/a": DONE }))).toEqual(OPEN);
    expect(await count("codex", ledger("codex", "B2") + listed({ "/root/a": { errored: "boom" } }))).toEqual(OPEN);
  });

  it.each<[string, string]>([
    ["子の PreModelRequest", childRow("PreModelRequest")],
    ["子の SubagentStart", childRow("SubagentStart")],
    ["子の SubagentStop", childRow("SubagentStop")],
    ["子の wait_agent", called("collaborationwait_agent", {}, "{}", { agent_id: "a" }).pre],
    ["親の spawn の Pre", called("collaborationspawn_agent", { task_name: "b" }, "").pre],
    ["親の followup の Pre", followup.pre],
    ["親の followup の Post", followup.post],
    ["親の send_message の Pre", called("collaborationsend_message", { target: "/root/a" }, "").pre],
    ["親の interrupt の Pre", called("collaborationinterrupt_agent", { target: "/root/a" }, "").pre],
    ["知らない操作の Pre", called("collaborationresume_agent", {}, "").pre],
    ["v1 の操作の Pre", called("spawn_agent", {}, "").pre],
    ["知らない event", line({ hook_event_name: "SessionStart" })],
    ["書きかけの行", '{"hook_event_name":"PostToolUse","tool_na\n'],
    ["hook が読めなかった入力", `${JSON.stringify("not json")}\n`],
  ])("応答の後の%sは応答を無効にし、呼び直して全員が止まっていれば開く", async (_, row) => {
    const stale = listed({ "/root/a": DONE }) + row;
    expect(await count("codex", stale)).toEqual(UNCONFIRMED);
    expect(await count("codex", stale + listed({ "/root/a": DONE }))).toEqual(OPEN);
  });

  it("応答の後の親の wait_agent と、path_prefix つきか Pre だけの list_agents は応答を無効にしない", async () => {
    const after = both(called("collaborationwait_agent", {}, '{"timed_out":true}')) + listed({}, { path_prefix: "/root/a" }) + listing({}).pre;
    expect(await count("codex", listed({ "/root/a": DONE }) + after)).toEqual(OPEN);
  });

  it("list_agents の Pre と Post の間に子が動きうる行があれば、応答は古いかもしれないので確かめられない", async () => {
    const { pre, post } = listing({ "/root/a": DONE });
    expect(await count("codex", pre + both(followup) + post)).toEqual(UNCONFIRMED);
    expect(await count("codex", pre + childRow("PreModelRequest") + post)).toEqual(UNCONFIRMED);
  });

  it.each<[string, string]>([
    ["子が呼んだ応答", listed({ "/root/a": DONE }, {}, { agent_id: "a" })],
    ["path_prefix つきの応答", listed({}, { path_prefix: "/root/b" })],
    ["JSON でない応答", both(called("collaborationlist_agents", {}, "not json"))],
    ["形の違う応答", both(called("collaborationlist_agents", {}, '{"agents":[{"name":"/root/a","status":"running"}]}'))],
    ["引数の読めない応答", listed({ "/root/a": DONE }).replaceAll('"tool_input":{}', '"tool_input":"{\\"path_prefix\\":\\"/root/b\\"}"')],
    ["対になる Pre の無い応答", listing({ "/root/a": DONE }).post],
  ])("%sは証拠にならない", async (_, rows) => {
    expect(await count("codex", rows)).toEqual(UNCONFIRMED);
  });

  it.each<[string, string]>([
    ["応答が読めなければ", both(called("collaborationlist_agents", {}, "not json"))],
    ["対になる Pre が無ければ", listing({ "/root/a": "running" }).post],
  ])("最後の引数なしの list_agents の%s、前の有効な応答に戻らず確かめられない", async (_, last) => {
    expect(await count("codex", listed({ "/root/a": DONE }) + last)).toEqual(UNCONFIRMED);
  });

  it("path_prefix が null の応答は証拠になる", async () => {
    expect(await count("codex", listed({ "/root/a": DONE }, { path_prefix: null }))).toEqual(OPEN);
  });

  it("interrupted・shutdown・completed・errored だけを止まっていると読み、ほかの状態と知らない状態の子を名指す", async () => {
    const stopped = { "/root/a": "interrupted", "/root/b": "shutdown", "/root/c": { completed: null }, "/root/c/d": { errored: "boom" } };
    expect(await count("codex", listed(stopped))).toEqual(OPEN);
    const running = { "/root/e": "running", "/root/f": "pending_init", "/root/g": "not_found", "/root/h": { paused: "x" }, "/root/i": null };
    expect(await count("codex", listed({ ...stopped, ...running }))).toEqual({ listedRunning: Object.keys(running) });
  });

  it("応答が2つあれば後のものだけを読む", async () => {
    expect(await count("codex", listed({ "/root/a": DONE }) + listed({ "/root/a": "running" }))).toEqual({ listedRunning: ["/root/a"] });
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
