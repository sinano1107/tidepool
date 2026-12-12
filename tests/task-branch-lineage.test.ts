import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { openDb } from "../src/db.js";
import { registerTask } from "../src/tasks.js";
import { resolveTaskBranchLineage } from "../src/workspace.js";
import {
  api,
  bootTidepool,
  checkoutOf,
  checkoutTaskBranch,
  commitWork,
  completeIntegrationReviewViaMcp,
  completeOnTaskBranch,
  GIT_FIXTURE_TEST_TIMEOUT,
  git,
  HOUR,
  HUMAN_WEBUI,
  makeLandingWorkspace,
  makeWorkspace,
  mcpClient,
  queueWork,
  registerWork,
  servedQuarantineQuestion,
  squashTaskIntoOrigin,
  type Tidepool,
  WORK_COMPLETION,
} from "./harness.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
const MINUTE = 60 * 1000;

/** 後始末は回収済み観測の後ろ = microtask の先にある。 */
const settle = () => new Promise((resolve) => setImmediate(resolve));

afterEach(async () => {
  await t?.stop();
});

async function complete(taskId: string): Promise<void> {
  const client = await mcpClient(t.mcpBaseUrl, taskId);
  await client.callTool({ name: "complete_task", arguments: WORK_COMPLETION });
  await client.close();
}

async function decompose(taskId: string, title: string): Promise<void> {
  const client = await mcpClient(t.mcpBaseUrl, taskId);
  await client.callTool({
    name: "decompose",
    arguments: {
      reason: `${title} is an independent slice`,
      children: [{ title, purpose: `purpose of ${title}`, completion_criteria: `${title} is done` }],
    },
  });
  await client.close();
}

async function rebaseLandOutside(workspacePath: string, taskId: string): Promise<void> {
  const merger = await tempDir("tidepool-lineage-rebase-");
  const origin = git(workspacePath, "remote", "get-url", "origin");
  git(merger, "clone", origin, ".");
  writeFileSync(join(merger, "protected.txt"), "protected branch advanced\n");
  git(merger, "add", "protected.txt");
  git(merger, "commit", "-m", "advance protected branch");
  git(merger, "fetch", workspacePath, `task/${taskId}:landed`);
  git(merger, "cherry-pick", "landed");
  git(merger, "push", "origin", "main");
}

it("memory_repair は review と同じ lineage —— ブランチを持たず、親のブランチがあれば保護ブランチへ merge 済みでもそれを読み口にし、無ければ保護ブランチ(ADR 0272 決定6)", async () => {
  const workspace = await makeWorkspace("memory-repair-lineage");
  const db = openDb(":memory:");
  const parent = registerTask(db, { type: "work", title: "parent", purpose: "p", completion_criteria: "c", workspace: workspace.name }, new Date(0), ...HUMAN_WEBUI);
  const lineage = (type: "work" | "review" | "memory_repair") =>
    resolveTaskBranchLineage(db, workspace, registerTask(db, { type, title: type, purpose: "p", completion_criteria: "c", parent_id: parent.id }, new Date(0), BOARD_ACTOR_ID, "board"), () => new Date(0)).branch;
  expect(lineage("memory_repair")).toBeUndefined();

  checkoutTaskBranch(db, workspace, parent.id, "main");
  commitWork(workspace.path, "parent.txt", "parent work\n");
  git(workspace.path, "checkout", "main");
  git(workspace.path, "merge", "--no-ff", `task/${parent.id}`, "-m", "merge parent");
  completeOnTaskBranch(db, parent, "tako", new Date(0));

  expect(lineage("work")).toBeUndefined();
  expect(lineage("review")).toBe(`task/${parent.id}`);
  expect(lineage("memory_repair")).toBe(`task/${parent.id}`);
  db.close();
});

