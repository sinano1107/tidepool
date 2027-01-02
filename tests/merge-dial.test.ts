import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { CountedIdentity } from "../src/commit-references.js";
import { git as boardGit } from "../src/git.js";
import { issueRepoOf, registerTask } from "../src/tasks.js";
import {
  AS_AGENT,
  addTaskChange,
  api,
  attachChild,
  bootTidepool,
  callAsTask,
  checkoutOf,
  commitWork,
  completeIntegrationReviews,
  completeViaMcp,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  HUMAN_WEBUI,
  makeLandingWorkspace,
  mcpClient,
  questions,
  REVIEW_COMPLETION,
  registerWork,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

it("completing a work task under the escalate merge dial registers a merge-decision question referencing the opened PR", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "CODEOWNERS", "* @maintainer\n");

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  const res: any = await client.callTool({
    name: "complete_task",
    arguments: WORK_COMPLETION,
  });
  expect(res.isError ?? false).toBe(false);
  await client.close();
  await completeIntegrationReviews(t, task.id);

  expect(t.github.requests).toHaveLength(1);

  const done = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json;
  expect(done.pr_number).toBe(1);

  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  const question = board.find((x: any) => x.type === "question" && x.parent_id === null);
  expect(question).toBeDefined();
  expect(question.purpose).toContain("CODEOWNERS");
  expect(question.question_items[0].options).toEqual(["merge", "hold"]);
  expect(question.question_items[0].recommendation).toBe("merge");
});

it("completing a work task under the external merge dial opens the PR and stops there — no question, nothing queued for the unattended poll (ADR 0079)", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "external", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "CODEOWNERS", "* @maintainer\n");

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();
  await completeIntegrationReviews(t, task.id);

  expect(t.github.requests).toHaveLength(1);
  const done = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json;
  expect(done.pr_number).toBe(1);

  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.filter((x: any) => x.type === "question")).toEqual([]);

  // the merge lives on GitHub's own PR surface: no unattended merge is queued
  // either, so the poll must stay idle rather than merge behind the human
  t.github.scriptCiStatus("success");
  await t.clock.advance(60 * 1000);
  expect(t.github.merged).toEqual([]);
});

it("completing a work task under a code-built profile carrying no dial opens the PR without any merge-decision question (the reviewer floor's shape — registry profiles must declare one)", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({ workspace: ws });
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  addTaskChange(checkoutOf(t.db, task.id), task.id);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();
  await completeIntegrationReviews(t, task.id);

  expect(t.github.requests).toHaveLength(1);
  const done = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json;
  expect(done.pr_number).toBe(1);

  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.filter((x: any) => x.type === "question")).toEqual([]);
});

async function completeUnderEscalate(t: Tidepool) {
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  addTaskChange(checkoutOf(t.db, task.id), task.id);
  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();
  await completeIntegrationReviews(t, task.id);
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  const question = board.find((x: any) => x.type === "question");
  return { task, question };
}

it("answering a merge-decision question with \"merge\" while CI is green performs the actual merge", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  const { question } = await completeUnderEscalate(t);
  t.github.scriptCiStatus("success");

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["merge"],
  });
  expect(answered.status).toBe(200);
  expect(answered.json.settled_by_observation).toBeNull();

  expect(t.github.merged).toEqual([{ path: ws.path, number: 1 }]);

  const answeredQuestion = (await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json;
  expect(answeredQuestion.status).toBe("done");
  expect(answeredQuestion.question_answer).toEqual(["merge"]);
  // 人間が答えた question は観測で閉じたものではない
  expect(answeredQuestion.settled_by_observation).toBeNull();
});

it("answering \"merge\" while CI is not green is rejected, and the question stays open to retry", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  const { question } = await completeUnderEscalate(t);
  t.github.scriptCiStatus("pending");

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["merge"],
  });
  expect(answered.status).toBe(409);

  expect(t.github.merged).toEqual([]);

  const stillOpen = (await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json;
  expect(stillOpen.status).toBe("todo");
});

