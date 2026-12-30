import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../src/db.js";
import { keptWorkRefPrefix } from "../src/events.js";
import { gitWithInput } from "../src/git.js";
import { listKeptWork, readKeptWork } from "../src/kept-work.js";
import { finishTask, getTask, registerTask, type Task } from "../src/tasks.js";
import type { WorkspaceConfig } from "../src/workspace.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, HUMAN_WEBUI, makeWorkspace, prepareAtPickup, seedTaskBranch, WORK_COMPLETION } from "./harness.js";
import { loseTaskBranch } from "./kept-work-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0485 決定3: 取り置きは、盤面が名前の場所で計算した差分として読む —— ここは差分の始点・上限・拒否の規則を読みの module で言う。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-12-28T00:00:00.000Z");
const PICKUP = 7;

/** main に `README.md` を持つ名前の場所と、`task/<id>` を main から切った root の work。`keep` は commit や object を pickup の取り置きの ref に置く。 */
async function keptPlace(name: string) {
  const db = openDb(":memory:");
  onTestFinished(() => void db.close());
  const named = await makeWorkspace(name);
  const task = registerTask(db, { type: "work", title: "keeps", purpose: "why", completion_criteria: "done" }, NOW, ...HUMAN_WEBUI);
  const branch = `task/${task.id}`;
  seedTaskBranch(db, named, task.id, "main");
  const prefix = `${keptWorkRefPrefix(task.id)}${PICKUP}/`;
  const keep = (rev: string, leaf = "1") => {
    git(named.path, "update-ref", prefix + leaf, rev);
    return prefix + leaf;
  };
  const read = (ref: string, { owner = task, place = named }: { owner?: Task; place?: WorkspaceConfig } = {}) => readKeptWork(db, place, owner, PICKUP, ref, () => NOW);
  return { db, named, task, branch, keep, read };
}

/** `from` の上に `file` を足した、どの branch にも無い commit。 */
function commitOff(named: WorkspaceConfig, from: string, file: string, body: string | Buffer): string {
  git(named.path, "switch", "--quiet", "--detach", from);
  commitWork(named.path, file, body);
  const sha = git(named.path, "rev-parse", "HEAD");
  git(named.path, "switch", "--quiet", "main");
  return sha;
}

it("差分はタスクブランチの tip との merge-base から取る —— tip が先へ進んでも、取り置きに無い tip の変更を削除として出さない", async () => {
  const { named, branch, keep, read } = await keptPlace("kept-read-tip");
  const cut = git(named.path, "rev-parse", branch);
  const ref = keep(commitOff(named, cut, "メモ.txt", "kept\n"));
  git(named.path, "update-ref", `refs/heads/${branch}`, commitOff(named, cut, "ahead.txt", "ahead\n"));

  expect(read(ref)).toEqual({
    ref,
    type: "commit",
    base: { from: "task_branch", commit: cut },
    excluded: [],
    truncated: false,
    diff: expect.stringMatching(/^diff --git a\/メモ\.txt b\/メモ\.txt\nnew file mode 100644\n[\s\S]*\n\+kept\n$/),
  });
});

it("タスクブランチが失われていれば fork 元との merge-base から取り、盤面の記録には何も書かない", async () => {
  const { db, named, task, keep, read } = await keptPlace("kept-read-lost");
  const cut = git(named.path, "rev-parse", "main");
  await prepareAtPickup(db, named, task, { now: NOW });
  const ref = keep(commitOff(named, cut, "kept.txt", "kept\n"));
  loseTaskBranch(db, named, task.id, NOW);
  commitWork(named.path, "later.txt", "later\n");
  git(named.path, "update-ref", "refs/remotes/origin/main", "main");
  // 登録と食い違う宣言 —— 盤面の手なら Quarantine を立てる読み(ADR 0378 決定8)
  const drifted = { ...named, repo: "https://github.com/example/other" };
  db.pragma("query_only = ON");

  expect(read(ref, { place: drifted })).toMatchObject({ base: { from: "fork_source", commit: cut }, diff: expect.not.stringContaining("later.txt") });
});

