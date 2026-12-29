import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CheckoutHostError, exactRefSha, GitOutOfSpaceError, GitToolError, git, gitReporting, isAncestor, overlapsAnyOf, readCheckoutRemote, stashEntries, UnreadableRefError, withBoardGit, workerRepoGit } from "../src/git.js";
import { authedFetch, GIT_NETWORK_TIMEOUT_MS, RemoteSideError } from "../src/github-auth.js";
import { loadRegistry } from "../src/registry.js";
import { recordedSettingsDisposition } from "../src/sandbox.js";
import { DANGLING, FORMS } from "./broken-refs.js";
import { humanAskpass, startDenyingHttpRemote } from "./git-http-remote.js";
import { git as fixtureGit, GIT_FIXTURE_TEST_TIMEOUT, makeWorkspace, shimGit } from "./harness.js";
import { makeRegistry } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

// 空きが 0 の fs と、空きを読めない fs を作る口 —— 既定は素通し
const fsHook = vi.hoisted(() => ({ bavail: undefined as number | "unreadable" | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const statfsSync = ((path: string, options?: object) => {
    if (fsHook.bavail === "unreadable") throw new Error("statfs failed");
    const stats = fs.statfsSync(path, options);
    return fsHook.bavail === undefined ? stats : { ...stats, bavail: fsHook.bavail };
  }) as typeof fs.statfsSync;
  return { ...fs, default: { ...fs, statfsSync }, statfsSync };
});

afterEach(() => {
  fsHook.bavail = undefined;
  vi.unstubAllEnvs();
});

/** 投げたものを返す(投げなければ赤)。 */
function thrown(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    return err as Error;
  }
  throw new Error("did not throw");
}

it("local git ignores global and system config even when ambient or supplied env opts in (ADR 0356 決定5)", async () => {
  const repo = (await makeWorkspace("local-git-env")).path;
  const dir = await tempDir("tidepool-git-");
  const config = (key: string) => {
    const file = join(dir, `${key}.gitconfig`);
    writeFileSync(file, `[tidepool]\n\t${key} = leaked\n`);
    return file;
  };
  vi.stubEnv("GIT_CONFIG_GLOBAL", config("global"));
  vi.stubEnv("GIT_CONFIG_SYSTEM", config("ambientSystem"));
  vi.stubEnv("GIT_CONFIG_PARAMETERS", "'tidepool.parameters=leaked'");
  vi.stubEnv("GIT_DIR", join(dir, "ambient.git"));

  const ambient = git(repo, "config", "--list");
  const supplied = withBoardGit(repo, (view) => view(["config", "--list"], { GIT_CONFIG_NOSYSTEM: "0", GIT_CONFIG_SYSTEM: config("suppliedSystem") }));

  expect(ambient).toContain("core.");
  expect([ambient, supplied].filter((listed) => listed.includes("leaked"))).toEqual([]);
});

it("cwd が無い git は subcommand と在り処を名指して投げ、元の spawn の失敗を cause に持つ(issue #2722)", async () => {
  const missing = join(await tempDir("tidepool-git-"), "gone");

  const err = thrown(() => git(missing, "status"));

  expect(err.message).toBe(`\`git status\` cannot run: the directory ${missing} does not exist`);
  expect((err.cause as NodeJS.ErrnoException).code).toBe("ENOENT");
});

it("cwd があって git が PATH に無いなら、在り処を名指さず spawn の失敗の code と文で投げる(issue #2722)", async () => {
  const cwd = await tempDir("tidepool-git-");
  vi.stubEnv("PATH", cwd);
  const err = thrown(() => git(cwd, "status"));
  expect((err as NodeJS.ErrnoException).code).toBe("ENOENT");
  expect(err.message).toContain("ENOENT");
  expect(err.cause).toBeUndefined();
});

/** 盤面の git の実行の口: 無界の `git`、有界の `workerRepoGit`、stderr を返す `gitReporting`。 */
const runners = {
  git: (cwd: string, ...args: string[]) => git(cwd, ...args),
  workerRepoGit: (cwd: string, ...args: string[]) => workerRepoGit(cwd, ...args),
  gitReporting: (cwd: string, ...args: string[]) => gitReporting(cwd, args),
};
const RUNNERS = Object.keys(runners) as (keyof typeof runners)[];

