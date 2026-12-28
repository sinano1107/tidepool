import { expect, it, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import type { AgentView } from "../src/agent-create.js";
import { openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import { BOARD_APP_LOGIN, type IssueListItem } from "../src/github.js";
import { type GitHubVerbCallInputs, type GitHubVerbInput, githubVerbCalls, githubVerbSurface, githubWrites, githubWritesShownTo, issueDependencyWrites, runGitHubVerb } from "../src/github-verbs.js";
import { issueVersionOf, recordDoorComment } from "../src/issue-trust.js";
import { surfacedGitHubOperations } from "../src/mcp.js";
import { type AuthorityProfile, UnknownAgentError } from "../src/registry.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { expandIssue, getTask, listChildren, registerTask, type Task } from "../src/tasks.js";
import { UnknownWorkspaceError } from "../src/workspace.js";
import { FakeGitHubClient } from "./fakes.js";
import { completeOnTaskBranch, HUMAN_WEBUI, humanDecomposeTaskViaWebui, markPickedUp, recordTaskBranchCreated } from "./harness.js";

// GitHub の verb の domain 層: 開いた操作を運ぶ verb の面、伏せる理由の分類、1呼び出し1行の記録(書き込みの行の欄)、起票に添えた依存の
// edge の応答と記録、開いていない操作の欄の拒否、続きの並び。面に無い verb の床の拒否と、面が tools/list に届く配線は盤面境界(github-verbs.test.ts)が言う。
const NOW = new Date("2026-12-03T00:00:00.000Z");
const DECLARED = { name: "widget", path: "/workspaces/widget", repo: "https://github.com/acme/widget.git" };
const READER: AuthorityProfile = { name: "reader", guidance: "", assignable_to: [], merge: "escalate", outward_ceiling: "read" };
const INPUTS: GitHubVerbCallInputs = { requested: ["issue_list", "issue_view"], profile: READER, workspace: DECLARED, identity: true, author: { name: "crab" } };
const WRITE_INPUTS: GitHubVerbCallInputs = { ...INPUTS, requested: ["issue_view", "issue_create", "issue_comment"], profile: { ...READER, outward_ceiling: "external_write" } };

function pickedUpWork(parentRepo?: string) {
  const db = openDb(":memory:");
  const parent =
    parentRepo === undefined
      ? undefined
      : registerTask(db, { type: "work", workspace: "widget", github_issue_number: 49, issue_repo: parentRepo, assignee: HUMAN_ACTOR_ID }, NOW, ...HUMAN_WEBUI);
  const task = registerTask(
    db,
    { type: "work", title: "t", purpose: "p", completion_criteria: "c", ...(parent ? { parent_id: parent.id, decompose_reason: "split" } : { workspace: "widget" }) },
    NOW,
    ...HUMAN_WEBUI,
  );
  return { db, task, session: markPickedUp(db, task.id, NOW, "crab") };
}

it("開いた操作を運ぶ verb だけが面に出て、伏せた記録は持たない(ADR 0495 決定2)", () => {
  const { db, task } = pickedUpWork();
  expect(githubVerbSurface(db, task, { ...INPUTS, requested: ["issue_list", "issue_create"] })).toEqual({ operations: ["issue_list"], verbs: ["gh_issue_list"] });
});

it("gh_issue_create は、依存の追加だけを開いても面に出ない —— 起票そのものの操作が要る", () => {
  const { db, task } = pickedUpWork();
  expect(githubVerbSurface(db, task, { ...WRITE_INPUTS, requested: ["dependency_add"] }).verbs).toEqual(["gh_issue_edit"]);
  expect(githubVerbSurface(db, task, { ...WRITE_INPUTS, requested: ["issue_create", "dependency_add"] }).verbs).toEqual(["gh_issue_create", "gh_issue_edit"]);
});

// ADR 0495 決定2: 開いていない操作の欄は、渡されれば要る操作を理由に床で拒む
it.each([{ blocked_by: [7] }, { blocking: [7] }])("依存の追加が開いていない session の起票に %o を渡すと、要る操作を理由に拒まれて何も起票されない", async (edges) => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  github.scriptIssue(7, { title: "waiting", body: "b", comments: [] });
  const refusal = "blocked_by and blocking need the GitHub operation dependency_add, which is not open in this session; no issue was created";

  await expect(
    runGitHubVerb({ db, task, inputsOf: () => WRITE_INPUTS, github, sessionId: session, call: { verb: "gh_issue_create", args: { title: "t", body: "b", ...edges } }, now: () => NOW }),
  ).rejects.toThrow(new DomainError(refusal));

  expect(github.issueCreates).toEqual([]);
  expect(githubVerbCalls(db, task.id)).toMatchObject([{ outcome: "refused", detail: refusal }]);
});

const DEPENDENCY_INPUTS: GitHubVerbCallInputs = { ...WRITE_INPUTS, requested: ["issue_create", "dependency_add"] };

// ADR 0495 決定6: edge には本文が無く帰属の段落が付かない —— 相手の issue から、張った task・session・agent を記録で引く
it("起票と同時に blocked_by と blocking の edge が張られ、相手の issue から、張った task と session と agent を1本ずつ引ける", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  for (const number of [7, 8, 9]) github.scriptIssue(number, { title: `issue ${number}`, body: "b", comments: [] });

  const created = await runGitHubVerb({
    db, task, inputsOf: () => DEPENDENCY_INPUTS, github, sessionId: session, now: () => NOW,
    call: { verb: "gh_issue_create", args: { title: "parser bug", body: "steps", blocked_by: [7, 7], blocking: [8] } },
  });
  // 後の session が拾っても、帰属は張った session のまま
  markPickedUp(db, task.id, NOW, "later-agent");

  expect(created).toEqual({ number: 1, url: "https://github.com/acme/widget/issues/1" });
  expect(github.blockedBy).toEqual([
    { repo: "acme/widget", waiting: 1, blocker: 7 },
    { repo: "acme/widget", waiting: 8, blocker: 1 },
  ]);
  const by = { task_id: task.id, session_id: session, agent: "crab", action: "add", failure: null };
  const at = (number: number, issueRepo = "acme/widget") => issueDependencyWrites(db, { issueRepo, number });
  expect(at(7)).toEqual([{ ...by, waiting_issue: 1, blocking_issue: 7 }]);
  expect(at(8)).toEqual([{ ...by, waiting_issue: 8, blocking_issue: 1 }]);
  expect([at(9), at(7, "acme/other")]).toEqual([[], []]);
});

// 拒否で返すと worker が起票し直して重複を作る(ADR 0495 決定6)
it("edge だけ張れなかった起票は成功として返り、張れなかった edge と理由が応答と記録に1本ずつ残り、残りの edge は張られる", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  for (const number of [7, 8]) github.scriptIssue(number, { title: `issue ${number}`, body: "b", comments: [] });
  const timedOut = "`gh issue edit` timed out after 30000 ms";
  github.scriptBlockedByFailureFor(8, new Error(timedOut));

  const created = await runGitHubVerb({
    db, task, inputsOf: () => DEPENDENCY_INPUTS, github, sessionId: session, now: () => NOW,
    call: { verb: "gh_issue_create", args: { title: "parser bug", body: "steps", blocked_by: [999, 7], blocking: [8] } },
  });

  const missing = 'resolving --add-blocked-by reference "999": GraphQL: Could not resolve to an Issue with the number of 999. (repository.issue)';
  expect(created).toEqual({
    number: 1,
    url: "https://github.com/acme/widget/issues/1",
    dependencies_not_added: [{ blocked_by: 999, reason: missing }, { blocking: 8, reason: timedOut }],
  });
  expect(githubWrites(db, task.id)).toMatchObject([{ kind: "issue", number: 1 }]);
  expect(issueDependencyWrites(db, { issueRepo: "acme/widget", number: 1 }).map((edge) => [edge.waiting_issue, edge.blocking_issue, edge.failure])).toEqual([
    [1, 999, missing],
    [1, 7, null],
    [8, 1, timedOut],
  ]);
});

