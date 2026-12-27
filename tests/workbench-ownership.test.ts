import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { humanWorkLeft, type WorkbenchCarried, WorkbenchGitError, type WorkbenchOwner, workbenchOwner } from "../src/workbench.js";
import { commitWork, GIT_FIXTURE_TEST_TIMEOUT, git, makeWorkspace } from "./harness.js";
import { tempDir } from "./temp-dir.js";

// 作業台の持ち主の判定と「人間の作業が残っていない」の述語(ADR 0382 決定2・3・5、#3352 の追記 1・2)を表で固定する。入口ごとの
// テストは、入口がこの判定を呼ぶことと入口に固有の挙動だけを見る。

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const TARGET = "task/parent";
const CARRIED = "task/child";

/** 名前の場所(書く先 `task/parent` と運ばれる側 `task/child` が別のファイルを持つ)と、書く先を checkout した作業台。作業台の
 *  `board/*` は名前の場所の branch の引き直し —— 運ばれる側の `board/task/child` は書く先に無い commit を持つ。 */
async function board() {
  const named = await makeWorkspace("ownership");
  git(named.path, "branch", TARGET);
  git(named.path, "checkout", "--quiet", "-b", CARRIED);
  commitWork(named.path, "child.txt", "from the child\n");
  git(named.path, "checkout", "--quiet", TARGET);
  commitWork(named.path, "parent.txt", "from the parent\n");
  const at = join(await tempDir("tidepool-workbench-"), "workbench");
  git(named.path, "clone", "--quiet", "--branch", TARGET, named.path, at);
  git(at, "fetch", "--quiet", named.path, "+refs/heads/*:refs/heads/board/*");
  return { named: named.path, at };
}

type Board = Awaited<ReturnType<typeof board>>;

/** 作業台で書く先へ運ばれる側を merge して commit する(人間の手)。 */
const mergeCarried = ({ at }: Board) => git(at, "merge", "--quiet", "--no-edit", `board/${CARRIED}`);

/** HEAD を動かさずに、書く先に無い commit を1つ作る。 */
const aside = (at: string) => git(at, "commit-tree", "-p", "HEAD", "-m", "aside", git(at, "rev-parse", "HEAD^{tree}"));

/** 作業台の外に置く linked worktree の在り処。 */
const linkedAt = (at: string) => join(at, "..", "linked");

/** 書く先と名前の場所の `side` が `parent.txt` を違う中身に書き換え、作業台が書く先に追いついた後、`args` の git を conflict で止める。 */
function stopsInConflict({ named, at }: Board, ...args: string[]) {
  git(named, "checkout", "--quiet", "-b", "side");
  commitWork(named, "parent.txt", "from the side\n");
  git(named, "checkout", "--quiet", TARGET);
  commitWork(named, "parent.txt", "from the parent again\n");
  git(at, "pull", "--quiet", "--ff-only");
  git(at, "fetch", "--quiet", named, "+refs/heads/*:refs/heads/board/*");
  expect(() => git(at, ...args)).toThrow();
}

const keyed = { inKey: true } as const;
const keyless = { inKey: false } as const;

/** 判定の種類。この入口のもので tip が入口の運ばれる側を欠けば、そう言う。 */
const outcome = (owner: WorkbenchOwner) => (owner.kind === "mine" && owner.lacksCarried ? "mine, lacking carried" : owner.kind);