it.each(RUNNERS)("%s は非零で終わった git を git の道具の失敗で投げ、終了コードと stderr を持つ(ADR 0433 決定3)", async (runner) => {
  const repo = (await makeWorkspace(`git-tool-failure-${runner}`)).path;

  const err = thrown(() => runners[runner](repo, "rev-parse", "--verify", "no-such-ref"));

  expect(err).toBeInstanceOf(GitToolError);
  expect(err).toMatchObject({ status: 128, message: expect.stringContaining("Command failed: git rev-parse --verify no-such-ref") });
  expect(String((err as GitToolError).stderr)).toContain("Needed a single revision");
});

it.each(RUNNERS)("%s は起動できない git と cwd の無い git も git の道具の失敗で投げる(ADR 0433 決定3)", async (runner) => {
  const dir = await tempDir("tidepool-git-");
  expect(thrown(() => runners[runner](join(dir, "gone"), "status"))).toBeInstanceOf(GitToolError);
  vi.stubEnv("PATH", dir);
  expect(thrown(() => runners[runner](dir, "status"))).toBeInstanceOf(GitToolError);
});

it("述語の git は exit 1 を no と答え、道具の失敗(128)は no と読まずに git の道具の失敗で投げる(ADR 0433 決定3)", async () => {
  const repo = await makeWorkspace("git-predicate-answer");
  const first = fixtureGit(repo.path, "rev-parse", "HEAD");
  fixtureGit(repo.path, "commit", "--allow-empty", "-q", "-m", "second");
  const second = fixtureGit(repo.path, "rev-parse", "HEAD");

  expect(isAncestor(repo, second, first)).toBe(false);
  expect(thrown(() => isAncestor(repo, "f".repeat(40), first))).toMatchObject({ constructor: GitToolError, status: 128 });
});

it("空きが 0 の fs でも述語の「no」(exit 1)は no と答え、容量切れと言わない道具の失敗(128)は host の失敗になる(ADR 0433 決定5)", async () => {
  const repo = await makeWorkspace("git-no-free-space");
  const first = fixtureGit(repo.path, "rev-parse", "HEAD");
  fixtureGit(repo.path, "commit", "--allow-empty", "-q", "-m", "second");
  const second = fixtureGit(repo.path, "rev-parse", "HEAD");
  fsHook.bavail = 0;

  expect(isAncestor(repo, second, first)).toBe(false);
  expect(thrown(() => isAncestor(repo, "f".repeat(40), first))).toBeInstanceOf(CheckoutHostError);
});

it("空きを読めない fs では、容量切れと言わない git の失敗は git の道具の失敗のままで、容量切れと言う失敗が尽きさせたのは容量とする", async () => {
  const repo = await makeWorkspace("git-unreadable-free-space");
  fsHook.bavail = "unreadable";

  expect(thrown(() => isAncestor(repo, "f".repeat(40), "HEAD"))).toMatchObject({ constructor: GitToolError, status: 128 });

  await shimGit({ fails: ["gc", "fatal: write error: No space left on device"] });
  expect(thrown(() => git(repo.path, "gc"))).toMatchObject({ constructor: GitOutOfSpaceError, ranOut: { at: repo.path, resource: "disk" } });
});

it.each([
  ["git の道具の失敗", "fatal: not a git repository"],
  ["host の失敗", "fatal: write error: No space left on device"],
])("checkout の remote の読みが%sで落ちれば、「remote が無い」(undefined)でなく「読めない」(null)と答える", async (_, stderr) => {
  const repo = (await makeWorkspace("git-unreadable-remote")).path;
  expect(readCheckoutRemote(repo)).toBeUndefined();

  await shimGit({ fails: ["rev-parse", stderr] });

  expect(readCheckoutRemote(repo)).toBeNull();
});

it.each(RUNNERS)("%s は disk が満ちて落ちた git を git の道具の失敗でなく host の失敗で投げる(ADR 0433 決定5)", async (runner) => {
  const repo = (await makeWorkspace(`git-out-of-space-${runner}`)).path;
  await shimGit({ fails: ["gc", "fatal: unable to write new index file: No space left on device"] });

  const err = thrown(() => runners[runner](repo, "gc"));

  expect(err).toBeInstanceOf(CheckoutHostError);
  expect(err).not.toBeInstanceOf(GitToolError);
  expect(err.message).toContain("No space left on device");
});

