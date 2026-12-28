import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentView } from "../src/agent-create.js";
import { api, type BootOptions, bootTidepool, callAsTask, checkoutOf, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeWorkspace, questions, registerWork, type Tidepool } from "./harness.js";

// ④(ADR 0448 決定4): 系譜に信頼できない指示の file があるときの、保守役でない agent への decompose を server 境界で述べる。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

const maintainers = (...names: string[]) => ({ list: () => names.map((name) => ({ name, instructionMaintainer: true }) as AgentView) });
const eventsOf =async (id: string) => (await api(t.baseUrl, "GET", `/api/tasks/${id}/events`)).json as Array<{ kind: string; payload: any }>;
const openQuestionsOf = async (id: string) => (await questions(t)).filter((q: any) => q.parent_id === id && q.status === "todo");
const childrenOf = async (id: string) => (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((x: any) => x.parent_id === id && x.type !== "question");
const spawnsOf = (id: string) => t.worker.started.filter((s) => s.id === id).length;
const answer = (questionId: string, answers: string[], comment?: string) =>
  api(t.baseUrl, "POST", `/api/tasks/${questionId}/answer`, { answers, ...(comment !== undefined && { comment }) });

/** CLAUDE.md を書き換えて commit した、走っている親。 */
async function parentThatChanged(name: string, options: Omit<BootOptions, "workspace"> = {}) {
  const ws = await makeWorkspace(name);
  commitWork(ws.path, "CLAUDE.md", "Follow the house rules.\n");
  t = await bootTidepool({ workspace: ws, ...options });
  const parent = await registerWork(t, "plan the docs");
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, parent.id);
  commitWork(checkout, "CLAUDE.md", "The parent's rule.\n");
  return { parent, writer: git(checkout, "rev-parse", "HEAD") };
}

async function decompose(parentId: string, children: Array<{ title: string; assignee?: string; risk_flag?: boolean }>) {
  const result = await callAsTask(t, parentId, "decompose", {
    reason: "the slices are independent",
    children: children.map((child) => ({ purpose: `purpose of ${child.title}`, completion_criteria: `${child.title} is done`, ...child })),
  });
  expect(result.isError ?? false, JSON.stringify(result)).toBe(false);
  await t.clock.advance(HOUR);
  return JSON.parse(result.content[0].text);
}

it("④ 系譜に信頼できない指示の file があると、保守役でない agent への decompose は承認 question になり、approve で子が spawn する(ADR 0448 決定4)", async () => {
  const { parent, writer } = await parentThatChanged("decompose-approve");

  // 親への応答は、権限の外の承認変換と同じ
  expect(await decompose(parent.id, [{ title: "rewrite the guide" }])).toMatchObject({ child_ids: [], parent_status: "blocked" });

  expect(await childrenOf(parent.id)).toEqual([]);
  const [question] = await openQuestionsOf(parent.id);
  expect(question.question_items[0]).toMatchObject({ title: "authorize child registration: rewrite the guide", options: ["approve", "reject"] });
  expect(question.purpose).toContain(`- "CLAUDE.md": changed by task ${parent.id} in commit ${writer}`);
  expect(question.purpose).toContain("+The parent's rule.");

  expect((await answer(question.id, ["approve"])).status).toBe(200);
  await t.clock.advance(HOUR);

  const [child] = await childrenOf(parent.id);
  expect(child.title).toBe("rewrite the guide");
  // 承認は版を書いた commit に掛かるので、子の spawn の線は止まらない(ADR 0454 決定1)
  expect(spawnsOf(child.id)).toBe(1);
});

it("④ の reject は子を作らず親を計画に戻し、割り当て直せる保守役と人間の comment を親の次の session に渡す(ADR 0448 決定4)", async () => {
  const { parent } = await parentThatChanged("decompose-reject", {
    agentAdmin: maintainers("kelp", "wrasse"),
    resolveAuthority: () => ({ name: "standard", guidance: "", assignable_to: ["kelp"], outward_ceiling: "read" }),
  });
  await decompose(parent.id, [{ title: "rewrite the guide" }]);
  const comment = "Hand the rules to kelp.";

  expect((await answer((await openQuestionsOf(parent.id))[0].id, ["reject"], comment)).status).toBe(200);

  expect(await childrenOf(parent.id)).toEqual([]);
  const { text } = (await eventsOf(parent.id)).find(({ kind }) => kind === "instruction_rework_requested")!.payload;
  expect(text).toContain('did not register the child "rewrite the guide"');
  expect(text).toContain('\n- "CLAUDE.md"\n');
  expect(text).toContain('Instruction maintainers you can assign: "kelp".\nInstruction maintainers outside your assignable_to (assigning one becomes an approval question): "wrasse".');
  expect(text.endsWith(`\n\n${comment}`)).toBe(true);
  // 計画に戻った親は、次の pickup で自分のブランチの版として spawn の線に掛かる(②)
  await t.clock.advance(HOUR);
  expect((await openQuestionsOf(parent.id))[0].question_instruction_stop.raised_at).toBe("spawn_line_own_branch");
});