// ADR 0495 決定6: edge の帰属は記録だけが持つ —— edge を張る途中で盤面が止まっても、GitHub にもう在る issue と edge は記録から引ける
it("起票の呼び出しは最初の edge を張る前に記録され、張り終えた edge は残りの edge を待たずに相手の issue から引ける", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  const release = new Map<number, () => void>();
  for (const number of [7, 8]) {
    github.scriptIssue(number, { title: `issue ${number}`, body: "b", comments: [] });
    github.scriptBlockedByGateFor(number, new Promise((resolve) => release.set(number, resolve)));
  }
  const at = (number: number) => issueDependencyWrites(db, { issueRepo: "acme/widget", number });
  const filed = [{ kind: "issue", number: 1 }];

  const call = runGitHubVerb({
    db, task, inputsOf: () => DEPENDENCY_INPUTS, github, sessionId: session, now: () => NOW,
    call: { verb: "gh_issue_create", args: { title: "parser bug", body: "steps", blocked_by: [7], blocking: [8] } },
  });
  await vi.waitFor(() => expect(githubWrites(db, task.id)).toMatchObject(filed));
  expect(at(1)).toEqual([]);

  release.get(7)!();
  await vi.waitFor(() => expect(at(7)).toMatchObject([{ task_id: task.id, waiting_issue: 1, blocking_issue: 7, failure: null }]));
  expect(at(8)).toEqual([]);

  release.get(8)!();
  await call;
  expect(at(8)).toMatchObject([{ waiting_issue: 8, blocking_issue: 1, failure: null }]);
  expect(githubWrites(db, task.id)).toMatchObject(filed);
});

it("edge の記録が書けずに投げても、起票の呼び出しの記録は ok の1行のまま", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  github.scriptIssue(7, { title: "waiting", body: "b", comments: [] });
  db.exec("CREATE TRIGGER edge_unwritable BEFORE INSERT ON github_verb_dependencies BEGIN SELECT RAISE(ABORT, 'disk full'); END");

  await expect(
    runGitHubVerb({
      db, task, inputsOf: () => DEPENDENCY_INPUTS, github, sessionId: session, now: () => NOW,
      call: { verb: "gh_issue_create", args: { title: "parser bug", body: "steps", blocked_by: [7] } },
    }),
  ).rejects.toThrow("disk full");

  expect(githubVerbCalls(db, task.id)).toMatchObject([{ outcome: "ok", written: { issue_number: 1 } }]);
});

it("起票の番号が読めなければ edge は張られず、張れなかったことが応答と、相手の issue から引ける記録に残る", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  github.scriptIssue(7, { title: "waiting", body: "b", comments: [] });
  github.scriptUnreadWriteOutput();

  const created = await runGitHubVerb({
    db, task, inputsOf: () => DEPENDENCY_INPUTS, github, sessionId: session, now: () => NOW,
    call: { verb: "gh_issue_create", args: { title: "parser bug", body: "steps", blocking: [7] } },
  });

  const reason = "the board could not read the new issue's number";
  expect(created).toEqual({ unrecorded: expect.stringContaining("do not file it again"), dependencies_not_added: [{ blocking: 7, reason }] });
  expect(github.blockedBy).toEqual([]);
  expect(issueDependencyWrites(db, { issueRepo: "acme/widget", number: 7 })).toMatchObject([{ task_id: task.id, waiting_issue: 7, blocking_issue: null, failure: reason }]);
});

it.each([
  ["registry の止まりを立て済みの失敗", new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" })],
  ["drift", new UnknownWorkspaceError("widget")],
  ["解決できない agent", new UnknownAgentError("crab")],
  ["盤面のバグ", new TypeError("a board bug")],
])("面の材料が%sで読めなければ、投げずに開いた操作は無いと答える", (_, failure) => {
  const { db, task } = pickedUpWork();
  let broken = false;
  const deps = {
    db,
    defaultAgentName: "crab",
    github: new FakeGitHubClient(),
    resolveAuthority: () => READER,
    resolveWorkspace: () => {
      if (broken) throw failure;
      return DECLARED;
    },
    agentAdmin: { list: () => [{ name: "crab", githubOperations: ["issue_view"] } as AgentView] },
  } as unknown as Parameters<typeof surfacedGitHubOperations>[0];
  expect(surfacedGitHubOperations(deps, task)).toEqual(["issue_view"]);

  broken = true;
  expect(surfacedGitHubOperations(deps, task)).toEqual([]);
});

// ADR 0450 決定2: 伏せた記録(spawn に残る値)は要求 ∩ 上限が操作を開くときだけ —— 上限が届かないのは伏せたのではない
it.each([
  ["workspace に宣言の repo が無い", { workspace: { name: "widget", path: "/workspaces/widget" } }, undefined, "no_declared_repo"],
  ["盤面に GitHub 身元が無い", { identity: false }, undefined, "no_github_identity"],
  ["issue に連動した木の記録の repo が今の宣言と食い違う", {}, "acme/old", "issue_repo_mismatch"],
  ["外向きの上限が届かない(profile が無い)", { profile: undefined }, undefined, undefined],
] as const)("%s とき、GitHub の verb は面に出ず、伏せた理由はその場合の名前", (_, inputs, parentRepo, reason) => {
  const { db, task } = pickedUpWork(parentRepo);
  expect(githubVerbSurface(db, task, { ...INPUTS, ...inputs })).toEqual({
    operations: [],
    verbs: [],
    ...(reason !== undefined && { hidden: { operations: ["issue_list", "issue_view"], reason } }),
  });
});

// ADR 0450 決定3: 読みも1呼び出し1行 —— verb・受けた引数・結末を task と session に付けて残す。agent に直せない失敗は記録してから
// そのまま投げる(回収は呼び手、ADR 0424 決定2)
it("読みの verb の呼び出しは、成功・拒否・直せない失敗のどれも、verb と受けた引数と結末を task と session に付けて1行ずつ残す", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  github.scriptIssue(12, { title: "parser bug", body: "steps", comments: [] });
  const read = (call: GitHubVerbInput) => runGitHubVerb({ db, task, inputsOf: () => INPUTS, github, sessionId: session, call, now: () => NOW });

  await read({ verb: "gh_issue_list", args: { search: "parser", state: "all" } });
  await read({ verb: "gh_issue_view", args: { number: 12 } });
  await expect(read({ verb: "gh_issue_view", args: { number: 9999 } })).rejects.toThrow(DomainError);
  github.scriptIssueListFailure(new Error("GitHub is down"));
  const down = await read({ verb: "gh_issue_list", args: {} }).catch((err: unknown) => err);
  expect(down).toBeInstanceOf(Error);
  expect(down).not.toBeInstanceOf(DomainError);

  expect(githubVerbCalls(db, task.id).map(({ id: _, ...row }) => row)).toEqual([
    { session_id: session, verb: "gh_issue_list", arguments: { search: "parser", state: "all" }, outcome: "ok", detail: null },
    { session_id: session, verb: "gh_issue_view", arguments: { number: 12 }, outcome: "ok", detail: null },
    { session_id: session, verb: "gh_issue_view", arguments: { number: 9999 }, outcome: "refused", detail: "issue #9999 does not exist in this repository" },
    { session_id: session, verb: "gh_issue_list", arguments: {}, outcome: "failed", detail: "GitHub is down" },
  ]);
});

