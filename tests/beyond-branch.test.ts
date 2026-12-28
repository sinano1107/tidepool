import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { type BeyondBranchItem, beyondBranch, describeBeyondBranch, type Operation } from "../src/beyond-branch.js";
import { type Db, openDb } from "../src/db.js";
import { TASK_DIFF_START_REF } from "../src/events.js";
import { CheckoutUnreadableError } from "../src/git.js";
import { pickupTask, registerTask, type Task } from "../src/tasks.js";
import type { TaskCheckoutPlace, WorkspaceConfig } from "../src/workspace.js";
import { beyondBranchRefusal, commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, prepareAtPickup } from "./harness.js";

// ADR 0481 決定1・2・9・10: task の checkout の作業がタスクブランチの tip で表せるかの判定(#3259 の表)。書く口が完了を拒む文の、項目の行で読む。
vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-10T00:00:00.000Z");

async function pickedUp(named?: WorkspaceConfig): Promise<{ db: Db; task: Task; place: TaskCheckoutPlace; checkout: string; branch: string }> {
  const db = openDb(":memory:");
  onTestFinished(() => void db.close());
  const workspace = named ?? (await makeWorkspace("beyond-branch"));
  const registered = registerTask(db, { type: "work", title: "work", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);
  const task = pickupTask(db, registered, "deckhand", NOW)!;
  const place = (await prepareAtPickup(db, workspace, task)) as TaskCheckoutPlace;
  return { db, task, place, checkout: place.path, branch: `task/${task.id}` };
}

/** 書く口が名指した項目の行 —— 受理すれば空。 */
const verdict = ({ db, task, place }: { db: Db; task: Task; place: TaskCheckoutPlace }) => beyondBranchRefusal(db, place, task.id, NOW);

/** `items` を名指す行 —— 言い方そのものは、この file の終わりの表が固定する。 */
const lines = ({ branch }: { branch: string }, items: BeyondBranchItem[]) => items.map((item) => describeBeyondBranch(item, branch));

const sha = (checkout: string, rev = "HEAD") => git(checkout, "rev-parse", rev);

it("detached HEAD で tip の上に積んだ commit は、HEAD の項目として当たる(#3252 の観測)", async () => {
  const s = await pickedUp();
  commitWork(s.checkout, "on-branch.txt", "on the branch\n");
  git(s.checkout, "checkout", "--quiet", "--detach");
  commitWork(s.checkout, "detached.txt", "detached work\n");

  expect(verdict(s)).toEqual(lines(s, [{ kind: "head", sha: sha(s.checkout) }]));
});

it("ブランチ `foo` に積んで detach したものは、全部 HEAD から辿れても HEAD と `foo` の項目として当たる", async () => {
  const s = await pickedUp();
  git(s.checkout, "checkout", "--quiet", "-b", "foo");
  commitWork(s.checkout, "foo.txt", "on foo\n");
  git(s.checkout, "checkout", "--quiet", "--detach");

  expect(verdict(s)).toEqual(lines(s, [
    { kind: "head", sha: sha(s.checkout) },
    { kind: "ref", ref: "refs/heads/foo", sha: sha(s.checkout) },
  ]));
});

it("HEAD が tip の祖先にあれば、到達は満たしても基準の崩れとして HEAD の項目が当たる", async () => {
  const s = await pickedUp();
  const ancestor = sha(s.checkout);
  commitWork(s.checkout, "work.txt", "work\n");
  git(s.checkout, "checkout", "--quiet", ancestor);

  expect(verdict(s)).toEqual(lines(s, [{ kind: "head", sha: ancestor }]));
});

it("HEAD が tip から分岐していれば HEAD の項目が当たる", async () => {
  const s = await pickedUp();
  const fork = sha(s.checkout);
  commitWork(s.checkout, "work.txt", "work\n");
  git(s.checkout, "checkout", "--quiet", fork);
  commitWork(s.checkout, "elsewhere.txt", "diverged\n");

  expect(verdict(s)).toEqual(lines(s, [{ kind: "head", sha: sha(s.checkout) }]));
});

it.each<[string, (checkout: string) => void]>([
  ["tip と同じ commit の別のブランチ名", (checkout) => git(checkout, "checkout", "--quiet", "-b", "foo")],
  ["tip ちょうどの detached", (checkout) => git(checkout, "checkout", "--quiet", "--detach")],
  ["何もしない", () => {}],
])("%s は当たらない", async (_, wander) => {
  const s = await pickedUp();
  commitWork(s.checkout, "work.txt", "work\n");
  wander(s.checkout);

  expect(verdict(s)).toEqual([]);
});

it("commit の無い HEAD(orphan)は読めないのでなく、基準の崩れとして HEAD の項目が当たる(ADR 0481 決定9)", async () => {
  const s = await pickedUp();
  git(s.checkout, "checkout", "--quiet", "--orphan", "fresh");

  expect(verdict(s)).toEqual(lines(s, [{ kind: "head", symref: "refs/heads/fresh" }]));
});

/** HEAD を動かさずに、tip の上の commit を1つ作る。 */
function detachedCommit(checkout: string): string {
  return git(checkout, "commit-tree", "-p", "HEAD", "-m", "aside", git(checkout, "rev-parse", "HEAD^{tree}"));
}

it.each<[string, (checkout: string) => string]>([
  ["tag", (checkout) => (git(checkout, "tag", "v1", detachedCommit(checkout)), "refs/tags/v1")],
  ["注釈付き tag(tip の上でも tag の object は tip から辿れない)", (checkout) => (git(checkout, "tag", "-a", "-m", "annotated", "v1"), "refs/tags/v1")],
  ["remote-tracking", (checkout) => (git(checkout, "update-ref", "refs/remotes/origin/side", detachedCommit(checkout)), "refs/remotes/origin/side")],
  ["notes", (checkout) => (git(checkout, "notes", "add", "-m", "a note"), "refs/notes/commits")],
  ["盤面の名前空間", (checkout) => (git(checkout, "update-ref", "refs/board/foo", detachedCommit(checkout)), "refs/board/foo")],
  ["blob", (checkout) => (git(checkout, "update-ref", "refs/blobs/x", git(checkout, "hash-object", "-w", "--stdin")), "refs/blobs/x")],
])("tip から辿れない object を指す %s の ref は、その ref の項目として当たる", async (_, place) => {
  const s = await pickedUp();
  const ref = place(s.checkout);

  expect(verdict(s)).toEqual(lines(s, [{ kind: "ref", ref, sha: sha(s.checkout, ref) }]));
});

it("stash に積んだ作業は、`refs/stash` の ref でなく `stash@{0}` の entry として1度だけ当たる", async () => {
  const s = await pickedUp();
  writeFileSync(join(s.checkout, "stashed.txt"), "stashed\n");
  git(s.checkout, "stash", "push", "--quiet", "--include-untracked");

  expect(verdict(s)).toEqual(lines(s, [{ kind: "stash", entry: 0, sha: sha(s.checkout, "refs/stash") }]));
});

it("作業が `stash@{1}` だけにあれば、その entry が当たる", async () => {
  const s = await pickedUp();
  writeFileSync(join(s.checkout, "stashed.txt"), "stashed\n");
  git(s.checkout, "stash", "push", "--quiet", "--include-untracked");
  const stashed = sha(s.checkout, "refs/stash");
  // 一番上の entry は tip そのもの —— 作業は reflog の2つ目にしか無い
  git(s.checkout, "update-ref", "--create-reflog", "-m", "top", "refs/stash", sha(s.checkout));

  expect(verdict(s)).toEqual(lines(s, [{ kind: "stash", entry: 1, sha: stashed }]));
});

// 拒否文の行は stash の sha を書かないので、判定の答えで見る —— 門の無い解放は、名前の場所のタスクブランチが既に含む entry をこの sha で外す(ADR 0481 決定4)
it("stash の項目は、当たった entry 自身の sha を持つ", () => {
  const [tip, contained, stashed] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
  const origins = { head: { sha: tip }, refs: new Map(), operations: [], stash: [contained, stashed], worktrees: [] };

  expect(beyondBranch(origins, (object) => object !== stashed, { boardRefs: [], headOn: () => true })).toEqual([{ kind: "stash", entry: 1, sha: stashed }]);
});

it("`refs/replace` や grafts で tip から辿れると偽っても、到達は偽装を効かせずに当たる", async () => {
  const s = await pickedUp();
  const tip = sha(s.checkout);
  const aside = detachedCommit(s.checkout);
  git(s.checkout, "update-ref", "refs/heads/aside", aside);
  // tip を「aside の上の commit」に差し替える replace と、tip の親を aside にする grafts
  git(s.checkout, "replace", tip, git(s.checkout, "commit-tree", "-p", aside, "-m", "forged", git(s.checkout, "rev-parse", `${tip}^{tree}`)));
  mkdirSync(join(s.checkout, ".git", "info"), { recursive: true });
  writeFileSync(join(s.checkout, ".git", "info", "grafts"), `${tip} ${aside}\n`);
  const replacement = git(s.checkout, "rev-parse", `refs/replace/${tip}`);

  expect(verdict(s)).toEqual(lines(s, [
    { kind: "ref", ref: "refs/heads/aside", sha: aside },
    { kind: "ref", ref: `refs/replace/${tip}`, sha: replacement },
  ]));
});

/** 失敗(conflict)で止まる git の手 —— 進行中の操作の印を残す。 */
function stopsInConflict(checkout: string, ...args: string[]): void {
  expect(() => git(checkout, ...args)).toThrow();
}

it.each<[string, Operation, (checkout: string, base: string) => void]>([
  ["merge", "merge", (checkout) => stopsInConflict(checkout, "merge", "side")],
  ["cherry-pick", "cherry-pick", (checkout) => stopsInConflict(checkout, "cherry-pick", "side")],
  ["revert", "revert", (checkout, base) => stopsInConflict(checkout, "revert", "--no-edit", base)],
  ["rebase", "rebase", (checkout) => stopsInConflict(checkout, "rebase", "side")],
  [
    "am",
    "am",
    (checkout) => {
      writeFileSync(join(checkout, "..", "side.patch"), git(checkout, "format-patch", "-1", "side", "--stdout"));
      stopsInConflict(checkout, "am", join(checkout, "..", "side.patch"));
    },
  ],
])("%s の途中なら、進行中の操作の項目が当たる", async (_, operation, stop) => {
  const s = await pickedUp();
  commitWork(s.checkout, "f.txt", "base\n");
  const base = sha(s.checkout);
  git(s.checkout, "checkout", "--quiet", "-b", "side");
  commitWork(s.checkout, "f.txt", "side\n");
  git(s.checkout, "checkout", "--quiet", s.branch);
  commitWork(s.checkout, "f.txt", "mine\n");
  stop(s.checkout, base);

  expect(verdict(s).filter((line) => line.includes("is in progress"))).toEqual(lines(s, [{ kind: "operation", operation }]));
});

it.each<[Operation, (checkout: string, mine: string) => void]>([
  ["cherry-pick", (checkout) => stopsInConflict(checkout, "cherry-pick", "side~1", "side")],
  ["revert", (checkout, mine) => stopsInConflict(checkout, "revert", "--no-edit", mine, "HEAD")],
])("複数の commit の %s で、止まった1つを `git commit` で解いた後も(印の file は消え sequencer だけが残る)、進行中の操作の項目が当たる", async (operation, stop) => {
  const s = await pickedUp();
  commitWork(s.checkout, "f.txt", "base\n");
  git(s.checkout, "checkout", "--quiet", "-b", "side");
  commitWork(s.checkout, "f.txt", "side\n");
  commitWork(s.checkout, "g.txt", "side too\n");
  git(s.checkout, "checkout", "--quiet", s.branch);
  commitWork(s.checkout, "f.txt", "mine\n");
  const mine = sha(s.checkout);
  commitWork(s.checkout, "f.txt", "more\n");
  stop(s.checkout, mine);
  writeFileSync(join(s.checkout, "f.txt"), "resolved\n");
  git(s.checkout, "add", "f.txt");
  git(s.checkout, "commit", "--quiet", "--no-edit");
  expect(["CHERRY_PICK_HEAD", "REVERT_HEAD"].filter((mark) => existsSync(join(s.checkout, ".git", mark)))).toEqual([]);
  expect(existsSync(join(s.checkout, ".git", "sequencer"))).toBe(true);

  expect(verdict(s).filter((line) => line.includes("is in progress"))).toEqual(lines(s, [{ kind: "operation", operation }]));
});

it("rebase が止まっていれば、HEAD より先に進行中の操作を名指す —— 最初の直し方は rebase を終えるか止めること", async () => {
  const s = await pickedUp();
  commitWork(s.checkout, "f.txt", "base\n");
  git(s.checkout, "checkout", "--quiet", "-b", "side");
  commitWork(s.checkout, "f.txt", "side\n");
  git(s.checkout, "checkout", "--quiet", s.branch);
  commitWork(s.checkout, "f.txt", "mine\n");
  stopsInConflict(s.checkout, "rebase", "side");

  const [first, second] = verdict(s);
  expect([first]).toEqual(lines(s, [{ kind: "operation", operation: "rebase" }]));
  expect(second).toMatch(/^HEAD is /);
});

it("ref の項目は、書かれた順でなく名前の順に並ぶ", async () => {
  const s = await pickedUp();
  const aside = detachedCommit(s.checkout);
  for (const name of ["zeta", "alpha"]) git(s.checkout, "update-ref", `refs/heads/${name}`, aside);
  git(s.checkout, "pack-refs", "--all");
  git(s.checkout, "update-ref", "refs/heads/beta", aside);

  expect(verdict(s)).toEqual(lines(s, ["alpha", "beta", "zeta"].map((name) => ({ kind: "ref", ref: `refs/heads/${name}`, sha: aside }))));
});

it.each<[string, (checkout: string, branch: string) => void]>([
  ["ASCII でない名前のブランチ", (checkout) => git(checkout, "checkout", "--quiet", "-b", "機能")],
  [
    "pack した後に tip へ動かした ASCII でない名前のブランチ",
    (checkout) => {
      git(checkout, "update-ref", "refs/heads/機能", detachedCommit(checkout));
      git(checkout, "pack-refs", "--all");
      git(checkout, "update-ref", "refs/heads/機能", git(checkout, "rev-parse", "HEAD"));
    },
  ],
  [
    "packed-refs の古い値を覆う同じ名前の loose の symref",
    (checkout, branch) => {
      git(checkout, "update-ref", "refs/heads/alias", detachedCommit(checkout));
      git(checkout, "pack-refs", "--all");
      git(checkout, "symbolic-ref", "refs/heads/alias", `refs/heads/${branch}`);
    },
  ],
  [
    "symref を辿って tip に着く HEAD",
    (checkout, branch) => {
      git(checkout, "symbolic-ref", "refs/heads/alias", `refs/heads/${branch}`);
      git(checkout, "symbolic-ref", "HEAD", "refs/heads/alias");
    },
  ],
  [
    "tip から辿れない ORIG_HEAD と FETCH_HEAD(起点ではない)",
    (checkout) => {
      const aside = detachedCommit(checkout);
      git(checkout, "update-ref", "ORIG_HEAD", aside);
      writeFileSync(join(checkout, ".git", "FETCH_HEAD"), `${aside}\t\tbranch 'side' of elsewhere\n`);
    },
  ],
])("%s は当たらない", async (_, leave) => {
  const s = await pickedUp();
  leave(s.checkout, s.branch);

  expect(verdict(s)).toEqual([]);
});

it("linked worktree があれば、その項目が当たる", async () => {
  const s = await pickedUp();
  git(s.checkout, "worktree", "add", "--quiet", "--detach", "wt");

  expect(verdict(s)).toEqual([describeBeyondBranch({ kind: "linked_worktree", name: "wt" }, s.branch, "wt")]);
});

it("盤面が書いた差分の始点は、tip から辿れなくても書いた値のままなら当たらず、向け直せば当たる(ADR 0481 決定6)", async () => {
  const named = await makeWorkspace("beyond-branch-rewritten");
  commitWork(named.path, "second.txt", "second\n");
  const s = await pickedUp(named);
  const start = sha(s.checkout, TASK_DIFF_START_REF);
  // worker が始点の1つ手前から履歴を積み直し、始点が tip から辿れなくなる
  git(s.checkout, "update-ref", `refs/heads/${s.branch}`, git(s.checkout, "commit-tree", "-p", "HEAD~1", "-m", "rewritten", git(s.checkout, "rev-parse", "HEAD^{tree}")));
  expect(verdict(s)).toEqual([]);

  const repointed = detachedCommit(s.checkout);
  git(s.checkout, "update-ref", TASK_DIFF_START_REF, repointed);
  expect(start).not.toBe(repointed);
  expect(verdict(s)).toEqual(lines(s, [{ kind: "ref", ref: TASK_DIFF_START_REF, sha: repointed }]));
});

it("注釈付き tag を持つ名前の場所から開いた task の checkout は、何もしなければ当たらない(ADR 0481 決定10)", async () => {
  const named = await makeWorkspace("beyond-branch-tagged");
  git(named.path, "tag", "-a", "-m", "release", "v1");

  expect(verdict(await pickedUp(named))).toEqual([]);
});

it("worker が ref を pack しても、packed-refs の ref を loose と同じに読む —— 何もしなければ当たらず、packed-refs にだけある別のブランチは当たる", async () => {
  const s = await pickedUp();
  commitWork(s.checkout, "work.txt", "work\n");
  git(s.checkout, "pack-refs", "--all");
  expect(verdict(s)).toEqual([]);

  const aside = detachedCommit(s.checkout);
  git(s.checkout, "update-ref", "refs/heads/aside", aside);
  git(s.checkout, "pack-refs", "--all");
  expect(verdict(s)).toEqual(lines(s, [{ kind: "ref", ref: "refs/heads/aside", sha: aside }]));
});

it.each<[string, (checkout: string) => void]>([
  [
    "packed-refs の壊れた行",
    (checkout) => {
      git(checkout, "pack-refs", "--all");
      appendFileSync(join(checkout, ".git", "packed-refs"), "garbage\n");
    },
  ],
  ["object の無い ref", (checkout) => writeFileSync(join(checkout, ".git", "refs", "heads", "ghost"), `${"1".repeat(40)}\n`)],
])("%s は、今の読めない checkout と同じに扱う(ADR 0481 決定9 / #3826)", async (_, breakRefs) => {
  const s = await pickedUp();
  breakRefs(s.checkout);

  expect(() => verdict(s)).toThrow(CheckoutUnreadableError);
});

// ADR 0481 決定3: 項目ごとの言い方と直し方 —— 完了の門と作業台の入口が同じ文を出す。linked worktree だけは例外で、
// ここの文は path を渡さない読み手のもの(門は確かめた path を渡して別の文になる)
it.each<[BeyondBranchItem, string]>([
  [
    { kind: "head", sha: "a".repeat(40) },
    `HEAD is detached at ${"a".repeat(40)}, not at the tip of task/t — check out task/t (\`git checkout task/t\`) and bring onto it the commits you need from ${"a".repeat(40)} (\`git merge\` or \`git cherry-pick\`)`,
  ],
  [
    { kind: "head", symref: "refs/heads/foo", sha: "a".repeat(40) },
    `HEAD is on refs/heads/foo at ${"a".repeat(40)}, not at the tip of task/t — check out task/t (\`git checkout task/t\`) and bring onto it the commits you need from ${"a".repeat(40)} (\`git merge\` or \`git cherry-pick\`)`,
  ],
  [{ kind: "head", symref: "refs/heads/fresh" }, "HEAD is on refs/heads/fresh, which has no commit — check out task/t (`git checkout task/t`) and commit your work there"],
  [
    { kind: "ref", ref: "refs/tags/v1", sha: "b".repeat(40) },
    `refs/tags/v1 points at ${"b".repeat(40)}, which task/t does not contain — delete it (\`git update-ref --no-deref -d refs/tags/v1\`), first bringing onto task/t what it holds if it holds commits you need (\`git merge\` or \`git cherry-pick\`)`,
  ],
  [
    { kind: "stash", entry: 1, sha: "c".repeat(40) },
    "stash@{1} holds work that task/t does not have — apply it on task/t and commit (`git stash pop stash@{1}`) or drop it (`git stash drop stash@{1}`)",
  ],
  [{ kind: "operation", operation: "rebase" }, "a `git rebase` is in progress — finish it (`git rebase --continue`) or abort it (`git rebase --abort`)"],
  [{ kind: "linked_worktree", name: "wt" }, "the linked worktree wt is open — bring its commits and uncommitted work onto task/t, then remove it by path (`git worktree remove <path>`; `git worktree list` shows the path)"],
])("項目 %o は直し方とともに名指される", (item, sentence) => {
  expect(describeBeyondBranch(item, "task/t")).toBe(sentence);
});