it("a malformed POST (answer count mismatch) to an open merge question is rejected before any CI check or merge (issue #111)", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  const { question } = await completeUnderEscalate(t);
  t.github.scriptCiStatus("success");

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["merge", "x"],
  });
  expect(answered.status).toBe(409);

  // before issue #111 this ran the live CI check and the real merge before
  // answerQuestion's own length validation ever threw — leaving GitHub
  // actually merged while the board recorded nothing
  expect(t.github.ciChecks).toEqual([]);
  expect(t.github.merged).toEqual([]);

  const stillOpen = (await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json;
  expect(stillOpen.status).toBe("todo");
});

it("answering \"hold\" resolves the question without checking CI or merging", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  const { question } = await completeUnderEscalate(t);

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["hold"],
  });
  expect(answered.status).toBe(200);

  expect(t.github.ciChecks).toEqual([]);
  expect(t.github.merged).toEqual([]);
});

it("盤面の外で先に merge された PR の merge question は、「merge」回答が CI ゲートより先に観測へ変換されて決着する(ADR 0079 決定3)", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  const { question } = await completeUnderEscalate(t);
  t.github.scriptMergedOutside(1);
  // merge 済み PR は CI が赤/pending でも観測決着に到達しなければならない
  t.github.scriptCiStatus("pending");

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["merge"],
  });
  // 座礁(DomainError)ではなく、決着として受理され、応答は行と同じ観測の印を持つ(ADR 0265 決定7)
  expect(answered.status).toBe(200);
  expect(answered.json).toMatchObject({ id: question.id, status: "done", settled_by_observation: "pr_merge_observed" });

  expect(t.github.ciChecks).toEqual([]);
  expect(t.github.merged).toEqual([]);

  const settled = (await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json;
  expect(settled.status).toBe("done");
  expect(settled.settled_by_observation).toBe("pr_merge_observed");
});

it("同じ question に「hold」で回答しても観測決着になり、hold は決定として記録されない(ADR 0079 決定3)", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  const { question } = await completeUnderEscalate(t);
  t.github.scriptMergedOutside(1);

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["hold"],
  });
  expect(answered.status).toBe(200);

  const settled = (await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json;
  expect(settled.status).toBe("done");
  // 誰も決めていない: 保留の決定が事後に捏造されてはならない
  expect(settled.question_answer).toBeNull();
});

const MINUTE = 60 * 1000;

const SCAN = 10 * 60 * 1000;

it("a PR changing a workflow asks at PR open even under auto_if_ci_green", async () => {
  const { workspace } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "change the release workflow");
  const checkout = checkoutOf(t.db, task.id);
  const path = ".github/workflows/release.yml";
  mkdirSync(dirname(join(checkout, path)), { recursive: true });
  commitWork(checkout, path, "name: Release\n");
  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);

  expect(await questions(t)).toMatchObject([
    { status: "todo", question_pending_merge_pr: 1, purpose: expect.stringContaining(path) },
  ]);
  t.github.scriptCiStatus("success");
  await t.clock.advance(MINUTE);
  expect(t.github.merged).toEqual([]);
});

it("the CI tick asks about a human merge path added by a repair after the PR was queued", async () => {
  const { workspace } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }),
  });
  const root = await registerWork(t, "ship before a repair is needed");
  addTaskChange(checkoutOf(t.db, root.id), root.id);
  await completeViaMcp(t, root.id);
  await completeIntegrationReviews(t, root.id);
  expect(await questions(t)).toEqual([]);
  t.github.scriptCiStatus("pending");

  const repair = attachChild(t, root.id, "repair CODEOWNERS");
  const review = attachChild(t, repair.id, "check the repair", "human");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, repair.id), "CODEOWNERS", "* @maintainer\n");
  await completeViaMcp(t, repair.id);
  await api(t.baseUrl, "POST", `/api/tasks/${review.id}/complete`, { conclusion: "done" });
  expect(git(workspace.head_repo!, "show", `task/${root.id}:CODEOWNERS`)).toBe("* @maintainer");
  expect(await questions(t)).toEqual([]);

  t.github.scriptCiStatus("success");
  await t.clock.advance(MINUTE);
  expect(await questions(t)).toMatchObject([
    { status: "todo", question_pending_merge_pr: 1, purpose: expect.stringContaining("CODEOWNERS") },
  ]);
  expect(t.github.merged).toEqual([]);
});