it("gh_issue_view は task が登録時に承認した issue の版では警告を出さず、別の issue や承認後の編集には警告を出す", async () => {
  const db = openDb(":memory:");
  const github = new FakeGitHubClient();
  const ref = { workspace: DECLARED, number: 12, issueRepo: "acme/widget" };
  const original = { title: "bug", body: "steps", author: "reader", comments: [] };
  github.scriptIssue(12, original);
  github.scriptIssue(13, original);
  const issue = await github.getIssue(ref);
  const task = registerTask(db, {
    type: "work", workspace: "widget", github_issue_number: 12, issue_repo: ref.issueRepo,
    issue_approval: { version: issueVersionOf(issue), title: issue.title },
  }, NOW, ...HUMAN_WEBUI);
  const session = markPickedUp(db, task.id, NOW, "crab");
  const view = (number: number) => runGitHubVerb({
    db, task, inputsOf: () => INPUTS, github, sessionId: session, now: () => NOW,
    call: { verb: "gh_issue_view", args: { number } },
  });

  const approved = await view(12);
  expect(approved).not.toHaveProperty("title_approval_warning");
  expect(approved).not.toHaveProperty("body_approval_warning");
  const warnings = { title_approval_warning: "not human-approved", body_approval_warning: "not human-approved" };
  expect(await view(13)).toMatchObject(warnings);
  expect(expandIssue(db, issue, { ...ref, issueRepo: "acme/other" }, task.id).texts.slice(0, 2).every(({ awaiting_approval }) => awaiting_approval)).toBe(true);

  const at = "2026-12-03T01:00:00Z";
  github.scriptIssue(12, { ...original, titleRenamed: { by: "reader", at }, editor: "reader", lastEditedAt: at });
  expect(await view(12)).toMatchObject(warnings);
});

// gh の `--search` の並びは呼ぶたびに入れ替わる(実測)—— 一覧は番号の降順に揃えて詰めるので、続きの digest が並びの入れ替わりで外れない
it("一覧の続きは、gh が返す並びが呼ぶたびに入れ替わっても読み切れ、番号の降順で揃う", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  const issues: IssueListItem[] = Array.from({ length: 400 }, (_, i) => ({ number: i + 1, title: `issue ${i + 1} ${"x".repeat(200)}`, state: "open", stateReason: null, url: `https://github.com/acme/widget/issues/${i + 1}` }));
  const read = (args: Extract<GitHubVerbInput, { verb: "gh_issue_list" }>["args"]) =>
    runGitHubVerb({ db, task, inputsOf: () => INPUTS, github, sessionId: session, call: { verb: "gh_issue_list", args }, now: () => NOW });

  github.scriptIssueSearch(issues);
  const pages = [await read({ limit: 1000 })];
  while (pages.at(-1)!.next) {
    github.scriptIssueSearch(pages.length % 2 === 1 ? [...issues].reverse() : issues);
    pages.push(await read({ next: pages.at(-1)!.next as string }));
  }

  expect(pages.length).toBeGreaterThan(2);
  expect(pages.flatMap((page) => page.issues as IssueListItem[]).map((issue) => issue.number)).toEqual(issues.map((issue) => issue.number).reverse());
});

// #4828: close の理由と duplicate の指す先は verb の結果に snake_case の欄で出る
it("gh_issue_list の各行と gh_issue_view の結果は state_reason を持ち、gh_issue_view は duplicate_of を持つ", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  const read = (call: GitHubVerbInput) => runGitHubVerb({ db, task, inputsOf: () => INPUTS, github, sessionId: session, call, now: () => NOW });
  github.scriptIssueSearch([
    { number: 12, title: "dup", state: "closed", stateReason: "duplicate", url: "https://github.com/acme/widget/issues/12" },
    { number: 11, title: "live", state: "open", stateReason: null, url: "https://github.com/acme/widget/issues/11" },
  ]);
  github.scriptIssue(12, { title: "dup", body: "steps", comments: [], state: "closed", stateReason: "duplicate", duplicateOf: "https://github.com/acme/widget/issues/7" });

  expect((await read({ verb: "gh_issue_list", args: {} })).issues).toEqual([
    { number: 12, title: "dup", state: "closed", state_reason: "duplicate", url: "https://github.com/acme/widget/issues/12" },
    { number: 11, title: "live", state: "open", state_reason: null, url: "https://github.com/acme/widget/issues/11" },
  ]);
  expect(await read({ verb: "gh_issue_view", args: { number: 12 } })).toMatchObject({
    state: "closed", state_reason: "duplicate", duplicate_of: "https://github.com/acme/widget/issues/7",
  });
});