it("decompose の子は親ブランチから切られ、完了すると親ブランチへ戻って PR も着地 question も作らない", async () => {
  const workspace = await makeWorkspace("lineage");
  t = await bootTidepool({ workspace });
  const parent = await registerWork(t, "integrate the feature");
  await t.clock.advance(HOUR);

  writeFileSync(join(checkoutOf(t.db, parent.id), "parent.txt"), "parent work\n");
  const parentClient = await mcpClient(t.mcpBaseUrl, parent.id);
  await parentClient.callTool({
    name: "decompose",
    arguments: {
      reason: "the child can be implemented independently",
      children: [
        {
          title: "implement the child",
          purpose: "finish one part",
          completion_criteria: "the child artifact exists",
        },
      ],
    },
  });
  await parentClient.close();

  const child = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.parent_id === parent.id,
  );
  await t.clock.advance(HOUR);
  expect(git(workspace.path, "show", `task/${child.id}:parent.txt`)).toBe("parent work");

  commitWork(checkoutOf(t.db, child.id), "child.txt", "child work\n");
  await complete(child.id);

  expect(git(workspace.path, "show", `task/${parent.id}:child.txt`)).toBe("child work");
  expect(t.github.requests).toEqual([]);
  expect(
    (await api(t.baseUrl, "GET", "/api/tasks")).json.filter(
      (task: any) => task.type === "question",
    ),
  ).toEqual([]);
  // 子の後始末の完走が契機になり(ADR 0119 決定3)、unblock された親が tick を待たずに
  // 自ブランチへ戻る —— 休止位置の main はその pickup が動かす
  await settle();
  expect(t.worker.started.map((task) => task.id)).toEqual([parent.id, child.id, parent.id]);
  // ADR 0356 決定2: 親の再開は merge back の後の自ブランチから task の checkout を作り直す(旧: 名前の場所の HEAD が親のブランチへ戻った)
  const resumed = checkoutOf(t.db, parent.id);
  expect(git(resumed, "show", "HEAD:child.txt")).toBe("child work");
  expect(git(workspace.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
});

it("完了時 review は元 PR が merge 済みでも被レビュータスクの恒久ブランチから切られる", async () => {
  const workspace = await makeWorkspace("review-lineage");
  t = await bootTidepool({ workspace });
  const reviewed = await registerWork(t, "ship reviewed work");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, reviewed.id), "reviewed.txt", "review this\n");
  await complete(reviewed.id);

  git(workspace.path, "merge", "--no-ff", `task/${reviewed.id}`, "-m", "merge reviewed work");
  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.type === "review" && task.parent_id === reviewed.id,
  );
  await t.clock.advance(HOUR);

  expect(git(workspace.path, "rev-parse", `task/${review.id}`)).toBe(
    git(workspace.path, "rev-parse", `task/${reviewed.id}`),
  );
  expect(git(workspace.path, "rev-parse", `task/${review.id}`)).not.toBe(
    git(workspace.path, "rev-parse", "main"),
  );
});

it("review の完了は生成物を被レビュー work ブランチへ merge back しない", async () => {
  const workspace = await makeWorkspace("review-transparent-release");
  t = await bootTidepool({ workspace });
  const reviewed = await registerWork(t, "review without branch pollution");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, reviewed.id), "reviewed.txt", "reviewed work\n");
  await complete(reviewed.id);

  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.type === "review" && task.parent_id === reviewed.id,
  );
  await t.clock.advance(HOUR);
  const reviewedHead = git(workspace.path, "rev-parse", `task/${reviewed.id}`);
  const reviewCheckout = checkoutOf(t.db, review.id);
  commitWork(reviewCheckout, "review-output.txt", "generated during review\n");

  // 旧: `complete_task` を呼んでいた —— 統合点レビューの verb ではないので拒まれ、review の commit が名前の場所の HEAD に乗って
  // いたから測れていた。本物の完了の verb で解放し、解放が済んだ(checkout が消えた)後に読む
  expect((await completeIntegrationReviewViaMcp(t, review.id)).isError ?? false).toBe(false);

  await vi.waitFor(() => expect(existsSync(reviewCheckout)).toBe(false));
  expect(git(workspace.path, "rev-parse", `task/${reviewed.id}`)).toBe(reviewedHead);
});