/** 無い repo を origin に持つ checkout —— 網に出る git の fetch は一般の失敗で落ちる。 */
async function checkoutOfMissingRemote(name: string): Promise<{ repo: string; gone: string }> {
  const repo = (await makeWorkspace(name)).path;
  const gone = join(await tempDir("tidepool-git-"), "gone.git");
  fixtureGit(repo, "remote", "add", "origin", gone);
  return { repo, gone };
}

it("網に出る git の一般の失敗(無い remote への fetch)は git の道具の失敗にならず、remote の側の失敗で上がる(ADR 0443 決定1)", async () => {
  const { repo, gone } = await checkoutOfMissingRemote("network-general-failure");

  const err = thrown(() => authedFetch(undefined, repo, GIT_NETWORK_TIMEOUT_MS, "main"));

  expect(err.constructor).toBe(RemoteSideError);
  expect(err.message).toMatch(new RegExp(`^\`git fetch\` failed \\(in ${repo}\\): fatal: '${gone}' does not appear to be a git repository`));
});

it("網に出る git が、cwd を持つ fs の空きが無い状態で落ちると host の失敗で上がる(ADR 0441 決定4 / ADR 0433 決定5)", async () => {
  const { repo } = await checkoutOfMissingRemote("network-no-free-space");
  fsHook.bavail = 0;

  const err = thrown(() => authedFetch(undefined, repo, GIT_NETWORK_TIMEOUT_MS, "main"));

  expect(err).toBeInstanceOf(CheckoutHostError);
  // 文は網に出る git の文 —— 盤面所有の repo の path や URL を載せる argv は出さない
  expect(err.message).toContain(`\`git fetch\` failed (in ${repo})`);
  expect(err.message).not.toContain("--git-dir=");
});

it("網に出る git の host の失敗の文は、origin の URL の資格情報を載せない", async () => {
  const repo = (await makeWorkspace("network-no-free-space-credential")).path;
  fixtureGit(repo, "remote", "add", "origin", "http://user:secret@127.0.0.1:1/x.git");
  fsHook.bavail = 0;

  const err = thrown(() => authedFetch(undefined, repo, GIT_NETWORK_TIMEOUT_MS, "main"));

  expect(err).toBeInstanceOf(CheckoutHostError);
  expect(err.message).not.toContain("secret");
});

/** `source` の blob を持たない部分 clone。promisor は 401 の loopback で、index は HEAD を指す(blob は遅延 fetch でしか読めない)。 */
async function partialCloneOf(source: string) {
  fixtureGit(source, "config", "uploadpack.allowFilter", "true");
  const dir = await tempDir("tidepool-partial-");
  execFileSync("git", ["clone", "--quiet", "--filter=blob:none", "--no-checkout", `file://${source}`, dir], { stdio: "pipe" });
  fixtureGit(dir, "read-tree", "HEAD");
  const remote = await startDenyingHttpRemote();
  fixtureGit(dir, "config", "remote.origin.url", remote.url);
  const askpass = await humanAskpass();
  return { dir, offNetwork: () => ({ askpass: askpass.tripped(), requests: remote.requests() }) };
}

const STAYED_OFF_THE_NETWORK = { askpass: false, requests: [] };

// ADR 0339 Status 追記: 盤面の local の git の転送は file だけ。部分 clone の blob は遅延 fetch でしか読めないので、そこで落ちる
it("部分 clone で blob を要る verb は網に出ず `transport 'http' not allowed` で落ちる", async () => {
  const workspace = await makeWorkspace("partial-clone-show");
  const { dir, offNetwork } = await partialCloneOf(workspace.path);
  vi.stubEnv("LC_ALL", "C");

  expect(() => git(dir, "show", "HEAD:README.md")).toThrow("transport 'http' not allowed");
  expect(offNetwork()).toEqual(STAYED_OFF_THE_NETWORK);
});

