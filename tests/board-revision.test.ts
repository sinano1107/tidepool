import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { captureBoardRevision } from "../src/board-revision.js";
import { git } from "../src/git.js";
import { GIT_FIXTURE_TEST_TIMEOUT } from "./harness.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** 盤面の実行 checkout(origin の main の上の commit 1つ)と、board home の中の保管用 repo のパス(まだ無い)。 */
async function boardCheckout(): Promise<{ checkout: string; keep: string }> {
  const dir = await tempDir("tidepool-board-revision-");
  const checkout = join(dir, "checkout");
  mkdirSync(checkout);
  mkdirSync(join(dir, "home"));
  git(checkout, "init", "--quiet", "-b", "main");
  writeFileSync(join(checkout, "tracked.txt"), "one\n");
  writeFileSync(join(checkout, ".gitignore"), "ignored/\n");
  git(checkout, "add", ".");
  git(checkout, "commit", "--quiet", "-m", "first");
  git(checkout, "update-ref", "refs/remotes/origin/main", "HEAD");
  return { checkout, keep: join(dir, "home", "board-revisions.git") };
}

const head = (checkout: string) => git(checkout, "rev-parse", "HEAD");

it("clean で origin の main の上の HEAD なら、盤面の版は HEAD の commit だけで、保管用 repo に何も留めない", async () => {
  const { checkout, keep } = await boardCheckout();
  expect(captureBoardRevision(checkout, keep)).toEqual({ commit: head(checkout), snapshot: null, untracked: [] });
  expect(existsSync(keep)).toBe(false);
});

/** 版を checkout 無しで保管用 repo から取り出す —— checkout を消してから読む(checkout の object を借りて通らないように)。 */
function readKeptWithoutCheckout(checkout: string, keep: string, sha: string, path: string): string {
  rmSync(checkout, { recursive: true, force: true });
  expect(git(keep, "rev-parse", `refs/keep-around/${sha}`)).toBe(sha);
  return git(keep, "show", `${sha}:${path}`);
}

it("origin の main に無い commit で起動すると、その commit を保管用 repo の keep-around から checkout 無しで取り出せる", async () => {
  const { checkout, keep } = await boardCheckout();
  writeFileSync(join(checkout, "tracked.txt"), "unpushed\n");
  git(checkout, "commit", "--quiet", "-am", "unpushed");
  const revision = captureBoardRevision(checkout, keep);
  expect(revision).toEqual({ commit: head(checkout), snapshot: null, untracked: [] });
  expect(readKeptWithoutCheckout(checkout, keep, revision.commit, "tracked.txt")).toBe("unpushed");
});

it("origin の main の ref が無い clone では、辿れる分が無いとして HEAD の commit を留める", async () => {
  const { checkout, keep } = await boardCheckout();
  git(checkout, "update-ref", "-d", "refs/remotes/origin/main");
  const revision = captureBoardRevision(checkout, keep);
  expect(readKeptWithoutCheckout(checkout, keep, revision.commit, "tracked.txt")).toBe("one");
});

it("追跡済みファイルを変えて起動すると snapshot が留まり、その tree に変更がある。未追跡はパスだけで、中身は保管用 repo に入らない", async () => {
  const { checkout, keep } = await boardCheckout();
  writeFileSync(join(checkout, "tracked.txt"), "edited\n");
  writeFileSync(join(checkout, "secret.txt"), "untracked secret\n");
  mkdirSync(join(checkout, "ignored"));
  writeFileSync(join(checkout, "ignored", "big.bin"), "ignored\n");
  const secretBlob = git(checkout, "hash-object", "secret.txt");
  const revision = captureBoardRevision(checkout, keep);
  expect(revision).toEqual({ commit: head(checkout), snapshot: expect.stringMatching(/^[0-9a-f]{40}$/), untracked: ["secret.txt"] });
  expect(git(keep, "rev-parse", `${revision.snapshot}^`)).toBe(revision.commit);
  expect(() => git(keep, "cat-file", "-e", secretBlob)).toThrow();
  expect(readKeptWithoutCheckout(checkout, keep, revision.snapshot!, "tracked.txt")).toBe("edited");
});

it("index にだけある新規ファイルは、追跡済み(HEAD の tree)でないのでパスだけを載せる", async () => {
  const { checkout, keep } = await boardCheckout();
  writeFileSync(join(checkout, "staged.txt"), "staged\n");
  git(checkout, "add", "staged.txt");
  expect(captureBoardRevision(checkout, keep)).toEqual({ commit: head(checkout), snapshot: null, untracked: ["staged.txt"] });
});

it("同じ状態で2回起動しても keep-around の ref は増えない —— snapshot の commit は日時と名義が固定", async () => {
  const { checkout, keep } = await boardCheckout();
  writeFileSync(join(checkout, "tracked.txt"), "edited\n");
  git(checkout, "commit", "--quiet", "-am", "unpushed");
  writeFileSync(join(checkout, "tracked.txt"), "edited again\n");
  const first = captureBoardRevision(checkout, keep);
  const refs = git(keep, "for-each-ref", "refs/keep-around/");
  expect(refs.split("\n")).toHaveLength(2);
  expect(captureBoardRevision(checkout, keep)).toEqual(first);
  expect(git(keep, "for-each-ref", "refs/keep-around/")).toBe(refs);
  expect(git(keep, "log", "-1", "--format=%an %ad %cn %cd", "--date=unix", first.snapshot!)).toBe("tidepool 0 tidepool 0");
});

/** checkout の `.git` の中身の全部(refs・index・object を含む)—— 盤面がどれかを書けば変わる。 */
function gitDirContents(checkout: string): Map<string, string> {
  const gitDir = join(checkout, ".git");
  const files = readdirSync(gitDir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return new Map(files.map((entry) => [join(entry.parentPath, entry.name), readFileSync(join(entry.parentPath, entry.name)).toString("base64")]));
}

it("起動の前後で盤面の checkout の refs・index・object は変わらない —— index の stat が古くても", async () => {
  const { checkout, keep } = await boardCheckout();
  writeFileSync(join(checkout, "other.txt"), "other\n");
  git(checkout, "add", "other.txt");
  git(checkout, "commit", "--quiet", "-m", "unpushed");
  writeFileSync(join(checkout, "tracked.txt"), "edited\n");
  writeFileSync(join(checkout, "secret.txt"), "untracked\n");
  // 中身を変えずに mtime だけ進める —— 本物の index を refresh する読みなら index が書き換わる
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(checkout, "other.txt"), later, later);
  const before = gitDirContents(checkout);
  expect(captureBoardRevision(checkout, keep).snapshot).not.toBeNull();
  expect(gitDirContents(checkout)).toEqual(before);
});

it("commit が読めない checkout では、理由を名指して投げる", async () => {
  const { keep } = await boardCheckout();
  const unborn = await tempDir("tidepool-board-revision-unborn-");
  git(unborn, "init", "--quiet");
  expect(() => captureBoardRevision(unborn, keep)).toThrow(/cannot read the commit of its checkout/);
});

it("保管用 repo に書けないときは、理由を名指して投げる", async () => {
  const { checkout, keep } = await boardCheckout();
  writeFileSync(join(checkout, "tracked.txt"), "edited\n");
  // 保管用 repo の親が file —— その下には repo を作れない
  const blocked = join(dirname(keep), "not-a-directory");
  writeFileSync(blocked, "");
  expect(() => captureBoardRevision(checkout, join(blocked, "board-revisions.git"))).toThrow(/cannot write its revision keep repo/);
});