it("review の修理は元 PR が未 merge なら被レビュー work へ戻り、PR を増やさない", async () => {
  const { workspace } = await makeLandingWorkspace("open-pr-repair");
  t = await bootTidepool({ workspace });
  const reviewed = await registerWork(t, "ship repairable work");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, reviewed.id), "reviewed.txt", "needs review\n");
  await complete(reviewed.id);

  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.type === "review" && task.parent_id === reviewed.id,
  );
  await t.clock.advance(HOUR);
  await decompose(review.id, "repair the reviewed work");
  const repair = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.parent_id === review.id,
  );
  await t.clock.advance(HOUR);
  expect(git(workspace.path, "rev-parse", `task/${repair.id}`)).toBe(
    git(workspace.path, "rev-parse", `task/${reviewed.id}`),
  );

  commitWork(checkoutOf(t.db, repair.id), "repair.txt", "fixed\n");
  await complete(repair.id);

  expect(git(workspace.path, "show", `task/${reviewed.id}:repair.txt`)).toBe("fixed");
  // 被レビュー work の着地は付帯子(review)の決着待ちで、修理を取り込んでから
  // 1本だけ開く(ADR 0092 決定1)
  expect(t.github.requests).toEqual([]);
  await api(t.baseUrl, "POST", `/api/tasks/${review.id}/move`, { after: null });
  await t.clock.advance(HOUR);
  await completeIntegrationReviewViaMcp(t, review.id);

  expect(t.github.requests).toHaveLength(1);
  expect(t.github.requests[0]?.branch).toBe(`task/${reviewed.id}`);
});

it("review の修理は元 PR が merge 済みなら保護ブランチから切られ、自分の PR を開く", async () => {
  const { workspace } = await makeLandingWorkspace("merged-pr-repair");
  t = await bootTidepool({ workspace });
  const reviewed = await registerWork(t, "ship merged work");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, reviewed.id), "reviewed.txt", "merged work\n");
  // 外での merge は review の session の外で起こす —— 後始末の完走は pickup の契機なので
  // (ADR 0119 決定3)、止めておかないと review が先に枠へ入り、この push を session 中の ref の
  // 変化として quarantine に落とす
  await api(t.baseUrl, "POST", "/api/pause", { paused: true });
  await complete(reviewed.id);
  // 別の clone から押す —— 盤面の checkout から押すと写し(`refs/remotes/origin/main`)まで休止中に動き、次の pickup の
  // 比較が止める(ADR 0351 決定2)
  const merger = await tempDir("tidepool-lineage-outside-merge-");
  git(merger, "clone", workspace.repo!, ".");
  git(merger, "fetch", workspace.path, `task/${reviewed.id}:landed`);
  git(merger, "push", "origin", "landed:main");

  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.type === "review" && task.parent_id === reviewed.id,
  );
  await api(t.baseUrl, "POST", "/api/pause", { paused: false });
  await decompose(review.id, "repair merged work");
  const repair = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.parent_id === review.id,
  );
  await t.clock.advance(HOUR);
  expect(git(workspace.path, "rev-parse", `task/${repair.id}`)).toBe(
    git(workspace.path, "rev-parse", "main"),
  );

  commitWork(checkoutOf(t.db, repair.id), "repair.txt", "fixed after merge\n");
  await complete(repair.id);

  // 被レビュー work 側の PR は付帯子(review)の決着待ちで開かない(ADR 0092 決定1)
  // ので、開くのは修理自身の1本だけ
  expect(t.github.requests).toHaveLength(1);
  expect(t.github.requests[0]?.branch).toBe(`task/${repair.id}`);
});

it.each(["squash", "rebase"] as const)(
  "review の修理は元 PR が %s merge 済みでも保護ブランチから切られ、自分の PR を開く",
  async (method) => {
    const { workspace } = await makeLandingWorkspace(`${method}-merged-pr-repair`);
    t = await bootTidepool({ workspace });
    const reviewed = await registerWork(t, `ship ${method}-merged work`);
    await t.clock.advance(HOUR);
    commitWork(checkoutOf(t.db, reviewed.id), "reviewed.txt", "merged work\n");
    await complete(reviewed.id);
    if (method === "squash") await squashTaskIntoOrigin(workspace, reviewed.id);
    else await rebaseLandOutside(workspace.path, reviewed.id);

    const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
      (task: any) => task.type === "review" && task.parent_id === reviewed.id,
    );
    await t.clock.advance(HOUR);
    await decompose(review.id, `repair ${method}-merged work`);
    const repair = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
      (task: any) => task.parent_id === review.id,
    );
    await t.clock.advance(HOUR);

    expect(git(workspace.path, "rev-parse", `task/${repair.id}`)).toBe(
      git(workspace.path, "rev-parse", "refs/remotes/origin/main"),
    );
    expect(git(workspace.path, "rev-parse", `task/${repair.id}`)).not.toBe(
      git(workspace.path, "rev-parse", `task/${reviewed.id}`),
    );
    commitWork(checkoutOf(t.db, repair.id), "repair.txt", `fixed after ${method} merge\n`);
    await complete(repair.id);

    expect(t.github.requests).toHaveLength(1);
    expect(t.github.requests[0]).toMatchObject({
      branch: `task/${repair.id}`,
      base: "main",
    });
  },
);