it("呼び手の env も ambient の env も転送の床を広げない", async () => {
  const workspace = await makeWorkspace("partial-clone-floor");
  const { dir, offNetwork } = await partialCloneOf(workspace.path);
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file:http:https");
  vi.stubEnv("LC_ALL", "C");

  expect(() => git(dir, "show", "HEAD:README.md")).toThrow("transport 'http' not allowed");
  expect(offNetwork()).toEqual(STAYED_OFF_THE_NETWORK);
});

it("部分 clone の記録の settings.json は blob を読まず(`recordedSettingsDisposition`)網に出ずに外すと返す(ADR 0360 決定1)", async () => {
  const workspace = await makeWorkspace("partial-clone-settings");
  mkdirSync(join(workspace.path, ".claude"));
  writeFileSync(join(workspace.path, ".claude", "settings.json"), "{}\n");
  fixtureGit(workspace.path, "add", "-A");
  fixtureGit(workspace.path, "commit", "-m", "settings");
  const { dir, offNetwork } = await partialCloneOf(workspace.path);

  expect(recordedSettingsDisposition(dir, "HEAD")).toEqual({ hide: [".claude/settings.json"] });
  expect(offNetwork()).toEqual(STAYED_OFF_THE_NETWORK);
});

const BRANCH = "refs/heads/reef";
it.each([...FORMS, ["行き先の無い symref", DANGLING[2]] as const])("ちょうどその ref の読み(`exactRefSha`)は、ref が%sなら読めない ref として名指して投げる(ADR 0427 決定2)", async (_, breaks) => {
  const { path } = await makeWorkspace("exact-ref");
  fixtureGit(path, "branch", "reef");
  expect(exactRefSha(path, BRANCH)).toBe(fixtureGit(path, "rev-parse", "main"));
  breaks({ path }, BRANCH);

  const failure = thrown(() => exactRefSha(path, BRANCH));

  expect(failure).toBeInstanceOf(UnreadableRefError);
  expect(failure.message).toContain(BRANCH);
});

it("ちょうどその ref の読みは、ref が無ければ同じ綴りの tag に落ちず、git の文のまま投げる", async () => {
  const { path } = await makeWorkspace("exact-ref-absent");
  fixtureGit(path, "update-ref", `refs/tags/${BRANCH}`, "main");
  expect(fixtureGit(path, "rev-parse", "--verify", BRANCH)).toBe(fixtureGit(path, "rev-parse", "main"));

  const failure = thrown(() => exactRefSha(path, BRANCH));

  expect(failure).toBeInstanceOf(GitToolError);
  expect(failure.message).toContain(`'${BRANCH}' - not a valid ref`);
});

it("部分 clone の `loadRegistry` の blob 読みは網に出ず `transport 'http' not allowed` で落ちる", async () => {
  const { dir, offNetwork } = await partialCloneOf(await makeRegistry());
  vi.stubEnv("LC_ALL", "C");

  expect(() => loadRegistry(dir, "purely-local")).toThrow("transport 'http' not allowed");
  expect(offNetwork()).toEqual(STAYED_OFF_THE_NETWORK);
});

it("`git()` の local path の fetch は転送の床の下でも成功する", async () => {
  const source = await makeWorkspace("file-transport-source");
  const sha = fixtureGit(source.path, "rev-parse", "HEAD");
  const target = await makeWorkspace("file-transport-target");

  git(target.path, "fetch", "--quiet", source.path, sha);

  expect(fixtureGit(target.path, "cat-file", "-t", sha)).toBe("commit");
});

/** `path` に3段の stash を積み、新しい順の sha を返す。 */
function stashThree(path: string): string[] {
  for (const body of ["first\n", "second\n", "third\n"]) {
    writeFileSync(join(path, "README.md"), body);
    fixtureGit(path, "stash", "push", "-q");
  }
  return fixtureGit(path, "stash", "list", "--format=%H").split("\n");
}

it("`stashEntries` は途中の段の object が無くても reflog の全段を新しい順に並べ、件数で止まる(ADR 0373 決定4、#3752)", async () => {
  const ws = await makeWorkspace("stash-entries-missing");
  const entries = stashThree(ws.path);
  rmSync(join(ws.path, ".git", "objects", entries[1]!.slice(0, 2), entries[1]!.slice(2)));

  expect(stashEntries(ws.path)).toEqual(entries);
});