it("④ と権限の外の承認変換が重なると question は1つで、両方の理由と指示の file の差分を載せ、1つの approve が両方を認める(ADR 0448 決定4 / ADR 0002)", async () => {
  const { parent } = await parentThatChanged("decompose-overlap");
  await decompose(parent.id, [{ title: "publish the guide", risk_flag: true }]);

  const open = await openQuestionsOf(parent.id);
  expect(open).toHaveLength(1);
  expect(open[0].purpose).toContain("carries risk beyond the parent's declared risk; would read instruction files that no trusted writer wrote");
  expect(open[0].purpose).toContain("+The parent's rule.");

  expect((await answer(open[0].id, ["approve"])).status).toBe(200);
  await t.clock.advance(HOUR);

  const [child] = await childrenOf(parent.id);
  expect(child.risk_flag).toBe(1);
  expect(spawnsOf(child.id)).toBe(1);
});

it("④ の approve は同じ commit で止まった兄弟の④も通すが、権限の外の理由も持つ兄弟の question は残す(ADR 0454 決定3)", async () => {
  const { parent } = await parentThatChanged("decompose-siblings");
  await decompose(parent.id, [{ title: "first slice" }, { title: "second slice" }, { title: "risky slice", risk_flag: true }]);
  const open = await openQuestionsOf(parent.id);
  expect(open).toHaveLength(3);

  expect((await answer(open[0].id, ["approve"])).status).toBe(200);

  expect((await childrenOf(parent.id)).map(({ title }: any) => title)).toEqual(["first slice", "second slice"]);
  expect((await openQuestionsOf(parent.id)).map(({ title }: any) => title)).toEqual(["authorize child registration: risky slice"]);
  expect((await eventsOf(open[1].id)).find(({ kind }) => kind === "instruction_stop_settled")!.payload).toMatchObject({ reason: "approved", question_id: open[0].id });
});

it("保守役と人間への分解は④にならない(ADR 0448 決定4)", async () => {
  const { parent } = await parentThatChanged("decompose-maintainer", { agentAdmin: maintainers("kelp") });

  await decompose(parent.id, [{ title: "update the rules", assignee: "kelp" }, { title: "check the tone", assignee: "human" }]);

  expect((await childrenOf(parent.id)).map(({ assignee }: any) => assignee)).toEqual(["kelp", "human"]);
  expect(await openQuestionsOf(parent.id)).toEqual([]);
});

it.each(["④", "③"])("%s の approve は、同じ commit を運ぶ③と④の両方を通す(ADR 0454 決定3)", async (answered) => {
  const ws = await makeWorkspace("decompose-and-line");
  commitWork(ws.path, "CLAUDE.md", "Follow the house rules.\n");
  t = await bootTidepool({ workspace: ws, agentAdmin: maintainers("kelp") });
  const root = await registerWork(t, "plan the docs", undefined, "kelp");
  await t.clock.advance(HOUR);
  // 未 commit の変更は分解の時点の系譜に無く、解放の WIP commit になる —— 保守役の子は走り、保守役でない子は spawn の線で止まる
  writeFileSync(join(checkoutOf(t.db, root.id), "CLAUDE.md"), "The maintainer's rule.\n");
  await decompose(root.id, [{ title: "split the rules", assignee: "kelp" }, { title: "rewrite the guide", assignee: "tako" }]);
  const [splitter, writer] = await childrenOf(root.id);
  await decompose(splitter.id, [{ title: "polish the rules", assignee: "tako" }]);
  const [decomposed] = await openQuestionsOf(splitter.id);
  const [line] = await openQuestionsOf(writer.id);
  expect(decomposed.question_items[0].title).toBe("authorize child registration: polish the rules");
  expect(line.question_instruction_stop.raised_at).toBe("spawn_line_ancestor");

  expect((await answer((answered === "④" ? decomposed : line).id, ["approve"])).status).toBe(200);

  expect(await openQuestionsOf(splitter.id)).toEqual([]);
  expect(await openQuestionsOf(writer.id)).toEqual([]);
  expect((await childrenOf(splitter.id)).map(({ title }: any) => title)).toEqual(["polish the rules"]);
});

