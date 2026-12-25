import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { captureBoardRevision } from "../src/board-revision.js";
import { git } from "../src/git.js";
import { garbage } from "./broken-ref.js";
import { GIT_FIXTURE_TEST_TIMEOUT } from "./harness.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** 盤面の実行 checkout(origin の main の上の commit 1つ)と、board home の中の keep repo のパス(まだ無い)。 */
async function boardCheckout(): Promise<{ checkout: string; keepRepo: string }> {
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
  return { checkout, keepRepo: join(dir, "home", "revision-keep.git") };
}

const head = (checkout: string) => git(checkout, "rev-parse", "HEAD");

it("clean で origin の main の上の HEAD なら、盤面の版は HEAD の commit だけで、keep repo に何も留めない", async () => {
  const { checkout, keepRepo } = await boardCheckout();
  expect(captureBoardRevision(checkout, keepRepo)).toEqual({ commit: head(checkout), snapshot: null, untracked: [] });
  expect(existsSync(keepRepo)).toBe(false);
});

/** 版を checkout 無しで keep repo から取り出す —— checkout を消してから読む(checkout の object を借りて通らないように)。 */
function readKeptWithoutCheckout(checkout: string, keepRepo: string, sha: string, path: string): string {
  rmSync(checkout, { recursive: true, force: true });
  expect(git(keepRepo, "rev-parse", `refs/keep-around/${sha}`)).toBe(sha);
  return git(keepRepo, "show", `${sha}:${path}`);
}

it("origin の main に無い commit で起動すると、その commit を keep repo の keep-around から checkout 無しで取り出せる", async () => {
  const { checkout, keepRepo } = await boardCheckout();
  writeFileSync(join(checkout, "tracked.txt"), "unpushed\n");
  git(checkout, "commit", "--quiet", "-am", "unpushed");
  const revision = captureBoardRevision(checkout, keepRepo);
  expect(revision).toEqual({ commit: head(checkout), snapshot: null, untracked: [] });
  expect(readKeptWithoutCheckout(checkout, keepRepo, revision.commit, "tracked.txt")).toBe("unpushed");
});

it("origin の main の ref が無い clone では、辿れる分が無いとして HEAD の commit を留める", async () => {
  const { checkout, keepRepo } = await boardCheckout();
  git(checkout, "update-ref", "-d", "refs/remotes/origin/main");
  const revision = captureBoardRevision(checkout, keepRepo);
  expect(readKeptWithoutCheckout(checkout, keepRepo, revision.commit, "tracked.txt")).toBe("one");
});

it("追跡済みファイルを変えて起動すると snapshot が留まり、その tree に変更がある。未追跡はパスだけで、中身は keep repo に入らない", async () => {
  const { checkout, keepRepo } = await boardCheckout();
  writeFileSync(join(checkout, "tracked.txt"), "edited\n");
  writeFileSync(join(checkout, "secret.txt"), "untracked secret\n");
  mkdirSync(join(checkout, "ignored"));
  writeFileSync(join(checkout, "ignored", "big.bin"), "ignored\n");
  const secretBlob = git(checkout, "hash-object", "secret.txt");
  const revision = captureBoardRevision(checkout, keepRepo);
  expect(revision).toEqual({ commit: head(checkout), snapshot: expect.stringMatching(/^[0-9a-f]{40}$/), untracked: ["secret.txt"] });
  expect(git(keepRepo, "rev-parse", `${revision.snapshot}^`)).toBe(revision.commit);
  expect(() => git(keepRepo, "cat-file", "-e", secretBlob)).toThrow();
  expect(readKeptWithoutCheckout(checkout, keepRepo, revision.snapshot!, "tracked.txt")).toBe("edited");
});