// 一番古い件の old 値が 0 でないとき、git は件数と同じ番号 `@{N}` にその old 値を返す —— 消した件の sha を足さない
it("`stashEntries` は `--rewrite` なしで一番古い件を消した reflog でも、残った件だけを並べる", async () => {
  const ws = await makeWorkspace("stash-entries-deleted-oldest");
  const entries = stashThree(ws.path);
  fixtureGit(ws.path, "reflog", "delete", "refs/stash@{2}");

  expect(stashEntries(ws.path)).toEqual(entries.slice(0, 2));
});

it("`stashEntries` は ambient の LC_ALL が git の文を訳す locale でも件の数の終わりを読む", async ({ skip }) => {
  const ws = await makeWorkspace("stash-entries-translated");
  const entries = stashThree(ws.path);
  const LOCALE = "de_DE.UTF-8";
  const probe = spawnSync("git", ["rev-parse", "--verify", "refs/stash@{9}"], { cwd: ws.path, env: { ...process.env, LC_ALL: LOCALE } });
  if (probe.stderr.toString().startsWith("fatal:")) skip(`this git does not translate its messages into ${LOCALE}`);
  vi.stubEnv("LC_ALL", LOCALE);

  expect(stashEntries(ws.path)).toEqual(entries);
});

it("`stashEntries` は reflog の無い refs/stash(update-ref で作った)では今の値だけを返す", async () => {
  const ws = await makeWorkspace("stash-entries-no-reflog");
  const head = fixtureGit(ws.path, "rev-parse", "HEAD");
  fixtureGit(ws.path, "update-ref", "refs/stash", head);

  expect(stashEntries(ws.path)).toEqual([head]);
});

it("`stashEntries` は refs/stash が無ければ空を返す", async () => {
  const ws = await makeWorkspace("stash-entries-absent");

  expect(stashEntries(ws.path)).toEqual([]);
});

/** `path` の refs/stash の reflog の file(古い順の行)。 */
const stashLog = (path: string) => join(path, ".git", "logs", "refs", "stash");

// git は壊れた行を警告だけで(一番古い行なら何も言わずに)飛ばし、件の数を少なく言う —— 行の数と合わなければ短いリストを返さない(#3826)
it.each([
  ["途中の行を garbage に", 1, () => "garbage"],
  ["途中の行を sha の途中で切る", 1, (line: string) => line.slice(0, 20)],
  ["一番新しい行を garbage に", 2, () => "garbage"],
  ["一番新しい行を sha の途中で切る", 2, (line: string) => line.slice(0, 20)],
  ["一番古い行を garbage に", 0, () => "garbage"],
  ["一番古い行を sha の途中で切る", 0, (line: string) => line.slice(0, 20)],
])("`stashEntries` は reflog の%sと投げ、reflog の file を名指す", async (_case, index, broken) => {
  const ws = await makeWorkspace("stash-entries-broken-line");
  stashThree(ws.path);
  const lines = readFileSync(stashLog(ws.path), "utf8").split("\n");
  lines[index] = broken(lines[index]!);
  writeFileSync(stashLog(ws.path), lines.join("\n"));

  expect(() => stashEntries(ws.path)).toThrow(`the reflog of refs/stash at ${stashLog(ws.path)} has 3 lines but git reads 2 entries`);
});

it("`stashEntries` は `--rewrite` なしで途中の件を消した reflog では投げず、残った件をすべて並べる", async () => {
  const ws = await makeWorkspace("stash-entries-deleted-middle");
  const entries = stashThree(ws.path);
  fixtureGit(ws.path, "reflog", "delete", "refs/stash@{1}");

  expect(stashEntries(ws.path)).toEqual([entries[0], entries[2]]);
});

// reftable の reflog は file を持たない —— 行の数を取れないので今日の読みのまま(#3826 は reftable の破損を守らない)
it("`stashEntries` は reftable の repo の健全な stash を新しい順に並べる", async ({ skip }) => {
  const path = join(await tempDir("tidepool-stash-entries-reftable-"), "repo");
  const init = spawnSync("git", ["init", "--quiet", "--ref-format=reftable", path]);
  if (init.status !== 0) skip(`this git cannot init a reftable repo: ${init.stderr.toString().trim()}`);
  writeFileSync(join(path, "README.md"), "base\n");
  fixtureGit(path, "add", "README.md");
  fixtureGit(path, "commit", "--quiet", "-m", "base");
  const entries = stashThree(path);

  expect(stashEntries(path)).toEqual(entries);
});

