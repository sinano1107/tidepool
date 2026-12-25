import { expect, it, vi } from "vitest";
import { HUMAN_ACTOR_ID } from "../src/actor-id.js";
import type { AgentView } from "../src/agent-create.js";
import { openDb } from "../src/db.js";
import { DomainError } from "../src/domain-error.js";
import type { IssueListItem } from "../src/github.js";
import { type GitHubVerbCallInputs, type GitHubVerbInput, githubVerbCalls, githubVerbSurface, issueDependencyWrites, runGitHubVerb } from "../src/github-verbs.js";
import { issueVersionOf, recordDoorComment } from "../src/issue-trust.js";
import { surfacedGitHubOperations } from "../src/mcp.js";
import { type AuthorityProfile, UnknownAgentError } from "../src/registry.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { expandIssue, registerTask } from "../src/tasks.js";
import { UnknownWorkspaceError } from "../src/workspace.js";
import { FakeGitHubClient } from "./fakes.js";
import { HUMAN_WEBUI, markPickedUp } from "./harness.js";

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
  expect(githubVerbSurface(db, task, { ...WRITE_INPUTS, requested: ["dependency_add"] }).verbs).toEqual([]);
  expect(githubVerbSurface(db, task, { ...WRITE_INPUTS, requested: ["issue_create", "dependency_add"] }).verbs).toEqual(["gh_issue_create"]);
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
  expect(githubVerbCalls(db, task.id)).toMatchObject([{ outcome: "ok", written: { issue_number: 1 } }]);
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
  const filed = [{ outcome: "ok", written: { issue_number: 1 } }];

  const call = runGitHubVerb({
    db, task, inputsOf: () => DEPENDENCY_INPUTS, github, sessionId: session, now: () => NOW,
    call: { verb: "gh_issue_create", args: { title: "parser bug", body: "steps", blocked_by: [7], blocking: [8] } },
  });
  await vi.waitFor(() => expect(githubVerbCalls(db, task.id)).toMatchObject(filed));
  expect(at(1)).toEqual([]);

  release.get(7)!();
  await vi.waitFor(() => expect(at(7)).toMatchObject([{ task_id: task.id, waiting_issue: 1, blocking_issue: 7, failure: null }]));
  expect(at(8)).toEqual([]);

  release.get(8)!();
  await call;
  expect(at(8)).toMatchObject([{ waiting_issue: 8, blocking_issue: 1, failure: null }]);
  expect(githubVerbCalls(db, task.id)).toMatchObject(filed);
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

  expect(githubVerbCalls(db, task.id)).toEqual([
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

// ADR 0450 決定3: 書き込みの行は、書いた先の repo と、作った issue の番号またはコメントの id と URL を欄で持つ —— 読み手(#4081 / #4082)は
// 今の宣言から導き直さずに引ける(ADR 0430 決定1 の形: 書いた時点の repo を記録し、引き直さない)
it("起票とコメントの行は、書いた repo・issue の番号・コメントの id・URL を持ち、読みの行は持たない", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  const run = (call: GitHubVerbInput) => runGitHubVerb({ db, task, inputsOf: () => WRITE_INPUTS, github, sessionId: session, call, now: () => NOW });

  // 偽の GitHub は新しい client で番号を 1 から振る
  await run({ verb: "gh_issue_create", args: { title: "parser bug", body: "steps" } });
  await run({ verb: "gh_issue_comment", args: { number: 1, body: "more" } });
  await run({ verb: "gh_issue_view", args: { number: 1 } });

  expect(githubVerbCalls(db, task.id).map((row) => [row.outcome, row.written])).toEqual([
    ["ok", { issue_repo: "acme/widget", issue_number: 1, comment_id: null, url: "https://github.com/acme/widget/issues/1" }],
    ["ok", { issue_repo: "acme/widget", issue_number: 1, comment_id: expect.any(Number), url: expect.stringMatching(/^https:\/\/github\.com\/acme\/widget\/issues\/1#issuecomment-\d+$/) }],
    ["ok", undefined],
  ]);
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

// 書いたが gh の出力が読めなかった書き込みは失敗ではない —— 行は ok で、分かっていること(repo、コメントなら issue の番号)だけを持つ
it("書いたが出力の読めない起票とコメントの行は ok で、書いた repo とコメントした issue の番号だけを持つ", async () => {
  const { db, task, session } = pickedUpWork();
  const github = new FakeGitHubClient();
  github.scriptIssue(12, { title: "parser bug", body: "steps", comments: [] });
  github.scriptUnreadWriteOutput();
  const run = (call: GitHubVerbInput) => runGitHubVerb({ db, task, inputsOf: () => WRITE_INPUTS, github, sessionId: session, call, now: () => NOW });

  await run({ verb: "gh_issue_create", args: { title: "parser bug", body: "steps" } });
  await run({ verb: "gh_issue_comment", args: { number: 12, body: "more" } });

  expect(githubVerbCalls(db, task.id).map((row) => [row.outcome, row.written])).toEqual([
    ["ok", { issue_repo: "acme/widget", issue_number: null, comment_id: null, url: null }],
    ["ok", { issue_repo: "acme/widget", issue_number: 12, comment_id: null, url: null }],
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
    ...WRITE_INPUTS, requested: ["comment_edit:any"], profile: { ...READER, outward_ceiling: "external_append" },
  });
  expect(surface.hidden).toEqual({ operations: ["comment_edit:any"], reason: "ceiling" });
});