// ADR 0450 決定7: 一覧は、書いた時点の repo・番号・URL を今の宣言から導き直さずに持つ(ADR 0430 決定1 の形)
it("task が書いた一覧には、起票・新しいコメント・issue の編集・コメントの編集が呼んだ順に載り、読み・拒否・失敗・何も変えなかった編集は載らない", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  const run = (call: GitHubVerbInput) => runGitHubVerb({
    db, task, inputsOf: () => ({ ...WRITE_INPUTS, requested: [...WRITE_INPUTS.requested!, "issue_edit:session", "comment_edit:session"] }), github, sessionId: session, call, now: () => NOW,
  });

  // 偽の GitHub は新しい client で番号を 1 から振る
  await run({ verb: "gh_issue_create", args: { title: "parser bug", body: "steps" } });
  await run({ verb: "gh_issue_comment", args: { number: 1, body: "more" } });
  await run({ verb: "gh_issue_view", args: { number: 1 } });
  await expect(run({ verb: "gh_issue_create", args: { title: " ", body: "b" } })).rejects.toThrow(DomainError);
  for (const title of ["lexer bug", "lexer bug"]) await run({ verb: "gh_issue_edit", args: { number: 1, title } });
  const comment_id = (await github.viewIssue({ workspace: DECLARED, issueRepo: "acme/widget", number: 1 })).comments[0]!.nodeId;
  for (const body of ["fixed", "fixed"]) await run({ verb: "gh_issue_comment", args: { number: 1, comment_id, body } });
  github.scriptIssueCreateFailure(new Error("GitHub is down"));
  await expect(run({ verb: "gh_issue_create", args: { title: "lost", body: "b" } })).rejects.toThrow("GitHub is down");

  expect(githubWrites(db, task.id)).toEqual([
    { id: expect.any(Number), task_id: task.id, kind: "issue", title: "parser bug", repo: "acme/widget", number: 1, url: "https://github.com/acme/widget/issues/1" },
    { id: expect.any(Number), task_id: task.id, kind: "comment", repo: "acme/widget", number: 1, url: expect.stringMatching(/^https:\/\/github\.com\/acme\/widget\/issues\/1#issuecomment-\d+$/) },
    { id: expect.any(Number), task_id: task.id, kind: "issue_edit", repo: "acme/widget", number: 1, url: "https://github.com/acme/widget/issues/1", edits: [{ field: "title", value: "lexer bug", failure: null }] },
    { id: expect.any(Number), task_id: task.id, kind: "comment_edit", repo: "acme/widget", number: 1, url: expect.stringMatching(/^https:\/\/github\.com\/acme\/widget\/issues\/1#issuecomment-\d+$/) },
  ]);
});

// ADR 0495 決定6: 直した欄と edge は1つずつ、届かなかったものは理由つきで載る
it("task が書いた一覧の起票と issue の編集は、直した欄と、足した・外した・失敗した edge を1つずつ持つ", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  for (const number of [7, 8]) github.scriptIssue(number, { title: "t", body: "b", comments: [] });
  const requested = ["issue_create", "issue_edit:session", "dependency_add", "dependency_remove:session"];
  const run = (call: GitHubVerbInput) => runGitHubVerb({ db, task, inputsOf: () => ({ ...WRITE_INPUTS, requested }), github, sessionId: session, call, now: () => NOW });
  github.scriptBlockedByFailureFor(8, new Error("cycle"));

  // 偽の GitHub は新しい client で番号を 1 から振る
  await run({ verb: "gh_issue_create", args: { title: "parser bug", body: "steps", label: ["bug"], blocked_by: [7, 8] } });
  await run({ verb: "gh_issue_edit", args: { number: 1, body: "new steps", add_label: ["documentation"], remove_label: ["bug"], remove_blocked_by: [7] } });
  github.scriptIssueEditFailure(new Error("GitHub is down"));
  await run({ verb: "gh_issue_edit", args: { number: 1, title: "lost", add_label: ["bug"] } });
  await run({ verb: "gh_issue_edit", args: { number: 1, add_blocked_by: [8] } });

  const added = { waiting_issue: 1, blocking_issue: 7, action: "add", failure: null };
  const failed = { waiting_issue: 1, blocking_issue: 8, action: "add", failure: "cycle" };
  const on = { id: expect.any(Number), task_id: task.id, repo: "acme/widget", number: 1, url: "https://github.com/acme/widget/issues/1" };
  expect(githubWrites(db, task.id)).toEqual([
    { ...on, kind: "issue", title: "parser bug", dependencies: [added, failed] },
    {
      ...on, kind: "issue_edit",
      edits: [{ field: "add_label", value: "documentation", failure: null }, { field: "remove_label", value: "bug", failure: null }, { field: "body", value: null, failure: null }],
      dependencies: [{ ...added, action: "remove" }],
    },
    { ...on, kind: "issue_edit", edits: [{ field: "add_label", value: "bug", failure: null }, { field: "title", value: "lost", failure: "GitHub is down" }] },
    { ...on, kind: "issue_edit", dependencies: [failed] },
  ]);
});

// ADR 0450 決定7 / ADR 0458 決定1・3: 統合レビューの段だけを上へたどり、途中の task の書いたものも載せる
it("worker に見せる一覧は、その session より前に自分が書いたものと、統合レビューの段の上の task 全部が書いたもの —— 分解の子は自分のものだけ", async () => {
  const { db, task: work } = pickedUpWork();
  const github = new FakeGitHubClient();
  const file = (task: Task, title: string) => runGitHubVerb({
    db, task, inputsOf: () => WRITE_INPUTS, github, sessionId: markPickedUp(db, task.id, NOW, "crab"), now: () => NOW, call: { verb: "gh_issue_create", args: { title, body: "b" } },
  });
  const reviewed = (task: Task) => {
    recordTaskBranchCreated(db, task.id);
    completeOnTaskBranch(db, getTask(db, task.id)!, "crab", NOW);
    return listChildren(db, task.id).find(({ type }) => type === "review")!;
  };
  const child = (parent: Task) => humanDecomposeTaskViaWebui(db, parent, { reason: "split", children: [{ title: "fix", purpose: "p", completion_criteria: "c", review_flag: true }] }, NOW)[0]!;
  const seen = (task: Task) => githubWritesShownTo(db, task, markPickedUp(db, task.id, NOW, "crab")).map((write) => write.kind === "issue" && write.title);

  await file(work, "by the work");
  const review = reviewed(work);
  expect(seen(review)).toEqual(["by the work"]);
  await file(review, "by the review");
  const repair = child(review);
  expect(seen(repair)).toEqual(["by the work", "by the review"]);
  await file(repair, "by the repair");
  const second = reviewed(repair);
  await file(second, "by the second review");
  const repairOfRepair = child(second);
  await file(repairOfRepair, "by an earlier session");
  expect(seen(repairOfRepair)).toEqual(["by the work", "by the review", "by the repair", "by the second review", "by an earlier session"]);

  const part = child(repairOfRepair);
  expect(seen(part)).toEqual([]);
  const session = markPickedUp(db, part.id, NOW, "crab");
  await runGitHubVerb({ db, task: part, inputsOf: () => WRITE_INPUTS, github, sessionId: session, now: () => NOW, call: { verb: "gh_issue_create", args: { title: "now", body: "b" } } });
  expect(githubWritesShownTo(db, part, session)).toEqual([]);
  expect(seen(part)).toEqual(["now"]);
});

it("issue の展開は書き込み時の repo と issue 番号で起票・コメントの記録を引き、worker は書いた session に帰属させる", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  const run = (call: GitHubVerbInput) => runGitHubVerb({
    db, task, inputsOf: () => WRITE_INPUTS, github, sessionId: session, now: () => NOW,
    call,
  });
  const created = await run({ verb: "gh_issue_create", args: { title: "parser bug", body: "steps" } });
  const ref = { workspace: DECLARED, issueRepo: "acme/widget", number: created.number as number };
  await run({ verb: "gh_issue_comment", args: { number: ref.number, body: "worker note" } });
  const door = await github.addIssueComment(ref, "human note");
  recordDoorComment(db, ref, door.id, NOW);
  markPickedUp(db, task.id, NOW, "later-agent");
  const issue = await github.getIssue(ref);

  const expansion = expandIssue(db, issue, ref);
  expect(expansion.texts.slice(0, 2).map(({ heading, awaiting_approval }) => ({ heading, awaiting_approval }))).toEqual([
    { heading: `title (written by crab · task ${task.id} · GitHub verb)`, awaiting_approval: true },
    { heading: `body (written by crab · task ${task.id} · GitHub verb)`, awaiting_approval: true },
  ]);
  expect(expansion.texts.slice(2).map(({ heading, delivered }) => ({ heading, delivered }))).toEqual([
    { heading: `comment by crab · task ${task.id} · GitHub verb`, delivered: false },
    { heading: "comment by a human through the board's door", delivered: true },
  ]);
  expect(expansion.content.purpose).not.toContain("worker note");
  for (const other of [{ ...ref, issueRepo: "acme/other" }, { ...ref, number: 13 }]) {
    expect(expandIssue(db, issue, other).texts.map(({ writer }) => writer)).toEqual(["app_unrecorded", "app_unrecorded", "app_unrecorded", "app_unrecorded"]);
  }
  const at = "2026-12-03T01:00:00Z";
  const edited = { ...issue, titleRenamed: { by: "maintainer", at }, editor: "maintainer", lastEditedAt: at };
  expect(expandIssue(db, edited, ref).texts.slice(0, 2).map(({ heading }) => heading)).toEqual([
    "title (renamed by maintainer)", "body (edited by maintainer)",
  ]);
});

// 書いたが gh の出力が読めなかった書き込みは失敗ではない —— 一覧に載せ、分かっていること(repo、コメントなら issue の番号)だけを持つ
it("書いたが出力の読めない起票とコメントも一覧に載り、書いた repo とコメントした issue の番号だけを持つ", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  github.scriptIssue(12, { title: "parser bug", body: "steps", comments: [] });
  github.scriptUnreadWriteOutput();
  const run = (call: GitHubVerbInput) => runGitHubVerb({ db, task, inputsOf: () => WRITE_INPUTS, github, sessionId: session, call, now: () => NOW });

  await run({ verb: "gh_issue_create", args: { title: "parser bug", body: "steps" } });
  await run({ verb: "gh_issue_comment", args: { number: 12, body: "more" } });

  expect(githubWrites(db, task.id)).toMatchObject([
    { kind: "issue", title: "parser bug", repo: "acme/widget", number: null, url: null },
    { kind: "comment", repo: "acme/widget", number: 12, url: null },
  ]);
});