it("完了した task のブランチが失われていれば、fork 元は完了の記録の凍った値で、今の保護ブランチではない(ADR 0479 決定3)", async () => {
  const { db, named, task, keep, read } = await keptPlace("kept-read-frozen");
  const fork = commitOff(named, "main", "parent.txt", "the parent's\n");
  const ref = keep(commitOff(named, fork, "kept.txt", "kept\n"));
  finishTask(db, task, { completion_report: WORK_COMPLETION.completion.conclusion, tree_context: null, fork_source: fork, recorded_tip: fork }, "deckhand", NOW, "worker");
  loseTaskBranch(db, named, task.id, NOW);

  expect(read(ref, { owner: getTask(db, task.id)! })).toMatchObject({ base: { from: "fork_source", commit: fork } });
});

it("帰り先を失ってブランチも無い task の取り置きは、fork 元が無いので空の tree からの差分で読める(#5154)", async () => {
  const { db, named, task: parent } = await keptPlace("kept-read-no-return");
  const child = registerTask(db, { type: "work", title: "child", purpose: "why", completion_criteria: "done", parent_id: parent.id }, NOW, ...HUMAN_WEBUI);
  loseTaskBranch(db, named, parent.id, NOW);
  const ref = `${keptWorkRefPrefix(child.id)}${PICKUP}/1`;
  git(named.path, "update-ref", ref, commitOff(named, "main", "kept.txt", "kept\n"));

  const kept = readKeptWork(db, named, child, PICKUP, ref, () => NOW);

  expect(kept).toMatchObject({ base: { from: "empty_tree" } });
  expect(kept).toMatchObject({ diff: expect.stringMatching(/\+\+\+ b\/README\.md\n[\s\S]*\+\+\+ b\/kept\.txt\n/) });
});

it("履歴を共有しない取り置きは空の tree からの差分で、名前の場所に object を書かない", async () => {
  const { named, keep, read } = await keptPlace("kept-read-orphan");
  const ref = keep(git(named.path, "commit-tree", "main^{tree}", "-m", "orphan"));
  const loose = () => git(named.path, "count-objects");
  const before = loose();

  expect(read(ref)).toMatchObject({ base: { from: "empty_tree" }, diff: expect.stringContaining("+++ b/README.md") });
  expect(loose()).toBe(before);
});

it("commit でない object を指す ref は、種類と大きさだけを返す —— tag は指す commit まで剥かない", async () => {
  const { named, keep, read } = await keptPlace("kept-read-objects");
  writeFileSync(join(named.path, "blob"), "12345");
  const blob = keep(git(named.path, "hash-object", "-w", "blob"), "1");
  git(named.path, "tag", "-a", "v1", "-m", "tagged", "main");
  const tag = keep(git(named.path, "rev-parse", "refs/tags/v1"), "2");

  expect(read(blob)).toEqual({ ref: blob, type: "blob", size: 5 });
  expect(read(tag)).toEqual({ ref: tag, type: "tag", size: Number(git(named.path, "cat-file", "-s", "v1")) });
});