it.each<[string, (b: Board) => void, "keyed" | "keyless" | "none", ReturnType<typeof outcome>, string[]]>([
  ["tip が書く先の今の値で何も残っていない", () => {}, "keyed", "nothing", []],
  ["tip が書く先の祖先(古い値)", ({ at }) => git(at, "reset", "--quiet", "--hard", "HEAD~1"), "keyed", "nothing", []],
  ["書く先に含まれる commit を指す人間の branch は数えない", ({ at }) => git(at, "branch", "kept", "HEAD~1"), "keyed", "nothing", []],
  ["鍵に運ばれる側があり、tip が書く先に含まれない", mergeCarried, "keyed", "mine", []],
  ["鍵に運ばれる側があり、tip が運ばれる側を含まなくてもその入口のもの", ({ at }) => commitWork(at, "notes.txt", "mine\n"), "keyed", "mine, lacking carried", []],
  ["鍵に運ばれる側が無く、tip が入口の運ばれる側を含む", mergeCarried, "keyless", "mine", []],
  ["鍵に運ばれる側が無く、tip が入口の運ばれる側を含まない", ({ at }) => commitWork(at, "notes.txt", "the human's own\n"), "keyless", "board", []],
  ["運ばれる側の無い入口はいつも自分のもの", ({ at }) => commitWork(at, "notes.txt", "the human's own\n"), "none", "mine", []],
  ["鍵に運ばれる側が無くても、tip が書く先に含まれれば取り込むものは無い", () => {}, "keyless", "nothing", []],
  [
    "作業ツリーが tip と違う(commit を忘れた)",
    ({ at }) => writeFileSync(join(at, "parent.txt"), "not committed\n"),
    "keyed",
    "refuse",
    ["it has uncommitted changes — commit them on task/parent or discard them"],
  ],
  ["untracked のファイルがある", ({ at }) => writeFileSync(join(at, "draft.txt"), "half done\n"), "keyed", "refuse", ["it has uncommitted changes"]],
  [
    "HEAD が書く先の branch に居ない",
    ({ at }) => git(at, "checkout", "--quiet", "--detach"),
    "keyed",
    "refuse",
    ["its HEAD is not on task/parent — check out task/parent there"],
  ],
  [
    "`board/*` 以外の branch に書く先に無い commit がある",
    ({ at }) => {
      git(at, "checkout", "--quiet", "-b", "fix");
      commitWork(at, "fix.txt", "on a side branch\n");
      git(at, "checkout", "--quiet", TARGET);
    },
    "keyed",
    "refuse",
    ["fix holds commits that task/parent does not have — merge them into task/parent, or delete them"],
  ],
  [
    "stash に書く先に無い commit がある",
    ({ at }) => {
      writeFileSync(join(at, "parent.txt"), "stashed\n");
      git(at, "stash", "--quiet");
    },
    "keyless",
    "refuse",
    ["the stash holds commits that task/parent does not have"],
  ],
  [
    "書く先の branch の無い作りかけ(init の直後で HEAD は `main`)",
    ({ at }) => {
      rmSync(at, { recursive: true, force: true });
      git(".", "init", "--quiet", "--initial-branch=main", at);
    },
    "keyed",
    "nothing",
    [],
  ],
  [
    "merge の途中で作業ツリーは tip と同じ(`-s ours --no-commit`)",
    ({ at }) => git(at, "merge", "--quiet", "-s", "ours", "--no-commit", `board/${CARRIED}`),
    "keyed",
    "refuse",
    ["a merge is in progress — commit it on task/parent or run `git merge --abort`"],
  ],
  [
    "stash の一番上が書く先に入っていても、下の段に書く先に無い commit がある",
    ({ at }) => {
      writeFileSync(join(at, "parent.txt"), "stashed\n");
      git(at, "stash", "--quiet");
      git(at, "update-ref", "--create-reflog", "-m", "on top", "refs/stash", TARGET);
    },
    "keyed",
    "refuse",
    ["the stash holds commits that task/parent does not have"],
  ],
  [
    // #3752: `reflog show` は開けない段を exit 0 のまま落とし、残る段がどれも書く先に入っていれば `nothing` と判定していた
    "stash の途中の段の object が作業台に無くても、その段を残っている作業に数える",
    ({ at }) => {
      git(at, "update-ref", "--create-reflog", "-m", "at the bottom", "refs/stash", TARGET);
      writeFileSync(join(at, "parent.txt"), "stashed\n");
      git(at, "stash", "--quiet");
      const middle = git(at, "rev-parse", "refs/stash");
      git(at, "update-ref", "-m", "on top", "refs/stash", TARGET);
      rmSync(join(at, ".git", "objects", middle.slice(0, 2), middle.slice(2)));
    },
    "keyed",
    "refuse",
    ["the stash holds commits that task/parent does not have"],
  ],
  [
    "stash のどの段も書く先に入っていれば数えない",
    ({ at }) => {
      git(at, "update-ref", "--create-reflog", "-m", "at the bottom", "refs/stash", `${TARGET}~1`);
      git(at, "update-ref", "-m", "on top", "refs/stash", TARGET);
    },
    "keyed",
    "nothing",
    [],
  ],
  [
    "reflog の無い refs/stash(update-ref で作った)はその値を判定する",
    ({ at }) => git(at, "update-ref", "refs/stash", `board/${CARRIED}`),
    "keyed",
    "refuse",
    ["the stash holds commits that task/parent does not have"],
  ],
  [
    "書く先の branch が無く、別の名前の branch に人間の commit がある",
    ({ at }) => {
      commitWork(at, "notes.txt", "renamed away\n");
      git(at, "branch", "--quiet", "-m", TARGET, "renamed");
    },
    "keyed",
    "refuse",
    ["renamed holds commits that task/parent does not have"],
  ],
  // ADR 0481 決定1〜3: branch と stash と merge のほかの起点も数え、完了の門と同じ言い方で名指す
  [
    "tag が書く先に無い commit を持つ",
    ({ at }) => git(at, "tag", "v1", aside(at)),
    "keyed",
    "refuse",
    ["refs/tags/v1 points at ", ", which task/parent does not contain — delete it (`git update-ref --no-deref -d refs/tags/v1`), first bringing onto task/parent what it holds"],
  ],
  ["注釈付き tag(書く先の commit を指しても tag の object は書く先から辿れない)がある", ({ at }) => git(at, "tag", "-a", "-m", "annotated", "v1"), "keyed", "refuse", ["refs/tags/v1 points at "]],
  ["書く先に含まれる commit を指す tag は数えない", ({ at }) => git(at, "tag", "v1", "HEAD~1"), "keyed", "nothing", []],
  ["書く先の tree にある blob を指す ref は数えない", ({ at }) => git(at, "update-ref", "refs/blobs/x", "HEAD:parent.txt"), "keyed", "nothing", []],
  ["書く先に無い blob を指す ref がある", ({ at }) => git(at, "update-ref", "refs/blobs/x", git(at, "hash-object", "-w", ".git/config")), "keyed", "refuse", ["refs/blobs/x points at "]],
  ["notes がある", ({ at }) => git(at, "notes", "add", "-m", "a note"), "keyed", "refuse", ["refs/notes/commits points at "]],
  ["盤面が書かない `refs/board/*` の ref が書く先に無い commit を持つ", ({ at }) => git(at, "update-ref", "refs/board/mine", aside(at)), "keyed", "refuse", ["refs/board/mine points at "]],
  [
    "cherry-pick の途中",
    (b) => stopsInConflict(b, "cherry-pick", "board/side"),
    "keyed",
    "refuse",
    ["a `git cherry-pick` is in progress — finish it (`git cherry-pick --continue`) or abort it (`git cherry-pick --abort`)"],
  ],
  ["revert の途中", (b) => stopsInConflict(b, "revert", "--no-edit", "HEAD~1"), "keyed", "refuse", ["a `git revert` is in progress"]],
  ["rebase の途中", (b) => stopsInConflict(b, "rebase", "board/side"), "keyed", "refuse", ["a `git rebase` is in progress"]],
  [
    "linked worktree の切り離した HEAD だけが書く先に無い commit を持つ",
    ({ at }) => {
      git(at, "worktree", "add", "--quiet", "--detach", linkedAt(at));
      commitWork(linkedAt(at), "aside.txt", "only in the linked worktree\n");
    },
    "keyed",
    "refuse",
    ["the linked worktree linked is open — bring its commits and uncommitted work onto task/parent, then remove it by path (`git worktree remove <path>`; `git worktree list` shows the path)"],
  ],
  [
    "linked worktree に未 commit の変更がある",
    ({ at }) => {
      git(at, "worktree", "add", "--quiet", "--detach", linkedAt(at));
      writeFileSync(join(linkedAt(at), "draft.txt"), "half done\n");
    },
    "keyed",
    "refuse",
    ["the linked worktree linked is open"],
  ],
  ["作業台の中に linked worktree がある", ({ at }) => git(at, "worktree", "add", "--quiet", "--detach", join(at, "inside")), "keyed", "refuse", ["the linked worktree inside is open"]],
  [
    "実体の無い linked worktree の登録だけがある",
    ({ at }) => {
      git(at, "worktree", "add", "--quiet", "--detach", linkedAt(at));
      rmSync(linkedAt(at), { recursive: true });
    },
    "keyed",
    "refuse",
    ["the linked worktree linked is open"],
  ],
  // #4496 の実測: worker の harness は空の `.git/worktrees/` を作る
  ["空の `.git/worktrees/` は数えない", ({ at }) => mkdirSync(join(at, ".git", "worktrees")), "keyed", "nothing", []],
])("%s", async (_case, write, key, kind, says) => {
  const b = await board();
  write(b);
  const carried: WorkbenchCarried | undefined =
    key === "none" ? undefined : { ...(key === "keyed" ? keyed : keyless), sha: git(b.named, "rev-parse", CARRIED) };
  let tip: string | undefined;
  try {
    tip = git(b.at, "rev-parse", "--verify", "--quiet", `refs/heads/${TARGET}`);
  } catch {
    tip = undefined;
  }

  const owner = workbenchOwner({ at: b.at, target: TARGET, targetSha: git(b.named, "rev-parse", TARGET), tip, verified: b.at }, carried, { boardMove: true });

  expect(outcome(owner)).toBe(kind);
  for (const element of says) expect(owner.kind === "refuse" && owner.reason).toContain(element);
  if (owner.kind === "refuse") expect(owner.reason).toMatch(new RegExp(`^the workbench at ${b.at} has nothing new on task/parent, but .*\\. Then answer again\\.$`));
});