it("the CI tick asks when the diff of the pushed PR head cannot be read", async () => {
  const { workspace } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "ship the feature");
  addTaskChange(checkoutOf(t.db, task.id), task.id);
  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);
  expect(await questions(t)).toEqual([]);

  // Leave the PR head commit readable and green, but remove its tree from the board's cache.
  const tree = git(workspace.head_repo!, "rev-parse", `task/${task.id}^{tree}`);
  const object = join(workspace.path, ".git", "objects", tree.slice(0, 2), tree.slice(2));
  renameSync(object, join(workspace.path, ".git", "missing-pr-tree"));
  t.github.scriptCiStatus("success");
  await t.clock.advance(MINUTE);

  expect(await questions(t)).toMatchObject([
    { status: "todo", question_pending_merge_pr: 1, purpose: expect.stringContaining("could not compare this PR head") },
  ]);
  expect(t.github.merged).toEqual([]);
});

it.each(["at PR open", "at the CI tick"])("the base GitHub returns for the PR governs %s even if the board's cached base is stale", async (when) => {
  const { workspace } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "ship the feature");
  const checkout = checkoutOf(t.db, task.id);
  commitWork(checkout, "CODEOWNERS", "* @maintainer\n");
  const liveBase = git(checkout, "rev-parse", "HEAD");
  git(checkout, "rm", "CODEOWNERS");
  commitWork(checkout, "feature.txt", "finished\n");
  // Advance the remote base while leaving the board's copy at the original base.
  const advanceBase = () => git(workspace.repo!, "fetch", "--quiet", workspace.head_repo!, `${liveBase}:refs/heads/main`);
  if (when === "at PR open") {
    const create = t.github.createPullRequest.bind(t.github);
    t.github.createPullRequest = async (input) => {
      advanceBase();
      return create(input);
    };
  }
  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);

  if (when === "at the CI tick") {
    expect(await questions(t)).toEqual([]);
    advanceBase();
    t.github.scriptCiStatus("success");
    await t.clock.advance(MINUTE);
  }

  expect(await questions(t)).toMatchObject([
    { status: "todo", question_pending_merge_pr: 1, purpose: expect.stringContaining("CODEOWNERS") },
  ]);
  expect(t.github.merged).toEqual([]);
});

it("the CI tick asks when the base GitHub returns starts importing a guide changed by a queued PR", async () => {
  const { workspace, publish } = await makeLandingWorkspace("live-instruction-import");
  t = await bootTidepool({
    workspace,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "update the guide");
  commitWork(checkoutOf(t.db, task.id), "guide.md", "How to use the workspace.\n");
  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);
  expect(t.github.requests).toHaveLength(1);
  expect(await questions(t)).toEqual([]);

  const cachedBase = git(workspace.path, "rev-parse", "refs/remotes/origin/main");
  publish("CLAUDE.md", "@guide.md\n", "Use the guide as instructions");
  git(workspace.path, "fetch", "--no-write-fetch-head", "--no-tags", "--refmap=", workspace.repo!, "main");
  expect(git(workspace.path, "rev-parse", "refs/remotes/origin/main")).toBe(cachedBase);
  t.github.scriptCiStatus("success");
  await t.clock.advance(MINUTE);

  expect(await questions(t)).toMatchObject([
    { status: "todo", question_pending_merge_pr: 1, purpose: expect.stringContaining('This PR changes paths that require a human merge. "guide.md".') },
  ]);
  expect(t.github.merged).toEqual([]);
});