it("段の判定後に人間が直したコメントを session の権限で上書きしない", async () => {
  const { db, task, session } = pickedUpWork();
  const ref = { workspace: DECLARED, number: 1, issueRepo: "acme/widget" };
  const github = new FakeGitHubClient();
  const run = (call: GitHubVerbInput) => runGitHubVerb({
    db, task, inputsOf: () => ({ ...WRITE_INPUTS, requested: ["issue_comment", "comment_edit:session"] }),
    github, sessionId: session, call, now: () => NOW,
  });
  github.scriptIssue(1, { title: "bug", body: "steps", comments: [] });
  await run({ verb: "gh_issue_comment", args: { number: 1, body: "draft" } });
  const issue = await github.viewIssue(ref);
  const draft = issue.comments[0]!;
  github.scriptIssue(1, { ...issue, comments: [{ ...draft, editor: "owner", lastEditedAt: NOW.toISOString(), body: "human" }] });
  vi.spyOn(github, "viewIssue").mockResolvedValueOnce(issue);
  await expect(run({ verb: "gh_issue_comment", args: { number: 1, comment_id: draft.nodeId, body: "replace" } })).rejects.toThrow("changed");
  expect((await github.getIssue(ref)).comments[0]?.body).toBe("human");
});

it("同じ session のコメントを直し、編集した agent に帰属する", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  const run = (call: GitHubVerbInput) => runGitHubVerb({
    db, task, inputsOf: () => ({ ...WRITE_INPUTS, requested: ["issue_create", "issue_comment", "comment_edit:session"] }),
    github, sessionId: session, call, now: () => NOW,
  });
  await run({ verb: "gh_issue_create", args: { title: "bug", body: "steps" } });
  await run({ verb: "gh_issue_comment", args: { number: 1, body: "first" } });
  const ref = { workspace: DECLARED, issueRepo: "acme/widget", number: 1 };
  const [comment] = (await github.viewIssue(ref)).comments;
  await run({ verb: "gh_issue_comment", args: { number: 1, comment_id: comment!.nodeId, body: "fixed" } });
  const issue = await github.getIssue(ref);
  expect(issue.comments.map(c => c.body)).toEqual([`fixed\n\ncrab · task ${task.id} · tidepool`]);
  expect(expandIssue(db, issue, ref).texts[2]).toMatchObject({ writer: "worker_verb", trusted: false });
  const edited = issue.comments[0]!;
  const patch = vi.spyOn(github, "editIssueComment");
  await run({ verb: "gh_issue_comment", args: { number: 1, comment_id: comment!.nodeId, body: "fixed" } });
  expect(patch).not.toHaveBeenCalled();
  for (const changed of [{ ...edited, body: "other App edit" }, { ...edited, lastEditedAt: "2026-11-01T00:00:00Z" }]) {
    expect(expandIssue(db, { ...issue, comments: [changed] }, ref).texts[2]?.writer).toBe("app_unrecorded");
  }
});

it.each([
  ["comment_edit:session", "crab", true, "comment_edit:task"],
  ["comment_edit:task", "crab", true, null],
  ["comment_edit:task", "crab", false, "comment_edit:agent"],
  ["comment_edit:agent", "crab", false, null],
  ["comment_edit:agent", "fish", false, "comment_edit:any"],
  ["comment_edit:any", "fish", false, null],
] as const)("%s で別の session のコメントを直す (agent %s, 同じ task %s)", async (scope, agent, sameTask, refusal) => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  const run = (call: GitHubVerbInput) => runGitHubVerb({ db, task, inputsOf: () => WRITE_INPUTS, github, sessionId: session, call, now: () => NOW });
  await run({ verb: "gh_issue_create", args: { title: "bug", body: "steps" } });
  await run({ verb: "gh_issue_comment", args: { number: 1, body: "first" } });
  const editor = sameTask ? task : registerTask(db, { type: "work", title: "edit", purpose: "p", completion_criteria: "c", workspace: "widget" }, NOW, ...HUMAN_WEBUI);
  const ref = { workspace: DECLARED, issueRepo: "acme/widget", number: 1 };
  const [comment] = (await github.viewIssue(ref)).comments;
  const edit = runGitHubVerb({
    db, task: editor, inputsOf: () => ({ ...WRITE_INPUTS, requested: [scope], author: { name: agent, icon: "🐟" } }),
    github, sessionId: markPickedUp(db, editor.id, NOW, agent), now: () => NOW,
    call: { verb: "gh_issue_comment", args: { number: 1, comment_id: comment!.nodeId, body: "corrected" } },
  });
  if (refusal) {
    await expect(edit).rejects.toThrow(refusal);
  } else {
    await edit;
    const issue = await github.getIssue(ref);
    expect(issue.comments[0]!.body).toContain(`🐟 ${agent} · task ${editor.id}`);
    expect(expandIssue(db, issue, ref).texts[2]?.heading).toContain(`${agent} · task ${editor.id}`);
  }
});

it("扉は any でも拒み、人間が直したコメントは any でだけ直せる", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  const ref = { workspace: DECLARED, number: 1, issueRepo: "acme/widget" };
  const run = (call: GitHubVerbInput, scope = "comment_edit:any") => runGitHubVerb({
    db, task, inputsOf: () => ({ ...WRITE_INPUTS, requested: ["issue_create", "issue_comment", scope] }),
    github, sessionId: session, call, now: () => NOW,
  });
  await run({ verb: "gh_issue_create", args: { title: "bug", body: "steps" } });
  await run({ verb: "gh_issue_comment", args: { number: 1, body: "draft" } });
  github.scriptUnreadWriteOutput();
  await expect(github.addIssueComment(ref, "lost door")).rejects.toThrow();
  const [draft, lost] = (await github.viewIssue(ref)).comments;
  const edit = (comment_id: string, scope?: string) => run({ verb: "gh_issue_comment", args: { number: 1, comment_id, body: "replacement" } }, scope);
  await expect(edit(lost!.nodeId)).rejects.toThrow("door");
  recordDoorComment(db, ref, lost!.id, NOW);
  await expect(edit(lost!.nodeId)).rejects.toThrow("door");
  github.scriptIssue(1, { title: "bug", body: "steps", comments: [{ ...draft!, editor: "owner", lastEditedAt: NOW.toISOString(), body: "human" }] });
  await expect(edit(draft!.nodeId, "comment_edit:agent")).rejects.toThrow("comment_edit:any");
  await edit(draft!.nodeId);
  expect(expandIssue(db, await github.getIssue(ref), ref).texts[2]?.writer).toBe("worker_verb");
});

it("外向きの上限で削った any が spawn の記録に残る", () => {
  const { db, task } = pickedUpWork();
  const surface = githubVerbSurface(db, task, {
    ...WRITE_INPUTS, requested: ["comment_edit:any", "issue_edit:any"], profile: { ...READER, outward_ceiling: "external_append" },
  });
  expect(surface.verbs).toEqual(["gh_issue_comment", "gh_issue_edit"]);
  expect(surface.hidden).toEqual({ operations: ["comment_edit:any", "issue_edit:any"], reason: "ceiling" });
});