// ADR 0382 決定6: 書く先の branch の無い作りかけは、盤面の手の無い入口(`take in` など)では「無い」にせず拒む —— 開き直して答え直す
it("書く先の branch の無い作りかけは、盤面の手の無い入口では拒む", async () => {
  const b = await board();
  rmSync(b.at, { recursive: true, force: true });
  git(".", "init", "--quiet", "--initial-branch=main", b.at);

  const owner = workbenchOwner({ at: b.at, target: TARGET, targetSha: git(b.named, "rev-parse", TARGET), tip: undefined, verified: b.named }, undefined, { boardMove: false });

  expect(owner).toEqual({
    kind: "refuse",
    reason: `the workbench at ${b.at} has no task/parent branch, so the board cannot tell what to take in. Open it again, then answer again.`,
  });
});

/** 作業台に書く先に無い commit を持つ branch `aside` を作る(書く先を checkout したまま)。名前は `refs/heads` の先頭に並ぶ ——
 *  2.47.0 では、packed-refs の壊れた行を for-each-ref が黙って飛ばしたのは、それが探す範囲の頭にあるときだった。 */
function strayAside(at: string) {
  git(at, "checkout", "--quiet", "-b", "aside");
  commitWork(at, "fix.txt", "on a side branch\n");
  git(at, "checkout", "--quiet", TARGET);
}