it("a replacement merge question names human merge paths in the outside head it asks about", async () => {
  const { workspace } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  const { task, question } = await completeUnderEscalate(t);
  const clone = await tempDir("tidepool-outside-head-");
  const branch = `task/${task.id}`;
  git(clone, "clone", "--branch", branch, workspace.head_repo!, ".");
  commitWork(clone, "CODEOWNERS", "* @maintainer\n");
  git(clone, "push", "origin", branch);

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["merge"] });

  expect(answered.status).toBe(409);
  const open = (await questions(t)).filter((candidate) => candidate.status === "todo");
  expect(open).toMatchObject([{ question_pending_merge_pr: 1, purpose: expect.stringContaining("CODEOWNERS") }]);
  expect(open[0].id).not.toBe(question.id);
});

it.each([
  ["missing", undefined, "could not compare this PR head"],
  ["retargeted", "different-base", 'This PR targets "different-base"'],
] as const)("the CI tick asks about a %s PR base instead of using the cached protected branch", async (_, branch, explanation) => {
  const { workspace } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "ship the feature");
  addTaskChange(checkoutOf(t.db, task.id), task.id);
  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);
  const read = t.github.readPullRequest.bind(t.github);
  t.github.readPullRequest = async (ref) => {
    const pr = await read(ref);
    if (pr.state === "unreadable") return pr;
    return { ...pr, base: branch === undefined ? undefined : { branch, sha: pr.base!.sha } };
  };
  await t.clock.advance(MINUTE);

  expect(await questions(t)).toMatchObject([
    { status: "todo", question_pending_merge_pr: 1, purpose: expect.stringContaining(explanation) },
  ]);
  expect(t.github.merged).toEqual([]);
});