// ADR 0495 決定3: タイトル・本文は最後の編集者、label は1つずつ最後に付けた・外した書き手で段を判定する
const ISSUE = { workspace: DECLARED, number: 1, issueRepo: "acme/widget" };

/** crab の session が label `bug` つきで起票した issue #1 と、`issue_edit:<scope>` だけを開いた session が撃つ `edit`。 */
async function filedIssue() {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  await runGitHubVerb({
    db, task, inputsOf: () => WRITE_INPUTS, github, sessionId: session, now: () => NOW,
    call: { verb: "gh_issue_create", args: { title: "parser bug", body: "steps", label: ["Bug"] } },
  });
  type Args = Extract<GitHubVerbInput, { verb: "gh_issue_edit" }>["args"];
  const edit = (args: Partial<Args>, scope = "session", by = { task, session, agent: "crab" }) =>
    runGitHubVerb({
      db, task: by.task, inputsOf: () => ({ ...WRITE_INPUTS, requested: [`issue_edit:${scope}`], author: { name: by.agent } }), github, sessionId: by.session, now: () => NOW,
      call: { verb: "gh_issue_edit", args: { number: 1, ...args } },
    });
  const other = (agent: string) => {
    const mine = registerTask(db, { type: "work", title: "edit", purpose: "p", completion_criteria: "c", workspace: "widget" }, NOW, ...HUMAN_WEBUI);
    return { task: mine, session: markPickedUp(db, mine.id, NOW, agent), agent };
  };
  const labels = async () => (await github.readIssueLabels(ISSUE)).names;
  return { db, task, github, edit, other, labels };
}

it("起票した session がタイトル・本文・label を直せて、信頼の判定の見出しと本文の帰属の段落は最後に直した agent と task だけを名指す", async () => {
  const { db, task, github, edit, other, labels } = await filedIssue();
  await edit({ title: "lexer bug", body: "better steps", add_label: ["question"], remove_label: ["bug"] });
  expect(await github.getIssue(ISSUE)).toMatchObject({ title: "lexer bug", body: `better steps\n\ncrab · task ${task.id} · tidepool` });
  expect(await labels()).toEqual(["question"]);

  const fish = other("fish");
  // gh_issue_view で読んだ本文は、前の帰属の段落がついたまま渡ってくる
  await edit({ body: (await github.getIssue(ISSUE)).body }, "any", fish);
  const issue = await github.getIssue(ISSUE);
  expect(issue.body).toBe(`better steps\n\nfish · task ${fish.task.id} · tidepool`);
  expect(expandIssue(db, issue, ISSUE).texts.map(({ heading, writer, trusted }) => ({ heading, writer, trusted }))).toEqual([
    { heading: `title (renamed by crab · task ${task.id} · GitHub verb)`, writer: "worker_verb", trusted: false },
    { heading: `body (edited by fish · task ${fish.task.id} · GitHub verb)`, writer: "worker_verb", trusted: false },
  ]);
  expect(githubVerbCalls(db, fish.task.id)).toMatchObject([{ verb: "gh_issue_edit", outcome: "ok", written: { issue_repo: "acme/widget", issue_number: 1 } }]);
});

// GitHub は CRLF をそのまま残す(#4590 の実測)
it("改行が CRLF の本文でも、前の帰属の段落は直した agent のものに置き換わる", async () => {
  const { github, edit, other } = await filedIssue();
  const fish = other("fish");
  await edit({ body: (await github.getIssue(ISSUE)).body.replaceAll("\n", "\r\n") }, "any", fish);
  expect((await github.getIssue(ISSUE)).body).toBe(`steps\n\nfish · task ${fish.task.id} · tidepool`);
});

it.each([
  ["session", "crab", true, "issue_edit:task"],
  ["task", "crab", true, null],
  ["task", "crab", false, "issue_edit:agent"],
  ["agent", "crab", false, null],
  ["agent", "fish", false, "issue_edit:any"],
  ["any", "fish", false, null],
] as const)("issue_edit:%s は別の session が起票した issue のどの欄にも同じ段で届く (agent %s, 同じ task %s)", async (scope, agent, sameTask, refusal) => {
  for (const args of [{ title: "t2" }, { body: "b2" }, { add_label: ["question"] }, { remove_label: ["bug"] }]) {
    const { db, task, edit, other } = await filedIssue();
    const by = sameTask ? { task, session: markPickedUp(db, task.id, NOW, agent), agent } : other(agent);
    if (refusal) await expect(edit(args, scope, by)).rejects.toThrow(refusal);
    else await expect(edit(args, scope, by)).resolves.toMatchObject({ number: 1 });
  }
});

it("人間が直したタイトルと本文、triage が付け替えた label には any だけが届き、1つでも拒まれれば何も書かれない", async () => {
  const { github, edit, labels } = await filedIssue();
  const at = "2026-12-04T00:00:00Z";
  github.scriptIssue(1, { ...(await github.getIssue(ISSUE)), title: "human title", titleRenamed: { by: "owner", at }, body: "human body", editor: "owner", lastEditedAt: at });
  github.scriptLabelChange(1, "unlabeled", "bug");
  github.scriptLabelChange(1, "labeled", "wontfix");
  const fields = [{ title: "t2" }, { body: "b2" }, { add_label: ["question", "bug"] }, { add_label: ["question"], remove_label: ["wontfix"] }];

  for (const args of fields) await expect(edit(args, "agent")).rejects.toThrow("issue_edit:any");
  expect(await github.getIssue(ISSUE)).toMatchObject({ title: "human title", body: "human body" });
  expect(await labels()).toEqual(["wontfix"]);

  for (const args of fields) await edit(args, "any");
  expect(await github.getIssue(ISSUE)).toMatchObject({ title: "t2", body: expect.stringContaining("b2") });
  expect((await labels()).sort()).toEqual(["bug", "question"]);
});

it("label の最後の書き手は直した worker に移り、記録に無い App の変更は any だけが届く", async () => {
  const { github, edit, other } = await filedIssue();
  const fish = other("fish");
  await edit({ remove_label: ["bug"], add_label: ["question"] }, "any", fish);
  await expect(edit({ add_label: ["bug"] }, "agent")).rejects.toThrow("issue_edit:any");
  await edit({ add_label: ["bug"], remove_label: ["question"] }, "session", fish);

  github.scriptLabelChange(1, "unlabeled", "bug", BOARD_APP_LOGIN);
  await expect(edit({ add_label: ["bug"] }, "session", fish)).rejects.toThrow("issue_edit:any");
});

// label を改名しても過去の event は古い名前のまま、起票の label の event は遅れて出る(#4590 の実測)
it("label の履歴が今の付き外しと食い違えば、その label の書き手は分からないものとして any だけが届く", async () => {
  const { github, edit } = await filedIssue();
  const { names, events } = await github.readIssueLabels(ISSUE);
  vi.spyOn(github, "readIssueLabels").mockResolvedValue({ names: [...names, "question"], events });
  await expect(edit({ remove_label: ["question"] }, "agent")).rejects.toThrow("issue_edit:any");
  vi.spyOn(github, "readIssueLabels").mockResolvedValue({ names: [], events });
  await expect(edit({ add_label: ["bug"] }, "agent")).rejects.toThrow("issue_edit:any");
});