it("差分は 1 MiB で切って先頭だけを返し、切れ目の文字と UTF-8 でない byte は置き換え文字にする", async () => {
  const { named, keep, read } = await keptPlace("kept-read-limit");
  const line = `${"あ".repeat(99)}\n`;
  const latin = commitOff(named, "main", "a.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  const small = keep(latin, "1");
  // 1 MiB を超える差分と、git runner の 64 MiB の上限も超える差分(8 MiB 未満の file を並べる)
  const many = gitWithInput(line.repeat(24_000), named.path, "hash-object", "-w", "--stdin");
  const tree = gitWithInput(Array.from({ length: 10 }, (_, n) => `100644 blob ${many}\tbig-${n}.txt\n`).join(""), named.path, "mktree");
  const over = [commitOff(named, "main", "big-0.txt", line.repeat(7_000)), git(named.path, "commit-tree", tree, "-m", "many")].map((sha, n) => keep(sha, `over-${n}`));

  expect(read(small)).toMatchObject({ truncated: false, diff: expect.stringContaining("+caf\uFFFD\n") });
  for (const ref of over) {
    const { diff, truncated } = read(ref) as { diff: string; truncated: boolean };
    expect(truncated).toBe(true);
    expect(diff.startsWith("diff --git a/big-0.txt b/big-0.txt\n")).toBe(true);
    const whole = diff.replace(/\uFFFD+$/, "");
    expect(Buffer.byteLength(whole)).toBeLessThanOrEqual(1024 * 1024);
    expect(Buffer.byteLength(whole)).toBeGreaterThan(1024 * 1024 - 3);
  }
});

it("8 MiB を超える file は中身を読まずに binary と出す —— 1つの file で盤面の memory を食わせない", async () => {
  const { named, keep, read } = await keptPlace("kept-read-big-file");
  const ref = keep(commitOff(named, "main", "big.txt", "1234567\n".repeat(1024 * 1024 + 1)));

  expect(read(ref)).toMatchObject({ truncated: false, diff: expect.stringContaining("Binary files /dev/null and b/big.txt differ\n") });
});

/** 同じ subtree を 10 個ずつ指す tree を `depth` 段重ねた commit —— object は `depth` 個で、file は 10 の `depth` 乗。`leaf` は一番下の tree の中身。 */
function fanOut(named: WorkspaceConfig, depth: number, leaf: string): string {
  let tree = gitWithInput(leaf, named.path, "mktree");
  for (let level = 0; level < depth; level++) tree = gitWithInput(Array.from({ length: 10 }, (_, n) => `040000 tree ${tree}\td${n}\n`).join(""), named.path, "mktree");
  return git(named.path, "commit-tree", tree, "-p", "main", "-m", "fan out");
}

it("少ない object で膨大な数の path を作る tree は、どちらの側にあっても file が多すぎると断る", async () => {
  const { named, branch, keep, read } = await keptPlace("kept-read-fan-out");
  const blob = gitWithInput("x\n", named.path, "hash-object", "-w", "--stdin");
  const files = fanOut(named, 10, `100644 blob ${blob}\tf\n`);
  // file を1つも持たない dir だけの tree も、歩けば同じだけ掛かる
  const directories = fanOut(named, 10, "");
  for (const [n, sha] of [files, directories].entries()) expect(() => read(keep(sha, `fan-${n}`))).toThrow("too many files to show");

  git(named.path, "update-ref", `refs/heads/${branch}`, files);
  expect(() => read(keep(git(named.path, "commit-tree", "main^{tree}", "-p", files, "-m", "removes them all")))).toThrow("too many files to show");
});

it("`git stash -u` の stash は、stash の3つ目の親だけが持つ untracked な file も差分に出す", async () => {
  const { named, keep, read } = await keptPlace("kept-read-stash");
  const stash = (leaf: string) => {
    git(named.path, "stash", "push", "--quiet", "--include-untracked");
    return keep(git(named.path, "rev-parse", "stash@{0}"), leaf);
  };
  writeFileSync(join(named.path, "untracked.txt"), "only in the stash\n");
  const untracked = stash("1");
  writeFileSync(join(named.path, "untracked.txt"), "beside an edit\n");
  writeFileSync(join(named.path, "README.md"), "edited\n");
  const mixed = stash("2");

  expect(read(untracked)).toMatchObject({ truncated: false, diff: expect.stringMatching(/^diff --git a\/untracked\.txt [\s\S]*\n\+only in the stash\n$/) });
  expect(read(mixed)).toMatchObject({ truncated: false, diff: expect.stringMatching(/^diff --git a\/README\.md [\s\S]*\n\+edited\ndiff --git a\/untracked\.txt [\s\S]*\n\+beside an edit\n$/) });
});

it("object の読みは全部で1つの時間の上限を分け合い、超えれば取り置きの読みの失敗として断る", async () => {
  const { named, keep, read } = await keptPlace("kept-read-deadline");
  const ref = keep(commitOff(named, "main", "kept.txt", "kept\n"));
  // 時計を読むたびに 8 秒進む —— どの手も1つなら 30 秒に収まる
  let at = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => (at += 8_000));
  onTestFinished(() => clock.mockRestore());

  expect(() => read(ref)).toThrow(/^`git [a-z-]+` on the kept work did not finish within 30 s$/);
});