it("a queued PR stays external if the dial changes during merge token acquisition", async () => {
  const { workspace } = await makeLandingWorkspace("sandbox");
  let merge: "auto_if_ci_green" | "external" = "auto_if_ci_green";
  t = await bootTidepool({ workspace, resolveAuthority: () => ({ name: "standard", guidance: "", merge, outward_ceiling: "read" }) });
  const task = await registerWork(t, "ship the feature");
  addTaskChange(checkoutOf(t.db, task.id), task.id);
  await completeViaMcp(t, task.id);
  await completeIntegrationReviews(t, task.id);

  const prepareMerge = t.github.prepareMerge.bind(t.github);
  t.github.prepareMerge = async (ref) => {
    merge = "external";
    return prepareMerge(ref);
  };
  await t.clock.advance(MINUTE);

  const events = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}/events`)).json;
  expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "auto_merge_withdrawn" })]));
  expect(await questions(t)).toEqual([]);
  expect(t.github.merged).toEqual([]);
});

it.each([
  ["merge", "scriptMergedOutside", "pr_merge_observed"],
  ["close", "scriptClosedOutside", "pr_close_observed"],
] as const)("open な merge question の PR が盤面の外で %s されていたら、独自の遅い走査が1 tick 以内に観測決着させ、行はその観測の印を持つ(ADR 0079 決定3 / ADR 0265 決定7)", async (_, script, mark) => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  const { question } = await completeUnderEscalate(t);
  t.github[script](1);
  const readsAtOpen = t.github.stateChecks.length;

  // 60秒面は一切広げない — CI poll の周期では走査は動かない
  await t.clock.advance(MINUTE);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.status).toBe("todo");
  expect(t.github.stateChecks).toHaveLength(readsAtOpen);

  await t.clock.advance(SCAN);

  const settled = (await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json;
  expect(settled.status).toBe("done");
  expect(settled.question_answer).toBeNull();
  expect(settled.settled_by_observation).toBe(mark);
  expect(t.github.merged).toEqual([]);
});

it("盤面の名義の merge(根の pr_merged)で回答の記録なしに閉じた merge question は、外の merge と別の印を持つ(ADR 0265 決定5 / 決定7)", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  const { question } = await completeUnderEscalate(t);
  // 盤面が merge した直後に落ち、回答の記録だけが失われた形(#1820): GitHub 上は盤面の名義で merge 済み、遅い走査が読む
  t.github.scriptMergedByBoard(1);
  await t.clock.advance(SCAN);

  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json).toMatchObject({
    status: "done",
    question_answer: null,
    settled_by_observation: "pr_merged",
  });
});

it("走査中に1枚の PR が読めなくても、走査は倒れず残りの question を観測する(快適性の機構は盤面を落とせない)", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  await completeUnderEscalate(t);
  await completeUnderEscalate(t);
  const questions = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter((x: any) =>
    x.title.startsWith("merge PR"),
  );
  expect(questions).toHaveLength(2);

  // 網が届かない PR が先頭に来る(Pi のオフライン耐性)
  t.github.scriptStateReadFailure(1, new Error("gh: could not reach github.com"));
  t.github.scriptMergedOutside(2);

  await t.clock.advance(SCAN);

  const byPr = async (n: number) =>
    (await api(t.baseUrl, "GET", `/api/tasks/${questions.find((q: any) => q.title.includes(`#${n}`)).id}`))
      .json;
  expect((await byPr(1)).status).toBe("todo");
  expect((await byPr(2)).status).toBe("done");
});

// 盤面の配線: 外の merge の走査の間隔が `external` の PR の conflict の読み(ADR 0482 決定9)に届く。読みの振る舞いは landing-conflicting-pr.test.ts が持つ
it("external の PR は open な merge question を残さず、外の merge の走査がその PR の状態を読む", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "external", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  addTaskChange(checkoutOf(t.db, task.id), task.id);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();
  await completeIntegrationReviews(t, task.id);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.pr_number).toBe(1);

  await t.clock.advance(SCAN);

  expect(t.github.stateChecks.map(({ number }) => number)).toEqual([1]);
});

it("a low-risk task under auto_if_ci_green queues for auto-merge instead of asking, then merges once the poll sees CI green", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  addTaskChange(checkoutOf(t.db, task.id), task.id);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();
  await completeIntegrationReviews(t, task.id);

  // no question yet — it's queued for the poll, not asked
  let board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.filter((x: any) => x.type === "question")).toEqual([]);
  expect(t.github.merged).toEqual([]);

  t.github.scriptCiStatus("pending");
  await t.clock.advance(MINUTE);
  expect(t.github.merged).toEqual([]);
  board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.filter((x: any) => x.type === "question")).toEqual([]);

  t.github.scriptCiStatus("success");
  await t.clock.advance(MINUTE);
  expect(t.github.merged).toEqual([{ path: ws.path, number: 1 }]);

  const events = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}/events`)).json;
  expect(events.filter((e: any) => e.kind === "pr_merged")).toEqual([
    expect.objectContaining({
      actor_id: "tidepool",
      origin: "board",
      payload: { kind: "pr_merged", pr_number: 1, head: expect.any(String) },
    }),
  ]);
});

/** ADR 0471 決定2: merge の直前の検査は agent と盤面の身元の commit を数える —— `identity` の名義で包まれていない参照を記録する。 */
async function completeWithRecordedReferences(task: { id: string }, identity: CountedIdentity = "agent") {
  await t.clock.advance(HOUR);
  const checkout = checkoutOf(t.db, task.id);
  const message = ["commit", "--quiet", "--allow-empty", "--no-verify", "-m", "Ship the feature", "-m", "Closes #12"];
  if (identity === "board") boardGit(checkout, ...message);
  else {
    git(checkout, ...AS_AGENT, ...message);
  }
  const sha = git(checkout, "rev-parse", "HEAD");
  writeFileSync(join(checkout, "notes.txt"), "half-finished notes\n");
  expect((await callAsTask(t, task.id, "escalate", {
    context: "choose a format for the notes",
    questions: [{ title: "which format?", options: ["plain", "markdown"], recommendation: "plain" }],
  })).isError ?? false).toBe(false);
  const question = (await questions(t)).find((q) => q.parent_id === task.id);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["plain"] })).status).toBe(200);
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, task.id), "notes.txt", "finished notes\n");
  expect((await completeViaMcp(t, task.id)).isError ?? false).toBe(false);
  await completeIntegrationReviews(t, task.id);
  return sha;
}