/** 作業台に stash を1段積む。 */
function stashOne(at: string) {
  writeFileSync(join(at, "parent.txt"), "stashed\n");
  git(at, "stash", "--quiet");
}

// git は壊れた ref を並べずに(packed-refs の行なら何も言わずに)飛ばす —— 人間の commit が残っていても「残っていない」と答えない(#3826)
it.each<[string, (at: string) => void]>([
  [
    "loose の branch の ref file が壊れた",
    (at) => {
      strayAside(at);
      writeFileSync(join(at, ".git", "refs", "heads", "aside"), "garbage\n");
    },
  ],
  [
    "packed-refs の branch の行が壊れた",
    (at) => {
      strayAside(at);
      git(at, "pack-refs", "--all");
      const packed = join(at, ".git", "packed-refs");
      writeFileSync(packed, readFileSync(packed, "utf8").replace(/^.* refs\/heads\/aside$/m, "garbage"));
    },
  ],
  [
    "refs/stash の ref file が壊れた",
    (at) => {
      stashOne(at);
      writeFileSync(join(at, ".git", "refs", "stash"), "garbage\n");
    },
  ],
  [
    "refs/stash の ref が無く reflog だけ残る",
    (at) => {
      stashOne(at);
      rmSync(join(at, ".git", "refs", "stash"));
    },
  ],
  ["object の無い tag がある", (at) => writeFileSync(join(at, ".git", "refs", "tags", "ghost"), `${"1".repeat(40)}\n`)],
])("`humanWorkLeft` は%s作業台を、作業台の読みの失敗として拒む", async (_case, breakRefs) => {
  const b = await board();
  breakRefs(b.at);
  const targetSha = git(b.named, "rev-parse", TARGET);

  expect(() => humanWorkLeft({ at: b.at, target: TARGET, targetSha, tip: targetSha, verified: b.at })).toThrow(WorkbenchGitError);
});