it("起票に付けた label は event が見えるまで書き手が分からず撃ち直しを促して拒まれ、見えた後は同じ session が外して付け直せる", async () => {
  const { github, edit, labels } = await filedIssue();
  vi.spyOn(github, "readIssueLabels").mockResolvedValueOnce({ names: ["bug"], events: [] });
  await expect(edit({ remove_label: ["bug"] })).rejects.toThrow("retry once");
  expect(await labels()).toEqual(["bug"]);

  await edit({ remove_label: ["bug"] });
  await edit({ add_label: ["bug"] });
  expect(await labels()).toEqual(["bug"]);
});

// 同じ文の保存は GitHub の編集にならず前の編集者と時刻が残る(#4590 の実測)—— 記録すると他の worker の編集と同じ行になる
it("今の値と同じ編集は GitHub に書かず、書き手も移さない", async () => {
  const { db, github, edit, other, labels } = await filedIssue();
  const patch = vi.spyOn(github, "editIssue");
  const change = vi.spyOn(github, "changeIssueLabels");
  await edit({ title: "parser bug ", add_label: ["bug"], remove_label: ["question"] }, "any", other("fish"));
  expect([patch.mock.calls, change.mock.calls]).toEqual([[], []]);
  expect(await labels()).toEqual(["bug"]);
  expect(expandIssue(db, await github.getIssue(ISSUE), ISSUE).texts[0]?.heading).toContain("written by crab");
  await edit({ title: "t2" });
});

it("すでに求めた状態にある label は、変えなかったものとして応答が名指し、残りの label は直る", async () => {
  const { github, edit, labels } = await filedIssue();
  const change = vi.spyOn(github, "changeIssueLabels");
  expect(await edit({ add_label: ["bug", "question"], remove_label: ["bgu"] })).toMatchObject({ number: 1, labels_unchanged: ["bug", "bgu"] });
  expect(change.mock.calls.map(([, ...asked]) => asked)).toEqual([["add", ["question"]]]);
  expect(await labels()).toEqual(["bug", "question"]);

  expect(await edit({ remove_label: ["question"] })).not.toHaveProperty("labels_unchanged");
});

it("記録と時刻か文の合わない App の編集は、worker が起票した issue でも app_unrecorded になる", async () => {
  const { db, github, edit } = await filedIssue();
  await edit({ title: "t2", body: "b2" });
  const issue = await github.getIssue(ISSUE);
  const at = "2026-11-01T00:00:00Z";
  for (const changed of [{ ...issue, title: "other", body: "other" }, { ...issue, titleRenamed: { by: BOARD_APP_LOGIN, at }, lastEditedAt: at }]) {
    expect(expandIssue(db, changed, ISSUE).texts.map(({ writer }) => writer)).toEqual(["app_unrecorded", "app_unrecorded"]);
  }
});

it("空の題・空の本文・直す欄の無い呼び出し・足すと外すの両方にある label・知らない label・無い番号は拒まれて何も書かれない", async () => {
  const { task, github, edit, labels } = await filedIssue();
  await expect(edit({ title: " " })).rejects.toThrow(new DomainError("title must not be blank"));
  for (const body of ["", " \r\n"]) await expect(edit({ body, remove_label: ["bug"] }, "any")).rejects.toThrow(new DomainError("body must not be blank"));
  await expect(edit({ add_label: [] })).rejects.toThrow(DomainError);
  await expect(edit({ add_label: ["bug"], remove_label: ["Bug"] })).rejects.toThrow(DomainError);
  await expect(edit({ title: "t2", remove_label: ["bug"], add_label: ["nope"] })).rejects.toThrow(new DomainError('the repository has no label "nope"; nothing was edited'));
  await expect(edit({ number: 99, title: "t2" })).rejects.toThrow(new DomainError("issue #99 does not exist in this repository"));
  expect(await github.getIssue(ISSUE)).toMatchObject({ title: "parser bug", body: `steps\n\ncrab · task ${task.id} · tidepool` });
  expect(await labels()).toEqual(["bug"]);
});

it("label を直した後にタイトルと本文が書けなければ、label の書き手は記録に残り、書けなかった欄と理由が返る", async () => {
  const { db, task, github, edit } = await filedIssue();
  github.scriptIssueEditFailure(new Error("API rate limit exceeded"));
  expect(await edit({ title: "t2", body: "b2", add_label: ["question"] })).toMatchObject({ number: 1, not_edited: [{ fields: ["title", "body"], reason: "API rate limit exceeded" }] });
  expect(githubVerbCalls(db, task.id).at(-1)).toMatchObject({ outcome: "ok" });
  await edit({ remove_label: ["question"] });

  await expect(edit({ title: "t2" })).rejects.toThrow("API rate limit exceeded");
  expect(githubVerbCalls(db, task.id).at(-1)).toMatchObject({ outcome: "failed" });
});

it("label を足した後に外せなければ、外そうとした label が1つずつ名前と理由つきで一覧に並び、試さなかった label は並ばない", async () => {
  const { db, task, github, edit } = await filedIssue();
  await edit({ add_label: ["question"] });
  const change = github.changeIssueLabels.bind(github);
  vi.spyOn(github, "changeIssueLabels").mockImplementation(async (ref, kind, names) => {
    if (kind === "remove") throw new Error("API rate limit exceeded");
    await change(ref, kind, names);
  });

  expect(await edit({ add_label: ["documentation"], remove_label: ["Bug", "question", "wontfix"] })).toMatchObject({
    not_edited: [{ fields: ["remove_label"], reason: "API rate limit exceeded" }],
    labels_unchanged: ["wontfix"],
  });
  expect(githubWrites(db, task.id).at(-1)).toMatchObject({
    edits: [
      { field: "add_label", value: "documentation", failure: null },
      { field: "remove_label", value: "bug", failure: "API rate limit exceeded" },
      { field: "remove_label", value: "question", failure: "API rate limit exceeded" },
    ],
  });
});

it.each([
  ["本文", { body: "human", editor: "owner", lastEditedAt: NOW.toISOString() }, { body: "replace" }],
  ["タイトル(改名の event はまだ見えない)", { title: "human" }, { title: "replace" }],
])("段の判定の後に人間が直した%sを上書きしない", async (_, human, replacement) => {
  const { github, edit } = await filedIssue();
  const before = await github.viewIssue(ISSUE);
  github.scriptIssue(1, { ...before, ...human });
  vi.spyOn(github, "viewIssue").mockResolvedValueOnce(before);
  await expect(edit(replacement)).rejects.toThrow("changed");
  expect(await github.getIssue(ISSUE)).toMatchObject(human);
});

// ADR 0451 決定6: worker が直した版は、人間が承認した版と違えば question で止まる
it("worker が直した本文は、登録済みの task の承認版と違えば承認待ちになる", async () => {
  const { db, github, edit } = await filedIssue();
  const issue = await github.getIssue(ISSUE);
  const backed = registerTask(db, {
    type: "work", workspace: "widget", github_issue_number: 1, issue_repo: "acme/widget", issue_approval: { version: issueVersionOf(issue), title: issue.title },
  }, NOW, ...HUMAN_WEBUI);
  const awaiting = async () => expandIssue(db, await github.getIssue(ISSUE), ISSUE, backed.id).texts.map((text) => text.awaiting_approval);
  expect(await awaiting()).toEqual([false, false]);
  await edit({ body: "b2" });
  expect(await awaiting()).toEqual([false, true]);
});