it("index に足しただけの新規ファイルは追跡済み —— 中身ごと snapshot に入り、未追跡には載らない", async () => {
  const { checkout, keepRepo } = await boardCheckout();
  writeFileSync(join(checkout, "staged.txt"), "staged\n");
  git(checkout, "add", "staged.txt");
  const revision = captureBoardRevision(checkout, keepRepo);
  expect(revision).toEqual({ commit: head(checkout), snapshot: expect.stringMatching(/^[0-9a-f]{40}$/), untracked: [] });
  expect(readKeptWithoutCheckout(checkout, keepRepo, revision.snapshot!, "staged.txt")).toBe("staged");
});

it("checkout の .git/info/exclude で外したパスは未追跡に載らない", async () => {
  const { checkout, keepRepo } = await boardCheckout();
  writeFileSync(join(checkout, ".git", "info", "exclude"), "local-only/\n");
  mkdirSync(join(checkout, "local-only"));
  writeFileSync(join(checkout, "local-only", "note.txt"), "local\n");
  expect(captureBoardRevision(checkout, keepRepo).untracked).toEqual([]);
});

it("同じ状態で2回起動しても keep-around の ref は増えない —— snapshot の commit は日時と名義が固定", async () => {
  const { checkout, keepRepo } = await boardCheckout();
  writeFileSync(join(checkout, "tracked.txt"), "edited\n");
  git(checkout, "commit", "--quiet", "-am", "unpushed");
  writeFileSync(join(checkout, "tracked.txt"), "edited again\n");
  const first = captureBoardRevision(checkout, keepRepo);
  const refs = git(keepRepo, "for-each-ref", "refs/keep-around/");
  expect(refs.split("\n")).toHaveLength(2);
  expect(captureBoardRevision(checkout, keepRepo)).toEqual(first);
  expect(git(keepRepo, "for-each-ref", "refs/keep-around/")).toBe(refs);
  expect(git(keepRepo, "log", "-1", "--format=%an %ad %cn %cd", "--date=unix", first.snapshot!)).toBe("tidepool 0 tidepool 0");
});

/** dir の下の全ファイルの中身(refs・index・object と working tree)—— 盤面がどれかを書けば変わる。 */
function contents(dir: string): Map<string, string> {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return new Map(files.map((entry) => [join(entry.parentPath, entry.name), readFileSync(join(entry.parentPath, entry.name)).toString("base64")]));
}

/** 未 push の commit・追跡済みの変更・index にだけある新規ファイル・未追跡のファイル、そして中身を変えずに mtime だけ進めたファイル
 *  (本物の index を refresh する読みなら index が書き換わる)。 */
function makeEverythingToKeep(checkout: string): void {
  writeFileSync(join(checkout, "other.txt"), "other\n");
  writeFileSync(join(checkout, "gone.txt"), "gone\n");
  git(checkout, "add", "other.txt", "gone.txt");
  git(checkout, "commit", "--quiet", "-m", "unpushed");
  rmSync(join(checkout, "gone.txt"));
  writeFileSync(join(checkout, "tracked.txt"), "edited\n");
  writeFileSync(join(checkout, "staged.txt"), "staged\n");
  git(checkout, "add", "staged.txt");
  writeFileSync(join(checkout, "secret.txt"), "untracked\n");
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(checkout, "other.txt"), later, later);
}

it("起動の前後で盤面の checkout の refs・index・object・working tree は変わらない", async () => {
  const { checkout, keepRepo } = await boardCheckout();
  makeEverythingToKeep(checkout);
  const before = contents(checkout);
  expect(captureBoardRevision(checkout, keepRepo).snapshot).not.toBeNull();
  expect(contents(checkout)).toEqual(before);
});