const left = ({ at, named }: Board, copies: { verified: string; own?: string } = { verified: at }) => {
  const targetSha = git(named, "rev-parse", TARGET);
  return humanWorkLeft({ at, target: TARGET, targetSha, tip: targetSha, ...copies });
};

// ADR 0481 決定3: ブランチ外の作業は未 commit より先に判じ、未 commit と呼ばない。直し方は、HEAD だけが持つ commit を reflog に置き去りにさせない
it("切り離した HEAD に書く先に無い commit があれば、その sha と運び方だけを言い、未 commit とは言わない", async () => {
  const b = await board();
  git(b.at, "checkout", "--quiet", "--detach");
  commitWork(b.at, "detached.txt", "on a detached HEAD\n");

  expect(left(b)).toEqual([
    `its HEAD is not on ${TARGET} — check out ${TARGET} there and bring onto it the commits you need from ${git(b.at, "rev-parse", "HEAD")} (\`git merge\` or \`git cherry-pick\`)`,
  ]);
});

it("切り離した HEAD の commit が書く先に含まれれば、tree が tip と違っても、書く先を checkout せよとだけ言う", async () => {
  const b = await board();
  git(b.at, "checkout", "--quiet", "--detach", "HEAD~1");

  expect(left(b)).toEqual([`its HEAD is not on ${TARGET} — check out ${TARGET} there`]);
});

it("ブランチ外の作業と未 commit の変更が両方あれば、ブランチ外の作業だけを言う", async () => {
  const b = await board();
  git(b.at, "tag", "v1", aside(b.at));
  writeFileSync(join(b.at, "draft.txt"), "half done\n");

  expect(left(b)).toEqual([expect.stringMatching(/^refs\/tags\/v1 points at /)]);
});

// #3826: 在るかは名前の場所の objects を借りない写し(`own`)で確かめる —— 借りた写し(`verified`)は、作業台に無い object も在ると答える
it("作業台の ref が名前の場所だけにある object を指せば、作業台の読みの失敗として拒む", async () => {
  const b = await board();
  const onlyNamed = aside(b.named);
  writeFileSync(join(b.at, ".git", "refs", "heads", "board", "elsewhere"), `${onlyNamed}\n`);

  expect(() => left(b, { verified: b.named, own: b.at })).toThrow(`refs/heads/board/elsewhere points at ${onlyNamed}, which its object store does not have`);
});
