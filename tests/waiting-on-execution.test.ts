import { beforeEach, expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { applyExecutionSettingsChange, executionSettingsFor } from "../src/execution-setting.js";
import { readQueue, readTask } from "../src/human-reads.js";
import { IssueContentCache } from "../src/issue-view.js";
import type { Provider } from "../src/provider.js";
import { openQuarantineQuestion, type QuarantineKind, registerQuarantine, tableRowEffortValue, tableRowValue, workspaceContainmentValue } from "../src/quarantine.js";
import { InvalidAgentDefinitionError } from "../src/registry.js";
import { declarePremiseBreach, getTask, pickupTask, type RegisterTaskInput, registerTask } from "../src/tasks.js";
import { type ProviderUsageObservation, reportProviderUsage } from "../src/throttle.js";
import { FakeClock, FakeGitHubClient } from "./fakes.js";
import { decomposeTaskViaWorker, HOUR, HUMAN_WEBUI, interviewExaminee, markPickedUp } from "./harness.js";

// 使える実行設定が全部外れた行が、Provider ごとの理由を言う(ADR 0543 決定4)。2つの口に同じ一覧が出ることは human-reads.test.ts が言う(ADR 0107 決定3)。

let db: Db;
let clock: FakeClock;
let github: FakeGitHubClient;
let deps: Parameters<typeof readQueue>[0];
/** setup: どの task の agent もこの Provider を宣言している盤面にする。 */
const declare = (...providers: Provider[]) => {
  deps.taskExecutionCandidates = (task, leaveOut) => executionSettingsFor(db, { provider: providers }, task, leaveOut);
};
beforeEach(() => {
  db = openDb(":memory:");
  clock = new FakeClock();
  github = new FakeGitHubClient();
  deps = {
    db,
    clock,
    github,
    workspace: { name: "reef", path: "/reef", repo: "https://github.com/acme/widget.git" },
    defaultAgentName: "kipper",
    auditorName: "scallop",
    interviewerName: "urchin",
    issueContent: new IssueContentCache(db),
    queueFailuresJson: () => ({}),
    reclaim: { pendingReclaim: () => undefined },
    taskExecutionCandidates: () => [],
  };
  declare("anthropic", "openai");
});

const work = (more: Partial<RegisterTaskInput> = {}) =>
  registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c", tier: "standard", ...more }, clock.now(), ...HUMAN_WEBUI);
const inHours = (hours: number) => new Date(clock.now().getTime() + hours * HOUR);
/** setup: 使い切った窓は、reset で開く。 */
const full = (hours: number, model: string | null = null, window = "session") =>
  ({ window, model, usedPercent: 100, durationMs: 200 * HOUR, resetsAt: inHours(hours) });
const usage = (provider: Provider, status: ProviderUsageObservation["status"], ...windows: ProviderUsageObservation["windows"]) =>
  reportProviderUsage(db, { provider, status, plan: null, cliVersion: null, observedAt: clock.now(), windows });
const stop = (kind: QuarantineKind, value: string): string => {
  registerQuarantine(db, kind, value, "broken", clock.now());
  return openQuarantineQuestion(db, kind, value)!.id;
};
const addRow = (provider: Provider, tier: string, model: string) =>
  applyExecutionSettingsChange(db, { setting: "row", row: { provider, tier, model, effort: "medium", price_in: 1, price_out: 1 } }, "webui", clock.now());

const queued = async ({ id }: { id: string }) => {
  const { status, waiting_on } = (await readQueue(deps, {})).tasks.find((row) => row.id === id)!;
  return { status, waiting_on };
};
const detail = async ({ id }: { id: string }) => {
  const { status, waiting_on } = await readTask(deps, getTask(db, id)!, {});
  return { status, waiting_on };
};
const RUNS = { status: "todo", waiting_on: undefined };
const execution = (...any_of: [Provider, ...object[]][]) => ({ kind: "execution", any_of: any_of.map(([provider, ...all_of]) => ({ provider, all_of })) });
const opens = (hours: number) => ({ kind: "window", opens_at: inHours(hours).toISOString() });

it("全 entry が外れた行だけが、Provider ごとの理由を1件にまとめて、キューでも詳細でも言う。1つでも走れる Provider があれば todo のまま", async () => {
  const row = work();
  usage("anthropic", "unobservable");
  expect(await queued(row)).toEqual(RUNS);

  usage("openai", "observed", full(2));
  const waiting_on = [execution(["anthropic", { kind: "usage", status: "unobservable" }], ["openai", opens(2)])];
  expect(await queued(row)).toEqual({ status: "skipped", waiting_on });
  expect(await detail(row)).toEqual({ status: "todo", waiting_on });
});

it.each(["unauthorized", "unobservable", "absent"] as const)("使用量が %s の Provider は、古い窓の記録が閉じていても、読めないことだけを言う", async (status) => {
  declare("anthropic");
  const row = work();
  usage("anthropic", status, full(2), full(3, "opus"));

  expect((await queued(row)).waiting_on).toEqual([execution(["anthropic", { kind: "usage", status }])]);
});

it("開く時刻は、1つの候補を閉じる窓が全部開く時刻の、候補の中で最も早いもの", async () => {
  declare("anthropic");
  addRow("anthropic", "standard", "claude-sonnet-5-5");
  const row = work();
  usage("anthropic", "observed", full(1), full(9, "opus", "week"), full(4, "sonnet", "week"));

  expect((await queued(row)).waiting_on).toEqual([execution(["anthropic", opens(4)])]);
});

it.each<[QuarantineKind, string, object]>([
  ["providerAuth", "anthropic", {}],
  ["harnessContainment", "claude-code", { harness: "claude-code" }],
  ["harnessContainmentUnobservable", "claude-code", { harness: "claude-code" }],
  ["workerMcpReachability", "claude-code", { harness: "claude-code" }],
  ["workspaceContainment", workspaceContainmentValue("claude-code", "reef"), { harness: "claude-code", workspace: "reef" }],
  ["tableRow", tableRowValue("anthropic", "claude-opus-5-6"), { model: "claude-opus-5-6" }],
  ["tableRowEffort", tableRowEffortValue("anthropic", "claude-opus-5-6", "medium"), { model: "claude-opus-5-6", effort: "medium" }],
])("%s の Quarantine で外れた Provider は、その question と止まった資源の名前を言う", async (quarantine, value, subject) => {
  declare("anthropic");
  const row = work({ workspace: "reef" });
  const question_id = stop(quarantine, value);

  expect(await queued(row)).toEqual({ status: "skipped", waiting_on: [execution(["anthropic", { kind: "question", question_id, quarantine, ...subject }])] });
});

it("要求した段の行が無い Provider は、行が Quarantine 中の Provider と分けて言う", async () => {
  declare("anthropic", "moonshot");
  const row = work();
  const question_id = stop("tableRow", tableRowValue("anthropic", "claude-opus-5-6"));

  expect((await queued(row)).waiting_on).toEqual([
    execution(["anthropic", { kind: "question", question_id, quarantine: "tableRow", model: "claude-opus-5-6" }], ["moonshot", { kind: "no_tier_row", tier: "standard" }]),
  ]);
});

it("1つの Provider の候補ごとに理由が違えば両方を並べ、1つの候補を外す理由が複数なら1つの道にまとめる", async () => {
  declare("anthropic");
  addRow("anthropic", "standard", "claude-sonnet-5-5");
  const row = work();
  const question = { kind: "question", question_id: stop("tableRow", tableRowValue("anthropic", "claude-opus-5-6")), quarantine: "tableRow", model: "claude-opus-5-6" };
  usage("anthropic", "observed", full(4, "sonnet"));
  expect((await queued(row)).waiting_on).toEqual([execution(["anthropic", opens(4)], ["anthropic", question])]);

  usage("anthropic", "observed", full(4, "sonnet"), full(2, "opus"));
  expect((await queued(row)).waiting_on).toEqual([execution(["anthropic", opens(4)], ["anthropic", question, opens(2)])]);

  // Provider 全体の窓は答えた後も閉じているので、答えても早くならない道は言わない
  usage("anthropic", "observed", full(4));
  expect((await queued(row)).waiting_on).toEqual([execution(["anthropic", opens(4)])]);
});

it("実行設定の理由は、答える question の後、依存の前に並ぶ", async () => {
  github.scriptWaitingOn(49, [{ kind: "issue", repo: "acme/widget", number: 1 }]);
  const row = registerTask(db, { type: "work", workspace: "reef", github_issue_number: 49, issue_repo: "acme/widget", tier: "standard" }, clock.now(), ...HUMAN_WEBUI);
  stop("agent", "kipper");
  for (const provider of ["anthropic", "openai"] as const) usage(provider, "absent");

  expect((await queued(row)).waiting_on?.map(({ kind }) => kind)).toEqual(["question", "execution", "issue"]);
});

it("Interview の受験者は、対象の拒否の question を model の鍵も effort の鍵も言い、対象の Provider を agent が宣言していなければそう言う", async () => {
  // 対象は anthropic の claude-opus-5-6 / high で、表の行ではない
  const examinee = interviewExaminee(db, clock.now());
  const [provider, model, effort] = ["anthropic", "claude-opus-5-6", "high"] as const;
  expect(await queued(examinee)).toEqual(RUNS);

  declare("openai");
  expect((await queued(examinee)).waiting_on).toEqual([execution([provider, { kind: "undeclared" }])]);

  declare(provider);
  const [byModel, byEffort] = [stop("interviewTarget", tableRowValue(provider, model)), stop("interviewTargetEffort", tableRowEffortValue(provider, model, effort))];
  expect((await queued(examinee)).waiting_on).toEqual([
    execution([
      provider,
      { kind: "question", question_id: byModel, quarantine: "interviewTarget", model },
      { kind: "question", question_id: byEffort, quarantine: "interviewTargetEffort", model, effort },
    ]),
  ]);
});

it("Interview の受験者は、対象に開いた question と、対象の Provider を agent が宣言していないことを、1つの道に全部まとめて言う", async () => {
  const examinee = interviewExaminee(db, clock.now());
  const [provider, model] = ["anthropic", "claude-opus-5-6"] as const;
  const refused = { kind: "question", question_id: stop("interviewTarget", tableRowValue(provider, model)), quarantine: "interviewTarget", model };
  declare("openai");
  expect((await queued(examinee)).waiting_on).toEqual([execution([provider, refused, { kind: "undeclared" }])]);

  const contained = { kind: "question", question_id: stop("workspaceContainment", workspaceContainmentValue("claude-code", "reef")), quarantine: "workspaceContainment", harness: "claude-code", workspace: "reef" };
  expect((await queued(examinee)).waiting_on).toEqual([execution([provider, refused, { kind: "undeclared" }, contained])]);
});

it.each([
  ["担当の agent の定義が解決できない", new InvalidAgentDefinitionError("urchin", "no provider")],
  ["agent を引く読みが落ちた", new Error("the read broke")],
])("%s 受験者の行も、対象に開いた question は言う", async (_, failure) => {
  const examinee = interviewExaminee(db, clock.now());
  const [provider, model] = ["anthropic", "claude-opus-5-6"] as const;
  const question_id = stop("interviewTarget", tableRowValue(provider, model));
  deps.taskExecutionCandidates = () => {
    throw failure;
  };

  expect((await queued(examinee)).waiting_on).toEqual([execution([provider, { kind: "question", question_id, quarantine: "interviewTarget", model }])]);
});

it("担当の agent の定義が解決できない行は、実行設定で外れたと言わない", async () => {
  deps.taskExecutionCandidates = () => {
    throw new InvalidAgentDefinitionError("kipper", "no provider");
  };
  expect(await queued(work())).toEqual(RUNS);
});

it("子を待つ行は実行設定の理由を言わず、早期統合復帰の親は blocked のまま言う(ADR 0543 決定9)", async () => {
  const parent = work();
  markPickedUp(db, parent.id, clock.now());
  const [child] = decomposeTaskViaWorker(db, getTask(db, parent.id)!, { reason: "split", children: [{ title: "part", purpose: "p", completion_criteria: "c" }] }, "kipper", clock.now());
  for (const provider of ["anthropic", "openai"] as const) usage(provider, "absent");

  expect(await queued(parent)).toEqual({ status: "blocked", waiting_on: undefined });

  declarePremiseBreach(db, pickupTask(db, child!, "kipper", clock.now())!, "the split was wrong", "kipper", clock.now(), "worker");
  const waiting_on = [execution(["anthropic", { kind: "usage", status: "absent" }], ["openai", { kind: "usage", status: "absent" }])];
  expect(await queued(parent)).toEqual({ status: "blocked", waiting_on });
  expect(await detail(parent)).toEqual({ status: "blocked", waiting_on });
});