// git は FIFO の reflog を「無い」と答える。盤面が開けば読みが止まる —— 開かずに投げる
it("`stashEntries` は reflog の file が通常のファイルでない(FIFO)とき、止まらずに投げる", async () => {
  const ws = await makeWorkspace("stash-entries-fifo");
  stashThree(ws.path);
  rmSync(stashLog(ws.path));
  execFileSync("mkfifo", [stashLog(ws.path)]);

  expect(() => stashEntries(ws.path)).toThrow(`the reflog of refs/stash at ${stashLog(ws.path)} is not a regular file`);
});

// file の読みの失敗も読めない並び(`UnreadableRefError`)—— 作業台の読みの失敗として答え直しへ回る
it("`stashEntries` は reflog の在り処が読めない(権限の無いディレクトリ)とき、読めない並びとして投げる", async ({ skip, onTestFinished }) => {
  if (process.getuid?.() === 0) skip("root reads a directory without permission");
  const ws = await makeWorkspace("stash-entries-unreadable-dir");
  stashThree(ws.path);
  const dir = join(ws.path, ".git", "logs", "refs");
  chmodSync(dir, 0o000);
  onTestFinished(() => chmodSync(dir, 0o755));

  const err = thrown(() => stashEntries(ws.path));
  expect(err).toBeInstanceOf(UnreadableRefError);
  expect(err.message).toContain(`the reflog of refs/stash at ${stashLog(ws.path)} cannot be read`);
});

it("`stashEntries` は refs/stash の ref が無く reflog だけ残るとき、空を返さずに投げる", async () => {
  const ws = await makeWorkspace("stash-entries-reflog-only");
  stashThree(ws.path);
  rmSync(join(ws.path, ".git", "refs", "stash"));

  expect(() => stashEntries(ws.path)).toThrow(`refs/stash is absent but its reflog remains at ${stashLog(ws.path)}`);
});

// 壊れた ref を git は stderr の警告だけで「no」(exit 1)と答える —— reflog の無い refs/stash でも「stash は無い」と読まない
it.each([
  ["ref の file が garbage", (path: string) => writeFileSync(join(path, ".git", "refs", "stash"), "garbage\n"), "ignoring broken ref refs/stash"],
  ["ref の file が 0 byte", (path: string) => writeFileSync(join(path, ".git", "refs", "stash"), ""), "ignoring broken ref refs/stash"],
  ["行き先の無い symref", (path: string) => fixtureGit(path, "symbolic-ref", "refs/stash", "refs/heads/nowhere"), "ignoring dangling symref refs/stash"],
])("`stashEntries` は refs/stash が%sのとき、空を返さずに投げる", async (_case, breakRef, says) => {
  const ws = await makeWorkspace("stash-entries-broken-ref");
  fixtureGit(ws.path, "update-ref", "refs/stash", "HEAD");
  breakRef(ws.path);

  expect(() => stashEntries(ws.path)).toThrow(says);
});

// 空の reflog は読めない reflog(権限の無い file)と同じ「is empty」で git が言う —— 件数の終わりと取り違えて短いリストを返さない
it("`stashEntries` は件数を越えた以外の reflog の読みの失敗を投げる", async () => {
  const ws = await makeWorkspace("stash-entries-unreadable");
  stashThree(ws.path);
  fixtureGit(ws.path, "reflog", "expire", "--expire=now", "--all");

  expect(() => stashEntries(ws.path)).toThrow("log for refs/stash is empty");
});

it("worktree の path は、同じ path(大文字小文字を問わない)か、どちらかがもう片方のディレクトリのときだけ重なる", () => {
  const overlaps = overlapsAnyOf(["src/Main.ts", "docs/adr"]);
  expect(["src/main.ts", "src", "docs/adr/0482.md", "docs"].filter(overlaps)).toEqual(["src/main.ts", "src", "docs/adr/0482.md", "docs"]);
  expect(["src/main", "src/main.ts.bak", "doc", "docs/adr-index.md", "other.txt"].filter(overlaps)).toEqual([]);
});