it.each([
  ["人間が squash された行を後から書き換えると fork 元が保護ブランチから被レビューのブランチへ切り替わる", true],
  ["切り替わりの無い対照", false],
] as const)("#3202: 盤面の外で squash 着地した work の修理子は、人間が保護ブランチへ入れた人間しか書けない path を自分の差分に数えずに完了する —— %s(ADR 0479 決定2)", async (_label, editLater) => {
  const { workspace } = await makeLandingWorkspace(`fork-switch-3202-${editLater}`);
  t = await bootTidepool({ workspace });
  const humanPush = async (path: string, body: string) => {
    const clone = await tempDir("tidepool-3202-human-");
    git(clone, "clone", workspace.repo!, ".");
    commitWork(clone, path, body);
    git(clone, "push", "origin", "HEAD:main");
  };
  const reviewed = await registerWork(t, "ship reviewed work");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, reviewed.id), "reviewed.txt", "merged work\n");
  await complete(reviewed.id);
  await humanPush(".mcp.json", "{}\n");
  await squashTaskIntoOrigin(workspace, reviewed.id);

  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.type === "review" && task.parent_id === reviewed.id);
  await t.clock.advance(HOUR);
  await decompose(review.id, "repair");
  const repair = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.parent_id === review.id);
  await t.clock.advance(HOUR);
  const cut = git(workspace.path, "rev-parse", `task/${repair.id}`);
  expect(cut).toBe(git(workspace.path, "rev-parse", "refs/remotes/origin/main"));

  if (editLater) {
    await humanPush("reviewed.txt", "edited by a human\n");
    const client = await mcpClient(t.mcpBaseUrl, repair.id);
    await client.callTool({ name: "escalate", arguments: { context: "need a choice", questions: [{ title: "which?", options: ["a", "b"], recommendation: "a" }] } });
    await client.close();
    const question = (await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.type === "question" && task.parent_id === repair.id);
    expect((await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["a"] })).status).toBe(200);
    await t.clock.advance(HOUR);
    expect(git(workspace.path, "rev-parse", "refs/remotes/origin/main")).not.toBe(cut);
    expect(git(workspace.path, "rev-parse", `task/${repair.id}`)).toBe(cut);
  }

  commitWork(checkoutOf(t.db, repair.id), "repair.txt", "fixed\n");
  await complete(repair.id);
  expect((await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: any) => task.id === repair.id).status).toBe("done");
});

it("ルート review の修理子は work の祖先がないため保護ブランチから切られる", async () => {
  const workspace = await makeWorkspace("root-review-repair");
  t = await bootTidepool({ workspace });
  const review = (
    await api(t.baseUrl, "POST", "/api/tasks", {
      type: "review",
      title: "audit the workspace",
      purpose: "find independent issues",
      completion_criteria: "findings are recorded",
    })
  ).json;
  await t.clock.advance(HOUR);
  await decompose(review.id, "repair the audit finding");
  const repair = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.parent_id === review.id,
  );
  await t.clock.advance(HOUR);

  expect(git(workspace.path, "rev-parse", `task/${repair.id}`)).toBe(
    git(workspace.path, "rev-parse", "main"),
  );
});

it("入れ子の decompose はルートから親まで候補を進め、直近の統合幹から孫を切る", async () => {
  const workspace = await makeWorkspace("nested-lineage");
  t = await bootTidepool({ workspace });
  const parent = await registerWork(t, "parent integration");
  await t.clock.advance(HOUR);
  writeFileSync(join(checkoutOf(t.db, parent.id), "parent.txt"), "parent\n");
  await decompose(parent.id, "first child");

  const child = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.parent_id === parent.id,
  );
  await t.clock.advance(HOUR);
  writeFileSync(join(checkoutOf(t.db, child.id), "child.txt"), "child\n");
  await decompose(child.id, "nested child");
  expect(git(workspace.path, "diff", "--name-only", `task/${parent.id}..task/${child.id}`)).toBe(
    "child.txt",
  );

  const grandchild = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.parent_id === child.id,
  );
  await t.clock.advance(HOUR);

  expect(git(workspace.path, "rev-parse", `task/${grandchild.id}`)).toBe(
    git(workspace.path, "rev-parse", `task/${child.id}`),
  );
  expect(git(workspace.path, "show", `task/${grandchild.id}:parent.txt`)).toBe("parent");
  expect(git(workspace.path, "show", `task/${grandchild.id}:child.txt`)).toBe("child");
});

