import { afterEach, expect, it, vi } from "vitest";
import { getTask, logDecision, registerTask } from "../src/tasks.js";
import { bootTidepool, callAsTask, checkoutOf, commitWork, expectReclaimed, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, HUMAN_WEBUI, makeRemoteBackedWorkspace, makeWorkspace, mcpClient, memoryEntries, registerWork, sessionId, shimGit, type Tidepool } from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** worker MCP の `record_knowledge`(spec #586 E / issue #590)。検査と event の中身は
 *  ドメイン層(tests/memory.test.ts)が言うので、ここは写像だけ —— スコープ・書き手・
 *  返り値・拒否が tool error になること(ADR 0107 決定3)。 */
let t: Tidepool;
afterEach(() => t?.stop());

const text = (result: any): string => result.content[0].text;

it("record_knowledge は workspace と task checkout の commit を引用でき、task の workspace と worker の名義で書く", async () => {
  const { workspace, publish } = await makeRemoteBackedWorkspace("charts");
  const landed = git(workspace.path, "rev-parse", "refs/remotes/origin/main").slice(0, 10);
  publish("remote.txt", "landed after the citation\n", "advance protected main");
  git(workspace.path, "pull", "--ff-only");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "index the tide charts", "charts");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  commitWork(checkout, "tides.txt", "chart\n");
  const unlanded = git(checkout, "rev-parse", `refs/heads/task/${task.id}`);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    for (const commit of [landed, unlanded]) {
      const result = await client.callTool({
        name: "record_knowledge",
        arguments: { path: "build/tests", title: `Build at ${commit}`, text: "npm test fails on Node 24.", source: { commit } },
      });
      expect(result.isError, text(result)).toBeFalsy();
      const { entry_id } = JSON.parse(text(result));
      expect(await memoryEntries(t, "?state=candidate")).toContainEqual(expect.objectContaining({
        id: entry_id,
        version: null,
        scope: "charts",
        author: { activity: "worker_verb", name: t.worker.id },
      }));
    }
    expect(git(workspace.path, "rev-parse", `--disambiguate=${unlanded}`)).toBe("");
  } finally {
    await client.close();
  }
});

it("commit object の無い引用は、同名の branch があっても tool error で返る", async () => {
  const workspace = await makeWorkspace("charts");
  const commit = "abc123def45";
  git(workspace.path, "branch", commit);
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "index the tide charts", "charts");
  await t.clock.advance(HOUR);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    const missing = await client.callTool({ name: "record_knowledge", arguments: { path: "build/tests", title: "t", text: "x", source: { commit } } });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain(`no commit ${commit}`);
  } finally {
    await client.close();
  }
});

it("保護ブランチの履歴を読めない record_knowledge は書き込みを巻き戻し、failure question を登録して session を回収する(ADR 0427 決定3)", async () => {
  const workspace = await makeWorkspace("charts");
  const commit = git(workspace.path, "rev-parse", "main");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "index the tide charts", "charts");
  await t.clock.advance(HOUR);
  t.containers.hold(task.id);
  const path = process.env.PATH;
  const fragment = "protected history could not be read";
  await shimGit({ fails: ["rev-list", fragment] });
  const res = await callAsTask(t, task.id, "record_knowledge", { path: "build/tests", title: "t", text: "x", source: { commit } }).finally(() => {
    process.env.PATH = path;
  });

  await expectReclaimed(t, {
    verb: "record_knowledge", taskId: task.id, session: String(sessionId(t.db, task.id)), res, fragment, quarantined: workspace.name,
    nothingRecorded: async () => expect(await memoryEntries(t)).toEqual([]),
  });
});