it("起票後の依存の追加は両方向の edge ごとに成否を返し、記録に残す", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  for (const number of [1, 7, 8]) github.scriptIssue(number, { title: "t", body: "b", comments: [] });
  github.scriptBlockedByFailureFor(7, new Error("cycle"));
  const result = await runGitHubVerb({
    db, task, github, sessionId: session, now: () => NOW, inputsOf: () => ({ ...WRITE_INPUTS, requested: ["dependency_add"] }),
    call: { verb: "gh_issue_edit", args: { number: 1, add_blocked_by: [7], add_blocking: [8] } },
  });
  const edges = [
    { waiting_issue: 1, blocking_issue: 7, action: "add", failure: "cycle" },
    { waiting_issue: 8, blocking_issue: 1, action: "add", failure: null },
  ];
  expect(result.dependencies).toEqual(edges);
  expect(issueDependencyWrites(db, ISSUE)).toMatchObject(edges);
  expect(github.blockedBy).toEqual([{ repo: "acme/widget", waiting: 8, blocker: 1 }]);
});

it.each([
  ["session", "crab", "session", null],
  ["session", "crab", "task", "dependency_remove:task"],
  ["task", "crab", "task", null],
  ["task", "crab", "other", "dependency_remove:agent"],
  ["agent", "crab", "other", null],
  ["agent", "fish", "other", "dependency_remove:any"],
  ["any", "fish", "other", null],
] as const)("dependency_remove:%s は edge を張った書き手の段で外す (%s, %s)", async (scope, agent, relation, refusal) => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  github.scriptIssue(7, { title: "t", body: "b", comments: [] });
  await runGitHubVerb({
    db, task, github, sessionId: session, now: () => NOW, inputsOf: () => DEPENDENCY_INPUTS,
    call: { verb: "gh_issue_create", args: { title: "t", body: "b", blocking: [7] } },
  });
  const editor = relation === "other" ? registerTask(db, { type: "work", title: "edit", purpose: "p", completion_criteria: "c", workspace: "widget" }, NOW, ...HUMAN_WEBUI) : task;
  const result = await runGitHubVerb({
    db, task: editor, github, sessionId: relation === "session" ? session : markPickedUp(db, editor.id, NOW, agent), now: () => NOW,
    inputsOf: () => ({ ...WRITE_INPUTS, requested: [`dependency_remove:${scope}`], author: { name: agent } }),
    call: { verb: "gh_issue_edit", args: { number: 7, remove_blocked_by: [1] } },
  });
  const edge = { waiting_issue: 7, blocking_issue: 1, action: "remove", failure: refusal ? expect.stringContaining(refusal) : null };
  expect(result.dependencies).toEqual([edge]);
  expect(issueDependencyWrites(db, ISSUE).at(-1)).toMatchObject(edge);
  expect(github.blockedBy).toHaveLength(refusal ? 1 : 0);
});

function dependencyEdits() {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  for (const number of [1, 7, 8]) github.scriptIssue(number, { title: "t", body: "b", comments: [] });
  const edit = (requested: string[], args: Partial<Extract<GitHubVerbInput, { verb: "gh_issue_edit" }>["args"]>) => runGitHubVerb({
    db, task, github, sessionId: session, now: () => NOW, inputsOf: () => ({ ...WRITE_INPUTS, requested }),
    call: { verb: "gh_issue_edit", args: { number: 1, ...args } },
  });
  return { db, github, edit };
}

it("GitHub で外れてから timeout し、人間が張り直すと、古い event が見えても元の session は外せない", async () => {
  const { db, github, edit } = dependencyEdits();
  await edit(["dependency_add"], { add_blocking: [7] });
  const waiting = { ...ISSUE, number: 7 };
  const original = await github.blockedByEvent(waiting, 1);
  const remove = github.removeBlockedBy.bind(github);
  vi.spyOn(github, "removeBlockedBy").mockImplementationOnce(async (ref, blocker) => {
    await remove(ref, blocker);
    throw new Error("timeout");
  });
  const args = { remove_blocking: [7] };
  await edit(["dependency_remove:session"], args);
  await github.addBlockedBy(waiting, 1);
  vi.spyOn(github, "blockedByEvent").mockResolvedValueOnce(original);
  const refused = await edit(["dependency_remove:session"], args);
  expect(refused.dependencies).toMatchObject([{ failure: expect.stringContaining("dependency_remove:any") }]);
  expect((await edit(["dependency_remove:any"], args)).dependencies).toMatchObject([{ failure: null }]);
  expect(issueDependencyWrites(db, ISSUE).slice(-3).map((edge) => edge.failure)).toEqual(["timeout", expect.stringContaining("dependency_remove:any"), null]);
});

it("GitHub で直接張り直した依存だけが :any を要し、同じ呼び出しの別の依存は外せる", async () => {
  const { db, github, edit } = dependencyEdits();
  await edit(["dependency_add"], { add_blocked_by: [7, 8] });
  await github.removeBlockedBy(ISSUE, 7);
  await github.addBlockedBy(ISSUE, 7);
  const result = await edit(["dependency_remove:agent"], { remove_blocked_by: [7, 8] });
  const edges = [
    { waiting_issue: 1, blocking_issue: 7, action: "remove", failure: expect.stringContaining("dependency_remove:any") },
    { waiting_issue: 1, blocking_issue: 8, action: "remove", failure: null },
  ];
  expect(result.dependencies).toEqual(edges);
  expect(issueDependencyWrites(db, ISSUE).slice(-2)).toMatchObject(edges);
  expect((await edit(["dependency_remove:any"], { remove_blocked_by: [7] })).dependencies).toMatchObject([{ failure: null }]);
});

it("記録に無い依存は :any だけが外せ、外した後に人間が張り直した依存も同じ扱いになる", async () => {
  const { db, github, edit } = dependencyEdits();
  await edit(["dependency_add"], { add_blocking: [7] });
  await edit(["dependency_remove:session"], { remove_blocking: [7] });
  for (const number of [7, 8]) await github.addBlockedBy({ ...ISSUE, number }, 1);
  const refused = await edit(["dependency_remove:agent"], { remove_blocking: [7, 8] });
  expect(refused.dependencies).toEqual([7, 8].map((waiting_issue) => ({
    waiting_issue, blocking_issue: 1, action: "remove", failure: expect.stringContaining("dependency_remove:any"),
  })));
  const result = await edit(["dependency_remove:any"], { remove_blocking: [9, 7, 8] });
  const removed = [
    { waiting_issue: 9, blocking_issue: 1, action: "remove", failure: "dependency not found" },
    { waiting_issue: 7, blocking_issue: 1, action: "remove", failure: null },
    { waiting_issue: 8, blocking_issue: 1, action: "remove", failure: null },
  ];
  expect(result.dependencies).toEqual(removed);
  expect(issueDependencyWrites(db, ISSUE).slice(-3)).toMatchObject(removed);
  expect(github.blockedBy).toEqual([]);
});

it.each([
  ["dependency_add", { add_label: [] }, "issue_edit:session"],
  ["issue_edit:any", { add_blocked_by: [] }, "dependency_add"],
  ["dependency_add", { remove_blocking: [7] }, "dependency_remove:session"],
  ["dependency_remove:any", { title: "t" }, "issue_edit:session"],
])("%s だけの session は開いていない欄 %o を渡すと要る操作を理由に拒まれる", async (operation, args, needed) => {
  const { db, task, session } = pickedUpWork();
  await expect(runGitHubVerb({
    db, task, github: new FakeGitHubClient(), sessionId: session, now: () => NOW, inputsOf: () => ({ ...WRITE_INPUTS, requested: [operation] }),
    call: { verb: "gh_issue_edit", args: { number: 1, ...args } },
  })).rejects.toThrow(needed);
});