it("先行する兄弟の merge back 後に pickup された兄弟は、その成果を含む親ブランチから切られる", async () => {
  const workspace = await makeWorkspace("sibling-lineage");
  t = await bootTidepool({ workspace });
  const parent = await registerWork(t, "integrate siblings");
  await t.clock.advance(HOUR);
  const client = await mcpClient(t.mcpBaseUrl, parent.id);
  await client.callTool({
    name: "decompose",
    arguments: {
      reason: "the two slices can run in queue order",
      children: [
        { title: "first sibling", purpose: "first", completion_criteria: "first done" },
        { title: "second sibling", purpose: "second", completion_criteria: "second done" },
      ],
    },
  });
  await client.close();

  const children = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter(
    (task: any) => task.parent_id === parent.id,
  );
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, children[0].id), "first.txt", "first result\n");
  await complete(children[0].id);
  await t.clock.advance(HOUR);

  expect(git(workspace.path, "show", `task/${children[1].id}:first.txt`)).toBe("first result");
  expect(git(workspace.path, "rev-parse", `task/${children[1].id}`)).toBe(
    git(workspace.path, "rev-parse", `task/${parent.id}`),
  );
});

it("decompose 子の review 修理は、着地済みの子ブランチを飛ばして現在の親統合幹から切られる", async () => {
  const workspace = await makeWorkspace("decomposed-review-repair");
  t = await bootTidepool({ workspace });
  const parent = await registerWork(t, "parent integration");
  await t.clock.advance(HOUR);
  const parentClient = await mcpClient(t.mcpBaseUrl, parent.id);
  await parentClient.callTool({
    name: "decompose",
    arguments: {
      reason: "the reviewed child is independent",
      children: [
        {
          title: "reviewed child",
          purpose: "produce the child result",
          completion_criteria: "child result exists",
          review_flag: true,
        },
      ],
    },
  });
  await parentClient.close();

  const child = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.parent_id === parent.id && task.type === "work",
  );
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, child.id), "child.txt", "child result\n");
  await complete(child.id);

  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.parent_id === child.id && task.type === "review",
  );
  await t.clock.advance(HOUR);
  writeFileSync(join(checkoutOf(t.db, parent.id), "parent-progress.txt"), "new parent work\n");
  // 解放系 verb の後始末の完走は pickup の契機(ADR 0119 決定3)なので、次に枠へ入れたい行は
  // verb の前に先頭へ置き、verb の後に作られる行は pause の間に先頭へ置いてから再開する
  await api(t.baseUrl, "POST", `/api/tasks/${review.id}/move`, { after: null });
  await decompose(parent.id, "second integration child");
  await t.clock.advance(HOUR);
  await api(t.baseUrl, "POST", "/api/pause", { paused: true });
  await decompose(review.id, "repair the reviewed child");

  const repair = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.parent_id === review.id && task.type === "work",
  );
  await api(t.baseUrl, "POST", `/api/tasks/${repair.id}/move`, { after: null });
  await api(t.baseUrl, "POST", "/api/pause", { paused: false });

  expect(git(workspace.path, "rev-parse", `task/${repair.id}`)).toBe(
    git(workspace.path, "rev-parse", `task/${parent.id}`),
  );
  expect(git(workspace.path, "rev-parse", `task/${repair.id}`)).not.toBe(
    git(workspace.path, "rev-parse", `task/${child.id}`),
  );
  expect(git(workspace.path, "show", `task/${repair.id}:parent-progress.txt`)).toBe(
    "new parent work",
  );
});

