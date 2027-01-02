import { afterEach, expect, it, vi } from "vitest";
import { api, bootTidepool, callAsTask, GIT_FIXTURE_TEST_TIMEOUT, HOUR, loggedEntry, makeWorkspace, managementMcpClient, RESPONSE_BUDGET_BYTES, readFollowingNext, recordedSession, registerWork, type Tidepool, tempDirSync, workCompletion } from "./harness.js";

// 会話の読みの2つの口(ADR 0525 / ADR 0552 決定11)。中身と一覧の規則は tests/conversations.test.ts と tests/conversation-list.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
});

it("GET /api/conversations と read_decision_log は同じ一覧を、根の task を渡すと、作った文のほかは同じ中身を返す。どちらも盤面に書かず、読んでも未読のまま。会話を持たない id は 404 と tool の拒否", async () => {
  t = await bootTidepool({ workspace: await makeWorkspace("reef") });
  const root = await registerWork(t, "chart the shoals");
  await t.clock.advance(HOUR);
  expect((await callAsTask(t, root.id, "complete_task", { ...workCompletion("charted", "sounded twice"), decisions: [{ decision: "low water", why: "the old charts use it" }] })).isError).not.toBe(true);
  const other = await registerWork(t, "paint the hull");
  await loggedEntry(t, other.id, "use red");
  const { baseUrl } = t;
  const http = async (path: string) => (await api(baseUrl, "GET", path)).json;
  const client = await managementMcpClient(baseUrl);
  const mcp = async (args: Record<string, unknown>) => (await readFollowingNext(client, "read_decision_log", args))[0]!.payload;
  try {
    // 着地の収束が書き終えてから、書き込めない盤面で読む
    await vi.waitFor(async () => expect((await http(`/api/conversations/${root.id}`)).entries.map((entry: any) => entry.kind)).toEqual(["decision", "completion", "landing"]));
    t.db.pragma("query_only = ON");
    const list = await http("/api/conversations");
    expect(list.conversations.map(({ id, conclusion, unread }: any) => [id, conclusion, unread])).toEqual([
      [other.id, null, { entries: 1, decisions: 1 }],
      [root.id, "charted", { entries: 2, decisions: 1 }],
    ]);
    expect(await mcp({})).toEqual(list);

    const conversation = await http(`/api/conversations/${root.id}`);
    // 既定の workspace の repo から commit の題を読めている(読めなければ null)
    expect(conversation.entries[1]).toMatchObject({ passed_completion: true, allowlist_refusals: null, commits: [] });
    // 作った文を返さないことは tests/conversation-texts.test.ts
    const { texts, missing_texts } = conversation;
    expect({ ...(await mcp({ root_task_id: root.id })), texts, missing_texts }).toEqual(conversation);
    expect(await http("/api/conversations")).toEqual(list);
    t.db.pragma("query_only = OFF");
    t.db.prepare("INSERT INTO conversation_texts VALUES (?, ?, ?)").run(conversation.entries[1].id, "conclusion", "測量した");
    t.db.pragma("query_only = ON");
    expect((await http("/api/conversations")).conversations[1].conclusion_text).toBe("測量した");
    expect(await mcp({})).toEqual(list);
    expect((await http(`/api/tasks/${root.id}`)).conversation_id).toBe(root.id);

    expect(await api(baseUrl, "GET", "/api/conversations/no-such-task")).toMatchObject({ status: 404, json: { error: "no conversation holds task no-such-task" } });
    const refused: any = await client.callTool({ name: "read_decision_log", arguments: { root_task_id: "no-such-task" } });
    expect([refused.isError, refused.content[0].text]).toEqual([true, "no conversation holds task no-such-task"]);
  } finally {
    await client.close();
  }
});

it("コミットしても、開いていない会話は未読のまま一覧に残る(ADR 0552 決定2)", async () => {
  t = await bootTidepool();
  const [opened, unopened] = [await registerWork(t, "chart the shoals"), await registerWork(t, "paint the hull")];
  const shown = await loggedEntry(t, opened.id, "use low water");
  await loggedEntry(t, unopened.id, "use red");
  const { baseUrl } = t;
  await api(baseUrl, "POST", "/api/triage/displayed", { entry_ids: [shown.id] });

  expect((await api(baseUrl, "POST", "/api/triage/close", { scratchpad: [] })).status).toBe(200);

  const { conversations } = (await api(baseUrl, "GET", "/api/conversations")).json;
  expect(conversations.map(({ id, unread }: any) => [id, unread.entries])).toEqual([[unopened.id, 1], [opened.id, 0]]);
});

it("会話の session 1つの経緯を、GET と read_decision_log が同じ中身で返し、管理 MCP は応答予算を超えた分を next で運ぶ。会話に居ない session は 404 と tool の拒否", async () => {
  t = await bootTidepool();
  const root = await registerWork(t, "chart the shoals");
  const { spawned } = recordedSession(t.db, root.id, t.clock.now(), tempDirSync("tidepool-transcripts-"), [
    { note: "Which datum?" },
    ...Array.from({ length: 300 }, (_, i) => ({ tool: "Bash", input: { command: `sound ${i} ${"x".repeat(200)}` } })),
  ]);
  const { baseUrl } = t;
  t.db.pragma("query_only = ON");
  const client = await managementMcpClient(baseUrl);
  try {
    const { json } = await api(baseUrl, "GET", `/api/conversations/${root.id}/sessions/${spawned}`);
    expect(json).toMatchObject({ id: spawned, provider: "anthropic", model: "opus", effort: "high", notes: 1, operations: { count: 300, cut: false } });
    expect([json.steps.length, json.steps[0]]).toEqual([301, { kind: "note", id: expect.any(Number), number: 1, note: "Which datum?" }]);

    const pages = await readFollowingNext(client, "read_decision_log", { root_task_id: root.id, session_id: spawned });
    expect(pages.length).toBeGreaterThan(1);
    for (const { bytes } of pages) expect(bytes).toBeLessThanOrEqual(RESPONSE_BUDGET_BYTES);
    const { next: _, remaining: __, ...first } = pages[0]!.payload;
    expect({ ...first, steps: pages.flatMap(({ payload }) => payload.steps) }).toEqual(json);

    const refusal = `no session 999 in the conversation that holds task ${root.id}`;
    expect(await api(baseUrl, "GET", `/api/conversations/${root.id}/sessions/999`)).toMatchObject({ status: 404, json: { error: refusal } });
    const refused = async (args: object) => ((await client.callTool({ name: "read_decision_log", arguments: { ...args } })) as any).content[0].text;
    expect(await refused({ root_task_id: root.id, session_id: 999 })).toBe(refusal);
    expect(await refused({ session_id: spawned })).toBe("pass root_task_id with session_id");
  } finally {
    await client.close();
  }
});
