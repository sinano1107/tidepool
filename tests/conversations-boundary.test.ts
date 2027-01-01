import { afterEach, expect, it, vi } from "vitest";
import { registerQuarantine } from "../src/quarantine.js";
import { registerTask } from "../src/tasks.js";
import { api, bootTidepool, callAsTask, GIT_FIXTURE_TEST_TIMEOUT, HOUR, HUMAN_WEBUI, loggedEntry, makeWorkspace, managementMcpClient, readFollowingNext, registerQuestion, registerWork, type Tidepool, workCompletion } from "./harness.js";

// 会話の読みの2つの口(ADR 0525 / ADR 0552 決定11)。中身と一覧の規則は tests/conversations.test.ts と tests/conversation-list.test.ts。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
});

it("GET /api/conversations と read_decision_log は同じ一覧を、根の task を渡すと同じ中身を返す。どちらも盤面に書かず、読んでも未読のまま。会話を持たない id は 404 と tool の拒否", async () => {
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
    expect(await mcp({ root_task_id: root.id })).toEqual(conversation);
    expect(await http("/api/conversations")).toEqual(list);

    expect(await api(baseUrl, "GET", "/api/conversations/no-such-task")).toMatchObject({ status: 404, json: { error: "no conversation holds task no-such-task" } });
    const refused: any = await client.callTool({ name: "read_decision_log", arguments: { root_task_id: "no-such-task" } });
    expect([refused.isError, refused.content[0].text]).toEqual([true, "no conversation holds task no-such-task"]);
  } finally {
    await client.close();
  }
});

it("盤面の一覧と task の詳細の conversation_id が、その task や質問が居る会話の根を言う。どの根にも属さない質問は null", async () => {
  t = await bootTidepool();
  const root = await registerWork(t, "chart the shoals");
  const child = registerTask(t.db, { type: "work", title: "sound the channel", purpose: "p", completion_criteria: "c", parent_id: root.id }, t.clock.now(), ...HUMAN_WEBUI);
  const landing = registerQuestion(t, {
    title: "land it?", purpose: "p", completion_criteria: "c", question: [{ title: "land it?", options: ["merge", "hold"], recommendation: "merge" }],
    question_kind: { kind: "local_merge", task_id: child.id, tip: null },
  });
  registerQuarantine(t.db, "ghVersion", null, "gh is too old", t.clock.now());

  const rows = (await api(t.baseUrl, "GET", "/api/tasks")).json as Array<{ id: string; conversation_id: string | null }>;
  const quarantine = rows.find(({ id }) => ![root.id, child.id, landing.id].includes(id))!;
  const expected = [[root.id, root.id], [child.id, root.id], [landing.id, root.id], [quarantine.id, null]];
  const listed = new Map(rows.map(({ id, conversation_id }) => [id, conversation_id]));
  expect(expected.map(([id]) => [id, listed.get(id!)])).toEqual(expected);
  const { baseUrl } = t;
  expect(await Promise.all(expected.map(async ([id]) => [id, (await api(baseUrl, "GET", `/api/tasks/${id}`)).json.conversation_id]))).toEqual(expected);
});
