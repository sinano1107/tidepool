import { recordKnowledge } from "../src/memory.js";
import { getTask } from "../src/tasks.js";
import { fixtureMemoryWrites } from "./declared.js";
import { api, auditorRcaOn, callAsTask, HOUR, poseThroughAudit, registerWork, routingMaterialViaWebui, runNow, startFirstMetaReviewViaWebui, type Tidepool, WORK_COMPLETION } from "./harness.js";

/** 解放系 verb を呼ぶ task を slot に載せ、その id と(盤面から決まる)verb の引数を返す setup。解放系 verb を種類ごとに回すテストが共有する。 */
export type Arrange = (t: Tidepool) => Promise<{ id: string; args?: Record<string, unknown> }>;

export const spec = (title: string) => ({ title, purpose: `purpose of ${title}`, completion_criteria: `criteria of ${title}` });
const tasks = async (t: Tidepool) => (await api(t.baseUrl, "GET", "/api/tasks")).json as any[];

/** 走っている work T。 */
export const working: Arrange = async (t) => {
  const task = await registerWork(t, "T");
  await t.clock.advance(HOUR);
  return { id: task.id };
};

/** 完了の1回目(ADR 0551 決定3)を済ませた T —— 「何も書かない」を2回目だけで測る。 */
export const readyToComplete: Arrange = async (t) => {
  const task = await working(t);
  await callAsTask(t, task.id, "complete_task", {});
  return task;
};

/** 分解済みの T の、走っている子 A。 */
export const decomposedChild: Arrange = async (t) => {
  const { id: parent } = await working(t);
  await callAsTask(t, parent, "decompose", { reason: "split T", children: [spec("A")] });
  await t.clock.advance(HOUR);
  return { id: (await tasks(t)).find((task) => task.parent_id === parent).id };
};

/** 子 A が前提の破綻を宣言し、早期統合復帰した T。 */
export const breached: Arrange = async (t) => {
  const { id: a } = await decomposedChild(t);
  await callAsTask(t, a, "declare_premise_breach", { reason: "module M is broken" });
  return { id: (await tasks(t)).find((task) => task.id === a).parent_id };
};

const opus46 = { provider: "anthropic", model: "claude-opus-4-6", effort: "high" };
export const POSE = { title: "probe", probe: "write a parser", completion_criteria: "parses", rubric: "tests pass" };

/** 出題前の Interview の root。 */
export const interview: Arrange = async (t) => {
  const root = await api(t.baseUrl, "POST", "/api/tasks", { type: "interview", title: "interview", hypothesis: "h", tier: "frontier", interview_targets: [opus46] });
  await t.clock.advance(HOUR);
  return { id: root.json.id };
};

/** 出題し、受験者 C が完了して統合復帰した root。引数は C の採点。 */
export const answered: Arrange = async (t) => {
  const { id: root } = await interview(t);
  const [c] = (await poseThroughAudit(t, root, POSE)) as [string];
  await t.clock.advance(HOUR);
  await callAsTask(t, c, "complete_task", WORK_COMPLETION);
  await t.clock.advance(HOUR);
  return { id: root, args: { scores: [{ child_id: c, verdict: "accepted" }], completion_report: "findings" } };
};

/** 出題した root の、拾われた監査 review。 */
export const audit: Arrange = async (t) => {
  const { id: root } = await interview(t);
  const posed = await callAsTask(t, root, "pose_probe", POSE);
  const { audit_id } = JSON.parse(posed.content[0].text);
  await runNow(t, audit_id);
  return { id: audit_id };
};

/** 完了した root work の、拾われた統合レビュー。 */
export const integrationReview: Arrange = async (t) => {
  const { id: work } = await working(t);
  await callAsTask(t, work, "complete_task", WORK_COMPLETION);
  const review = (await tasks(t)).find((task) => task.parent_id === work && task.type === "review");
  await runNow(t, review.id);
  return { id: review.id };
};

/** 終える verb の1回目を済ませた統合レビュー。 */
export const readyReview: Arrange = async (t) => {
  const review = await integrationReview(t);
  await callAsTask(t, review.id, "complete_task", {});
  return review;
};

/** 材料を置いて主題の初回の meta-review を起こし、拾われたもの。 */
export const metaReview =
  (subject: "memory" | "routing"): Arrange =>
  async (t) => {
    if (subject === "routing") await routingMaterialViaWebui(t);
    else {
      const author = { activity: "worker_verb" as const, name: "deckhand" };
      recordKnowledge(t.db, fixtureMemoryWrites(t.declarations), { scope: null, path: "build", title: "Node 22", text: "Tests need Node 22.", source: { commit: "0a46a46" }, author }, "worker", t.clock.now());
    }
    await startFirstMetaReviewViaWebui(t, subject);
    await t.clock.advance(HOUR);
    return { id: (await tasks(t)).find((task) => task.meta_review_subject === subject).id };
  };

/** 走っている T の判断の行への異議で立った、拾われた auditor RCA。 */
export const rca: Arrange = async (t) => {
  const { id: work } = await working(t);
  const review = auditorRcaOn(t.db, getTask(t.db, work)!, t.clock.now());
  await runNow(t, review.id);
  return { id: review.id };
};