it("付帯子の実行中に祖先が着地したら、完了時の再解決で保護ブランチへ帰り先を切り替える", async () => {
  const { workspace } = await makeLandingWorkspace("landing-reresolution");
  t = await bootTidepool({ workspace });
  const reviewed = await registerWork(t, "work that lands during repair");
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, reviewed.id), "reviewed.txt", "reviewed work\n");
  await complete(reviewed.id);

  const review = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.parent_id === reviewed.id && task.type === "review",
  );
  await t.clock.advance(HOUR);
  await decompose(review.id, "repair after moving base");
  const repair = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.parent_id === review.id && task.type === "work",
  );
  await t.clock.advance(HOUR);
  expect(git(workspace.path, "rev-parse", `task/${repair.id}`)).toBe(
    git(workspace.path, "rev-parse", `task/${reviewed.id}`),
  );

  // 着地は**盤面の checkout の外で**起こす(ADR 0064 決定1/3): workspace 自身から
  // push すると `refs/remotes/origin/task/*` が動き、セッション中の ref 変更として
  // 正しく quarantine に落ちる。fetch は相手側を読むだけなので workspace は動かない。
  const merger = await tempDir("tidepool-lineage-merger-");
  git(merger, "clone", workspace.repo!, ".");
  git(merger, "fetch", workspace.path, `task/${reviewed.id}:landed`);
  git(merger, "merge", "--no-ff", "landed", "-m", "merge reviewed work");
  git(merger, "push", "origin", "main");

  commitWork(checkoutOf(t.db, repair.id), "repair.txt", "repair after landing\n");
  await complete(repair.id);

  // 祖先の PR は付帯子(review)の決着待ちで開かない(ADR 0092 決定1)ので、開くのは
  // 帰り先を切り替えた修理自身の1本だけ
  expect(t.github.requests).toHaveLength(1);
  expect(t.github.requests[0]?.branch).toBe(`task/${repair.id}`);
  expect(git(workspace.path, "diff", "--name-only", `task/${reviewed.id}..task/${repair.id}`)).toBe(
    "repair.txt",
  );
});

// ADR 0492 決定1・2: conflict は書く先だけを止める —— 後始末が突く収束が作業台と question を立て、関係の無い根は走り続ける
it("後始末の merge back が conflict しても完了は維持し、workspace の Quarantine は立たず、帰り先に作業台の question が立って関係の無い根の task が pickup される", async () => {
  const workspace = await makeWorkspace("lineage-conflict");
  t = await bootTidepool({ workspace });
  const parent = await registerWork(t, "conflicting integration");
  await t.clock.advance(HOUR);
  writeFileSync(join(checkoutOf(t.db, parent.id), "shared.txt"), "base\n");
  const parentClient = await mcpClient(t.mcpBaseUrl, parent.id);
  await parentClient.callTool({
    name: "decompose",
    arguments: {
      reason: "the sibling may integrate before the conflicting child resumes",
      children: [
        { title: "conflicting child", purpose: "first", completion_criteria: "first done" },
        { title: "advancing sibling", purpose: "second", completion_criteria: "second done" },
      ],
    },
  });
  await parentClient.close();

  const [child, sibling] = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter(
    (task: any) => task.parent_id === parent.id && task.type === "work",
  );
  await t.clock.advance(HOUR); // 子は親の当時の先端から分岐する

  // 親ブランチが進むのは**セッションの外**である(ADR 0064: 走っているセッションの
  // 傍らで祖先が動くこと自体が違反)。子は escalate で slot を手放し、その間に
  // 兄弟の統合が親を進め(実経路の順、ADR 0351 決定2)、回答で再開する —— 再開は既存ブランチの checkout だけなので
  // 分岐点は古いまま残り、merge back が衝突する。
  const escalated = await mcpClient(t.mcpBaseUrl, child.id);
  await escalated.callTool({
    name: "escalate",
    arguments: {
      context: "the ancestor branch may move before this slice resumes",
      questions: [
        {
          title: "which version of shared.txt",
          options: ["mine", "theirs"],
          recommendation: "mine",
        },
      ],
    },
  });
  await escalated.close();
  const question = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.type === "question" && task.parent_id === child.id,
  );

  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, sibling.id), "shared.txt", "parent version\n");
  await complete(sibling.id);

  await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["mine"] });
  commitWork(checkoutOf(t.db, child.id), "shared.txt", "child version\n");
  const unrelated = queueWork(t, "an unrelated root");

  await complete(child.id);

  await vi.waitFor(() => expect(t.worker.started.map((task) => task.id)).toContain(unrelated.id));
  const done = (await api(t.baseUrl, "GET", `/api/tasks/${child.id}`)).json;
  expect(done.status).toBe("done");
  expect(await servedQuarantineQuestion(t, "workspace", "lineage-conflict")).toBeUndefined();
  const tasks = (await api(t.baseUrl, "GET", "/api/tasks")).json;
  expect(tasks.filter((task: any) => task.type === "question" && task.status === "todo" && task.parent_id === parent.id).map((task: any) => task.title)).toEqual([
    `take in the merge of task/${child.id} into task/${parent.id}`,
  ]);
  expect(tasks.find((task: any) => task.id === parent.id).status).toBe("blocked");
  expect(t.github.requests).toEqual([]);
});