it("repo の無い workspace の保護ブランチを読めない record_knowledge は拒まず、failure question を登録して session を回収する(ADR 0424 決定2 / ADR 0427 決定3)", async () => {
  const workspace = await makeWorkspace("charts");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "index the tide charts", "charts");
  await t.clock.advance(HOUR);
  t.containers.hold(task.id);
  const decision = logDecision(t.db, getTask(t.db, task.id)!, "read the charts", t.worker.id, t.clock.now(), "worker");
  const path = process.env.PATH;
  const fragment = "protected branch could not be read";
  await shimGit({ fails: ["refs/heads/main^{commit}", fragment] });
  const res = await callAsTask(t, task.id, "record_knowledge", { path: "build/tests", title: "t", text: "x", source: { event_id: decision } }).finally(() => {
    process.env.PATH = path;
  });

  await expectReclaimed(t, {
    verb: "record_knowledge", taskId: task.id, session: String(sessionId(t.db, task.id)), res, fragment, quarantined: workspace.name,
    nothingRecorded: async () => expect(await memoryEntries(t)).toEqual([]),
  });
});

it.each(["record_knowledge", "define_memory_branch"])("%s の説明は、書いたものがすぐ届く task を書き手ごとに言い(子は親の task とその下、根 —— 分解元つきの根も —— は自分とその下)、他の task には人間の承認後に届くと言い、木の語を使わない(ADR 0449 決定3)", async (verb) => {
  t = await bootTidepool();
  const root = await registerWork(t, "index the tide charts", "charts");
  const child = registerTask(t.db, { type: "work", title: "index one chart", purpose: "p", completion_criteria: "c", parent_id: root.id }, t.clock.now(), ...HUMAN_WEBUI);
  const decision = logDecision(t.db, getTask(t.db, root.id)!, "place it in charts", "deckhand", t.clock.now(), "worker");
  const placed = registerTask(
    t.db,
    { type: "work", title: "placed root", purpose: "p", completion_criteria: "c", workspace: "charts", origin_task_id: root.id, origin_decision: decision },
    t.clock.now(),
    ...HUMAN_WEBUI,
  );
  const description = async (taskId: string) => {
    const client = await mcpClient(t.mcpBaseUrl, taskId);
    try {
      return (await client.listTools()).tools.find((x) => x.name === verb)!.description!;
    } finally {
      await client.close();
    }
  };
  const reach = (who: string) => `It starts unapproved: it reaches ${who} right away, and every other task only after a human approves it.`;

  expect(await description(child.id)).toContain(reach("your parent task and the tasks under it"));
  for (const id of [root.id, placed.id]) expect(await description(id)).toContain(reach("you and the tasks under you"));
  expect(await description(child.id)).not.toMatch(/approval step|subtree|tree|sibling|cousin/);
  // 出所の種別は human / record / inference(ADR 0449 決定2)
  expect(await description(child.id)).not.toMatch(/\bfact\b/);
});

it("record_knowledge の拒否は protocol error ではなく domain error の tool error で返る —— 出所の欠落も schema で弾かない", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "index the tide charts", "charts");
  await t.clock.advance(HOUR);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    const missing = await client.callTool({
      name: "record_knowledge",
      arguments: { path: "build/tests", title: "t", text: "x" },
    });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain("exactly one of event_id or commit");
    expect(await memoryEntries(t, "?state=approved")).toEqual([]);
  } finally {
    await client.close();
  }
});

it("registry の無い盤面で workspace を指定しないタスクからの record_knowledge は、scope が盤面全体に解決されるので拒否され、記憶は書かれない(issue #623)", async () => {
  t = await bootTidepool();
  const task = await registerWork(t, "index the tide charts");
  await t.clock.advance(HOUR);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  try {
    const result = await client.callTool({
      name: "record_knowledge",
      arguments: {
        path: "build/tests",
        title: "Tests need Node 22",
        text: "npm test fails on Node 24.",
        source: { commit: "0a46a46" },
      },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("memory verbs need a task workspace");
    expect(await memoryEntries(t, "?state=approved")).toEqual([]);
  } finally {
    await client.close();
  }
});