it.each([
  { identity: "agent", advanced: false },
  { identity: "agent", advanced: true },
  { identity: "board", advanced: false },
] as const)("green CI hands recorded $identity references to a human (protected branch advanced: $advanced)", async ({ identity, advanced }) => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "ship the feature");
  const sha = await completeWithRecordedReferences(task, identity);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${task.id}`)).json.landing_state).toBe("auto_merge_queue");
  const prepareMerge = vi.spyOn(t.github, "prepareMerge");
  t.github.scriptCiStatus("success");
  if (advanced) {
    await advanceLiveProtectedBranch(ws.repo!);
    ciTestedLiveTip(ws, task.id);
  }
  await t.clock.advance(MINUTE);

  expect(prepareMerge).not.toHaveBeenCalled();
  expect(t.github.merged).toEqual([]);
  const question = (await questions(t)).find((q) => q.status === "todo" && q.title.startsWith("merge PR #1"));
  expect(question?.purpose).toContain(`${sha} Ship the feature`);
  expect(question?.purpose).toContain("#12");
  expect(question?.question_items[0].recommendation).toBe("hold");
  await t.clock.advance(MINUTE);
  expect(t.github.merged).toEqual([]);

  expect((await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["merge"] })).status).toBe(200);
  expect(t.github.merged).toEqual([{ path: ws.path, number: 1 }]);
});

async function advanceLiveProtectedBranch(repo: string) {
  const clone = await tempDir("tidepool-live-protected-");
  git(clone, "clone", repo, ".");
  commitWork(clone, "another-change.txt", "already landed\n");
  git(clone, "push", "origin", "main");
}

/** The task's PR has green CI that tested its head with the live protected branch, so a merge does not retest it (ADR 0529 決定1). */
function ciTestedLiveTip(ws: { repo?: string; head_repo?: string }, taskId: string) {
  const [head, tip] = [git(ws.head_repo!, "rev-parse", `task/${taskId}`), git(ws.repo!, "rev-parse", "main")];
  t.github.scriptChecks([{ name: "test", verdict: "SUCCESS", runId: "1", jobId: "11" }]);
  t.github.scriptJobLogs({ "11": `HEAD is now at abc Merge ${head} into ${tip}` });
}

it.each([false, true])("the initial escalate question names recorded agent references (protected branch advanced: %s)", async (advanced) => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  if (advanced) {
    const create = t.github.createPullRequest.bind(t.github);
    vi.spyOn(t.github, "createPullRequest").mockImplementationOnce(async (input) => {
      await advanceLiveProtectedBranch(ws.repo!);
      return create(input);
    });
  }
  const task = await registerWork(t, "ship the feature");
  const sha = await completeWithRecordedReferences(task);

  // The pass that opens the PR is not awaited by the completion, and an advanced base makes it fetch before it asks (#4555)
  const question = await vi.waitFor(async () => {
    const found = (await questions(t)).find((q) => q.status === "todo" && q.title.startsWith("merge PR #1"));
    expect(found).toBeDefined();
    return found;
  }, { timeout: 10_000 });
  expect(question?.purpose).toContain(`${sha} Ship the feature`);
  expect(question?.purpose).toContain("#12");
  if (advanced) ciTestedLiveTip(ws, task.id);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["merge"] })).status).toBe(200);
  expect(t.github.merged).toEqual([{ path: ws.path, number: 1 }]);
});

it("a human can merge after the live protected branch advances beyond the board's cached copy", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  const { task, question } = await completeUnderEscalate(t);
  await advanceLiveProtectedBranch(ws.repo!);
  ciTestedLiveTip(ws, task.id);

  expect((await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["merge"] })).status).toBe(200);
  expect(t.github.merged).toEqual([{ path: ws.path, number: 1 }]);
});

it("a board-pushed repair with new commit references requires a fresh merge answer", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  const { task, question } = await completeUnderEscalate(t);
  const repair = attachChild(t, task.id, "repair the feature");
  const sha = await completeWithRecordedReferences(repair);
  expect(t.github.pushes).toHaveLength(1);

  const answer = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["merge"] });

  expect(answer.status).toBe(409);
  expect(t.github.merged).toEqual([]);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.status).toBe("done");
  const replacement = (await questions(t)).find((q) => q.status === "todo" && q.title.startsWith("merge PR #1"));
  expect(replacement?.purpose).toContain(`${sha} Ship the feature — #12`);
  expect((await api(t.baseUrl, "POST", `/api/tasks/${replacement.id}/answer`, { answers: ["merge"] })).status).toBe(200);
  expect(t.github.merged).toEqual([{ path: ws.path, number: 1 }]);
});