it("兄弟が親ブランチを進めた後の merge back は ff-only にせず、正当な merge commit を作る", async () => {
  const workspace = await makeWorkspace("non-ff-lineage");
  t = await bootTidepool({ workspace });
  const parent = await registerWork(t, "integrate divergent siblings");
  await t.clock.advance(HOUR);
  const parentClient = await mcpClient(t.mcpBaseUrl, parent.id);
  await parentClient.callTool({
    name: "decompose",
    arguments: {
      reason: "siblings may finish out of pickup order",
      children: [
        { title: "paused sibling", purpose: "first", completion_criteria: "first done" },
        { title: "finishing sibling", purpose: "second", completion_criteria: "second done" },
      ],
    },
  });
  await parentClient.close();

  const children = (await api(t.baseUrl, "GET", "/api/tasks")).json.filter(
    (task: any) => task.parent_id === parent.id && task.type === "work",
  );
  await t.clock.advance(HOUR);
  writeFileSync(join(checkoutOf(t.db, children[0].id), "paused.txt"), "paused result\n");
  const pausedClient = await mcpClient(t.mcpBaseUrl, children[0].id);
  await pausedClient.callTool({
    name: "escalate",
    arguments: {
      context: "one choice is needed before completion",
      questions: [
        {
          title: "continue the paused sibling?",
          options: ["continue", "stop"],
          recommendation: "continue",
        },
      ],
    },
  });
  await pausedClient.close();
  expect(
    git(workspace.path, "diff", "--name-only", `task/${parent.id}..task/${children[0].id}`),
  ).toBe("paused.txt");

  const question = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.type === "question" && task.parent_id === children[0].id,
  );
  await t.clock.advance(HOUR);
  commitWork(checkoutOf(t.db, children[1].id), "finished.txt", "finished result\n");
  await complete(children[1].id);

  await api(t.baseUrl, "POST", `/api/tasks/${question.id}/answer`, { answers: ["continue"] });
  await complete(children[0].id);

  expect(git(workspace.path, "show", `task/${parent.id}:paused.txt`)).toBe("paused result");
  expect(git(workspace.path, "show", `task/${parent.id}:finished.txt`)).toBe("finished result");
  expect(
    git(workspace.path, "rev-list", "--parents", "-n", "1", `task/${parent.id}`).split(" "),
  ).toHaveLength(3);
});

it("watchdog の slot 解放は WIP を子ブランチに残し、親へ merge back しない", async () => {
  const workspace = await makeWorkspace("watchdog-lineage");
  t = await bootTidepool({
    workspace,
    watchdog: { timeLimits: { work: MINUTE }, grace: MINUTE },
  });
  const parent = queueWork(t, "parent for failed child");
  await t.clock.advance(HOUR);
  await decompose(parent.id, "child that times out");
  const child = (await api(t.baseUrl, "GET", "/api/tasks")).json.find(
    (task: any) => task.parent_id === parent.id && task.type === "work",
  );
  // 分解の後始末の完走が契機になり、子は tick を待たずに枠へ入る(ADR 0119 決定3)
  await settle();
  expect(t.worker.started.map((task) => task.id)).toEqual([parent.id, child.id]);
  writeFileSync(join(checkoutOf(t.db, child.id), "timed-out.txt"), "unfinished child work\n");

  await t.clock.advance(MINUTE);
  await t.clock.advance(MINUTE);

  expect(git(workspace.path, "show", `task/${child.id}:timed-out.txt`)).toBe(
    "unfinished child work",
  );
  expect(git(workspace.path, "diff", "--name-only", `task/${parent.id}..task/${child.id}`)).toBe(
    "timed-out.txt",
  );
});