it("差分の上限は stash の2つの差分で分け合う", async () => {
  const { named, keep, read } = await keptPlace("kept-read-stash-limit");
  writeFileSync(join(named.path, "README.md"), "a".repeat(700 * 1024));
  writeFileSync(join(named.path, "untracked.txt"), "b".repeat(700 * 1024));
  git(named.path, "stash", "push", "--quiet", "--include-untracked");

  const { diff, truncated } = read(keep(git(named.path, "rev-parse", "stash@{0}"))) as { diff: string; truncated: boolean };

  expect(truncated).toBe(true);
  expect(diff).toContain("+++ b/untracked.txt");
  expect(Buffer.byteLength(diff)).toBe(1024 * 1024);
});

it("一覧はその pickup の取り置きの ref だけを出し、一覧に無い ref は読ませない", async () => {
  const { named, task, keep, read } = await keptPlace("kept-read-refused");
  const ref = keep(commitOff(named, "main", "kept.txt", "kept\n"));
  const otherPickup = `${keptWorkRefPrefix(task.id)}${PICKUP}0/1`;
  const otherTask = `${keptWorkRefPrefix("other")}${PICKUP}/1`;
  for (const other of [otherPickup, otherTask]) git(named.path, "update-ref", other, ref);

  expect(listKeptWork(named, task.id, PICKUP)).toEqual([ref]);
  for (const other of [otherPickup, otherTask, "refs/heads/main", git(named.path, "rev-parse", ref), `${ref}^{commit}`, "--output=/dev/null", ""]) {
    expect(() => read(other)).toThrow("is not a ref of this kept work");
  }
});

it("差分は名前の場所の設定に依らない —— ext-diff も textconv も走らず、色も attributes も replace ref も graft も効かない", async () => {
  const { named, branch, keep, read } = await keptPlace("kept-read-config");
  const marks = await tempDir("tidepool-kept-read-marks-");
  const cut = git(named.path, "rev-parse", branch);
  const ref = keep(commitOff(named, cut, "kept.txt", "kept\n"));
  const plain = read(ref);
  const commit = git(named.path, "rev-parse", ref);
  /** 走れば `name` の印を置く driver。 */
  const driver = (name: string) => {
    const script = join(marks, `${name}.sh`);
    writeFileSync(script, `#!/bin/sh\ntouch '${join(marks, name)}'\n`, { mode: 0o755 });
    return script;
  };
  const ran = () => ["command", "textconv"].filter((name) => existsSync(join(marks, name)));
  for (const [key, value] of [
    ["diff.kept.command", driver("command")],
    ["diff.kept.textconv", driver("textconv")],
    ["color.ui", "always"],
    ["diff.noprefix", "true"],
    ["core.quotePath", "true"],
  ] as const) git(named.path, "config", key, value);
  writeFileSync(join(named.path, ".gitattributes"), "* diff=kept\n");
  // 対照: 同じ設定は、名前の場所で撃つ素の `git diff` では走る
  git(named.path, "diff", cut, commit);
  git(named.path, "diff", "--no-ext-diff", cut, commit);
  expect(ran()).toEqual(["command", "textconv"]);
  for (const name of ran()) rmSync(join(marks, name));
  git(named.path, "replace", commit, git(named.path, "commit-tree", `${cut}^{tree}`, "-m", "replaced"));
  writeFileSync(join(named.path, ".git", "info", "grafts"), `${commit}\n`);

  expect(read(ref)).toEqual(plain);
  expect(ran()).toEqual([]);
  writeFileSync(join(named.path, ".gitattributes"), "* -diff\n");
  expect(read(ref)).toEqual(plain);
  // 盤面の HOME の attributes も
  const home = await tempDir("tidepool-kept-read-home-");
  mkdirSync(join(home, ".config", "git"), { recursive: true });
  writeFileSync(join(home, ".config", "git", "attributes"), "* -diff\n");
  vi.stubEnv("HOME", home);
  onTestFinished(() => void vi.unstubAllEnvs());
  expect(read(ref)).toEqual(plain);
});
