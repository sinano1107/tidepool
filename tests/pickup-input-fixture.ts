import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import { appendEvent } from "../src/events.js";
import { completeTask, type RegisterTaskInput, registerTask, type Task } from "../src/tasks.js";
import { quarantineWorkspace } from "../src/workspace.js";
import { attachChild, type BootOptions, bootTidepool, HOUR, HUMAN_WEBUI, humanDecomposeTaskViaWebui, makeIssueWorkspace, quarantineTestAgent, type Tidepool, WORK_COMPLETION } from "./harness.js";
import { recordPrOpenedOutsideConvergence } from "./landing-fixture.js";

/** setup: 既定の workspace と、役割ごとに別の既定の名前を持つ盤面。 */
export async function bootWithDefaults(options: BootOptions = {}): Promise<{ t: Tidepool; issue_repo: string }> {
  const { workspace, issue_repo } = await makeIssueWorkspace("reef");
  return { t: await bootTidepool({ workspace, workerId: "kipper", auditorName: "scallop", interviewerName: "urchin", ...options }), issue_repo };
}

const TEXT = { purpose: "p", completion_criteria: "c" };
/** 既定の名前の停止がどれも当たらない work の行。`queueWork` と同じく pickup の契機にしない。 */
export const elsewhere = (t: Tidepool, title: string, input: Partial<RegisterTaskInput> = {}): Task =>
  registerTask(t.db, { type: "work", title, ...TEXT, workspace: "lagoon", assignee: "deckhand", ...input }, t.clock.now(), ...HUMAN_WEBUI);
export const issueBacked = (t: Tidepool, github_issue_number: number, issue_repo: string): Task =>
  registerTask(t.db, { type: "work", workspace: "lagoon", assignee: "deckhand", github_issue_number, issue_repo }, t.clock.now(), ...HUMAN_WEBUI);

/** pickup の入力の1つだけで pickup が飛ばす行を、入力ごとに1つ足す。全部を1つの盤面に足すと、既定の名前の停止と GitHub の失敗は、ほかの行にも当たる。 */
export const ROW_STOPPED_BY = {
  "GitHub が読めない": async (t, issue_repo) => {
    const row = issueBacked(t, 49, issue_repo);
    t.github.scriptIssueFailure(new Error("GitHub is down"));
    await t.clock.advance(HOUR);
    return row;
  },
  "依存を待つ": (t, issue_repo) => {
    t.github.scriptWaitingOn(51, [{ kind: "issue", repo: "acme/widget", number: 1 }, { kind: "unreadable" }]);
    return issueBacked(t, 51, issue_repo);
  },
  "祖先の依存を待つ": (t, issue_repo) => {
    t.github.scriptWaitingOn(52, [{ kind: "issue", repo: "acme/widget", number: 1 }]);
    const parent = issueBacked(t, 52, issue_repo);
    return humanDecomposeTaskViaWebui(t.db, parent, { reason: "split", children: [{ title: "below a waiting issue", ...TEXT, assignee: "deckhand" }] }, t.clock.now())[0]!;
  },
  "既定の workspace の停止": (t) => {
    quarantineWorkspace(t.db, "reef", new Error("tree rule failed"), t.clock.now());
    return elsewhere(t, "names no workspace", { workspace: undefined });
  },
  "既定の agent の停止": (t) => {
    quarantineTestAgent(t.db, "kipper");
    return elsewhere(t, "names no agent", { assignee: undefined });
  },
  "Auditor の停止": (t) => {
    quarantineTestAgent(t.db, "scallop");
    return elsewhere(t, "names no reviewer", { type: "review", assignee: undefined });
  },
  "Interviewer の停止": (t) => {
    quarantineTestAgent(t.db, "urchin");
    return registerTask(t.db, { type: "interview", title: "names no interviewer", hypothesis: "h", tier: "standard", interview_targets: [{ provider: "anthropic", model: "claude-opus-5-6", effort: "high" }] }, t.clock.now(), ...HUMAN_WEBUI);
  },
  "塞ぐ根": (t) => {
    const now = t.clock.now();
    const root = elsewhere(t, "landing ended");
    const repair = attachChild(t, root.id, "repairs under it", "deckhand");
    recordPrOpenedOutsideConvergence(t.db, completeTask(t.db, root, WORK_COMPLETION, "deckhand", now, "worker"), 1, now);
    appendEvent(t.db, { taskId: root.id, actorId: HUMAN_ACTOR_ID, origin: "webui", payload: { kind: "landing_ended_pr_left", question_ids: [] }, at: now });
    return repair;
  },
} satisfies Record<string, (t: Tidepool, issue_repo: string) => Task | Promise<Task>>;