// ADR 0462 決定4: merge commit の文そのものは tests/github-client.test.ts が持つ
it.each(["auto_if_ci_green", "escalate"] as const)("a merge under %s passes the root's issue number for the merge commit text", async (merge) => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge, outward_ceiling: "read" }),
  });
  t.github.scriptIssue(49, { title: "fix login", body: "steps", comments: [] });
  const root = registerTask(t.db, { type: "work", workspace: ws.name, github_issue_number: 49, issue_repo: issueRepoOf(ws) }, t.clock.now(), ...HUMAN_WEBUI);
  await t.clock.advance(HOUR);
  addTaskChange(checkoutOf(t.db, root.id), root.id);
  await completeViaMcp(t, root.id);
  await completeIntegrationReviews(t, root.id);
  const prepareMerge = vi.spyOn(t.github, "prepareMerge");

  t.github.scriptCiStatus("success");
  if (merge === "escalate") {
    const [question] = await questions(t);
    expect((await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["merge"] })).status).toBe(200);
  } else {
    await t.clock.advance(MINUTE);
  }

  expect(t.github.merged).toEqual([{ path: ws.path, number: 1 }]);
  expect(prepareMerge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ number: 1, issueNumber: 49 }));
});

it("CI 待ち行の PR が盤面の外で merge されていたら、次の poll tick で観測記録つきに行がクリアされ、リトライが止まる(ADR 0079 決定3)", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  addTaskChange(checkoutOf(t.db, task.id), task.id);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();
  await completeIntegrationReviews(t, task.id);

  t.github.scriptMergedOutside(1);
  t.github.scriptCiStatus("success");
  await t.clock.advance(MINUTE);

  expect(t.github.merged).toEqual([]);
  const events = (await api(t.baseUrl, "GET", `/api/tasks/${task.id}/events`)).json;
  expect(events.filter((e: any) => e.kind === "pr_merge_observed")).toEqual([
    expect.objectContaining({ payload: { kind: "pr_merge_observed", pr_number: 1, head: expect.any(String) } }),
  ]);
  expect(events.filter((e: any) => e.kind === "pr_merged")).toEqual([]);

  // 行が消えているので、次の tick はこの PR について GitHub に一切触れない
  const before = t.github.ciChecks.length;
  await t.clock.advance(MINUTE);
  expect(t.github.ciChecks).toHaveLength(before);
});

// ADR 0516 決定5: the board's own head failing as code is repaired under the root, not asked about
it("a CI code failure during the auto_if_ci_green poll registers a CI repair under the root instead of merging or asking", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }),
  });
  const task = await registerWork(t, "ship the feature");
  await t.clock.advance(HOUR);
  addTaskChange(checkoutOf(t.db, task.id), task.id);

  const client = await mcpClient(t.mcpBaseUrl, task.id);
  await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();
  await completeIntegrationReviews(t, task.id);

  t.github.scriptCiStatus("failure");
  await t.clock.advance(MINUTE);

  expect(t.github.merged).toEqual([]);
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(board.filter((x: any) => x.type === "question")).toEqual([]);
  expect(board.filter((x: any) => x.type === "work" && x.parent_id === task.id)).toHaveLength(1);
});