it("盤面の checkout が linked worktree でも、共通の gitdir・worktree の gitdir・working tree は変わらない", async () => {
  const { checkout: main, keepRepo } = await boardCheckout();
  const worktree = join(dirname(main), "worktree");
  git(main, "worktree", "add", "--quiet", "-b", "board", worktree);
  makeEverythingToKeep(worktree);
  const before = [contents(join(main, ".git")), contents(worktree)];
  const revision = captureBoardRevision(worktree, keepRepo);
  expect(revision).toEqual({ commit: head(worktree), snapshot: expect.stringMatching(/^[0-9a-f]{40}$/), untracked: ["secret.txt"] });
  expect([contents(join(main, ".git")), contents(worktree)]).toEqual(before);
  // 消したファイルは snapshot から落ち、足しただけのファイルは入る
  expect(git(keepRepo, "ls-tree", "--name-only", revision.snapshot!).split("\n")).toEqual([".gitignore", "other.txt", "staged.txt", "tracked.txt"]);
});

it("commit が読めない checkout では、理由を名指して投げる", async () => {
  const { keepRepo } = await boardCheckout();
  const unborn = await tempDir("tidepool-board-revision-unborn-");
  git(unborn, "init", "--quiet");
  expect(() => captureBoardRevision(unborn, keepRepo)).toThrow(/cannot read the commit of its checkout/);
});

// ADR 0427 決定1 / ADR 0476 決定4: 壊れた ref を「origin の main の ref が無い clone」と読まない
it("origin の main の ref が壊れて読めなければ、ref を名指して投げる", async () => {
  const { checkout, keepRepo } = await boardCheckout();
  garbage({ path: checkout }, "refs/remotes/origin/main");

  expect(() => captureBoardRevision(checkout, keepRepo)).toThrow(/cannot read the commit of its checkout at .*git could not read .*refs\/remotes\/origin\/main/s);
  expect(existsSync(keepRepo)).toBe(false);
});

it("checkout が repo の最上位でなければ(.git の無い dir が別の repo の中にある)、外側の repo の commit を版にせず投げる", async () => {
  const { checkout, keepRepo } = await boardCheckout();
  const nested = join(checkout, "nested");
  mkdirSync(nested);
  expect(() => captureBoardRevision(nested, keepRepo)).toThrow(/cannot read the commit of its checkout .* is not the top level of a repository/);
});

it("追跡済みの変更が読めなければ、snapshot を作れない理由を名指して投げる", async () => {
  const { checkout, keepRepo } = await boardCheckout();
  writeFileSync(join(checkout, "tracked.txt"), "edited\n");
  chmodSync(join(checkout, "tracked.txt"), 0o000);
  onTestFinished(() => chmodSync(join(checkout, "tracked.txt"), 0o644));
  expect(() => captureBoardRevision(checkout, keepRepo)).toThrow(/cannot snapshot the uncommitted changes of its checkout/);
});

it("keep repo を作れないときは、理由を名指して投げる", async () => {
  const { checkout, keepRepo } = await boardCheckout();
  writeFileSync(join(checkout, "tracked.txt"), "edited\n");
  // keep repo の親が file —— その下には repo を作れない
  const blocked = join(dirname(keepRepo), "not-a-directory");
  writeFileSync(blocked, "");
  expect(() => captureBoardRevision(checkout, join(blocked, "revision-keep.git"))).toThrow(/cannot write its revision keep repo/);
});

it("keep repo に keep-around の ref を書けないときも、理由を名指して投げる", async () => {
  const { checkout, keepRepo } = await boardCheckout();
  git(dirname(keepRepo), "init", "--bare", "--quiet", keepRepo);
  const keepAround = join(keepRepo, "refs", "keep-around");
  mkdirSync(keepAround);
  chmodSync(keepAround, 0o555);
  onTestFinished(() => chmodSync(keepAround, 0o755));
  writeFileSync(join(checkout, "tracked.txt"), "unpushed\n");
  git(checkout, "commit", "--quiet", "-am", "unpushed");
  expect(() => captureBoardRevision(checkout, keepRepo)).toThrow(/cannot write its revision keep repo/);
  // ref の書き込みまで進んだ —— fetch した commit は keep repo に在る
  expect(git(keepRepo, "cat-file", "-t", head(checkout))).toBe("commit");
});