it("a risky decomposed child merges back, then its root integration PR asks for approval instead of auto-merge", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "auto_if_ci_green", outward_ceiling: "read" }),
  });
  const parent = await registerWork(t, "parent");
  await t.clock.advance(HOUR); // parent picked up

  const parentClient = await mcpClient(t.mcpBaseUrl, parent.id);
  await parentClient.callTool({
    name: "decompose",
    arguments: {
      reason: "this piece touches prod data",
      children: [
        {
          title: "risky child",
          purpose: "touch prod data",
          completion_criteria: "prod data is updated",
          risk_flag: true,
        },
      ],
    },
  });
  await parentClient.close();

  const riskQuestion = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (x: any) => x.type === "question" && x.parent_id === parent.id,
  );
  await api(t.baseUrl, "POST", `/api/tasks/${riskQuestion.id}/answer`, { answers: ["approve"] });

  await t.clock.advance(HOUR); // risky child picked up
  const child = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (x: any) => x.title === "risky child",
  );
  addTaskChange(checkoutOf(t.db, child.id), child.id);
  const childClient = await mcpClient(t.mcpBaseUrl, child.id);
  await childClient.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await childClient.close();

  // The child returns to the parent's integration branch without its own PR.
  expect(t.github.requests).toEqual([]);

  await t.clock.advance(HOUR); // parent resumes for integration
  const resumedParent = await mcpClient(t.mcpBaseUrl, parent.id);
  await resumedParent.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await resumedParent.close();

  // risk_flag forces a completion review on both the child and the (now risky)
  // parent; the integration's landing waits for every one of them (ADR 0092).
  expect(t.github.requests).toEqual([]);
  for (const reviewed of [child.id, parent.id]) {
    const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
      (x: any) => x.type === "review" && x.parent_id === reviewed,
    );
    await api(t.baseUrl, "POST", `/api/tasks/${review.id}/move`, { after: null });
    await t.clock.advance(HOUR); // the review is picked up
    const reviewClient = await mcpClient(t.mcpBaseUrl, review.id);
    await reviewClient.callTool({ name: "complete_task", arguments: REVIEW_COMPLETION });
    await reviewClient.close();
  }

  // The approved child's risk propagated to the parent, so the one integration
  // PR asks right away and is never queued for the unattended poll.
  expect(t.github.requests).toHaveLength(1);
  expect(t.github.requests[0]?.branch).toBe(`task/${parent.id}`);
  const board = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  const mergeQuestion = board.find(
    (x: any) => x.type === "question" && x.title.startsWith("merge PR"),
  );
  expect(mergeQuestion).toBeDefined();
  expect(mergeQuestion.question_items[0].options).toEqual(["merge", "hold"]);

  await t.clock.advance(MINUTE); // the auto-merge poll ticks; nothing was queued
  expect(t.github.merged).toEqual([]);
});

it("a settled merge-decision question cannot be re-answered into a merge", async () => {
  const { workspace: ws } = await makeLandingWorkspace("sandbox");
  t = await bootTidepool({
    workspace: ws,
    resolveAuthority: () => ({ name: "standard", guidance: "", merge: "escalate", outward_ceiling: "read" }),
  });
  const { question } = await completeUnderEscalate(t);
  await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["hold"],
  });
  t.github.scriptCiStatus("success");

  const answered = await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, {
    answers: ["merge"],
  });

  // the hold decision is final: the late "merge" must be rejected before its
  // side effect, not after — no CI check runs, no merge happens
  expect(answered.status).toBe(409);
  expect(t.github.ciChecks).toEqual([]);
  expect(t.github.merged).toEqual([]);
});
