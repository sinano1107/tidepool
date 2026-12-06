import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { agentGitIdentityEnv } from "../src/claude-worker.js";
import { agentCommitsWithUnwrappedReferences, commitMsgHook } from "../src/commit-references.js";
import { git as boardGit } from "../src/git.js";
import { wrapReferencesInBackticks } from "../src/github-body.js";
import { git, makeWorkspace } from "./harness.js";
import { tempDir } from "./temp-dir.js";

const { GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL } = agentGitIdentityEnv("deckhand");
const asAgent = (dir: string, message: string) => git(dir, "-c", `user.name=${GIT_AUTHOR_NAME}`, "-c", `user.email=${GIT_AUTHOR_EMAIL}`, "commit", "--quiet", "--allow-empty", "-m", message);

// ADR 0462 決定3: 数えるのは agent の身元で、基点のどれからも到達できず、包まれていない参照を持つ commit だけ
it("agent の身元で基点から到達できない、包まれていない参照を持つ commit だけを sha・subject・参照で返す", async () => {
  const { path } = await makeWorkspace("count-references");
  git(path, "checkout", "--quiet", "-b", "side");
  asAgent(path, "Fixes #5 on the second base");
  const second = git(path, "rev-parse", "HEAD");
  git(path, "checkout", "--quiet", "-");
  asAgent(path, "Fixes #4 on the first base");
  const first = git(path, "rev-parse", "HEAD");
  git(path, "merge", "--quiet", "--no-ff", "--no-edit", "side");
  git(path, "commit", "--quiet", "--allow-empty", "-m", "a human closes #6");
  boardGit(path, "commit", "--quiet", "--allow-empty", "-m", "the board merges #7");
  asAgent(path, "keeps `#8` wrapped");
  asAgent(path, "Fixes #12\n\ncc @someone");
  const unwrapped = git(path, "rev-parse", "HEAD");

  expect(agentCommitsWithUnwrappedReferences(path, "HEAD", [first, second])).toEqual([{ sha: unwrapped, subject: "Fixes #12", references: ["#12", "@someone"] }]);
});

/** 生成した hook を一時 dir に置き、message のファイルに対して `env` で走らせる。 */
async function runHook(message: string, { node = process.execPath, env = process.env }: { node?: string; env?: NodeJS.ProcessEnv } = {}) {
  const dir = await tempDir("commit-msg-hook-");
  const hook = join(dir, "commit-msg");
  writeFileSync(hook, commitMsgHook(node), { mode: 0o755 });
  const file = join(dir, "COMMIT_EDITMSG");
  writeFileSync(file, message);
  const result = spawnSync(hook, [file], { env });
  return { status: result.status, stderr: result.stderr.toString(), message: readFileSync(file, "utf8"), hook, dir };
}

// ADR 0462 決定2: hook は参照を包んで commit を通し、包んだことを1行で知らせる。包み方は盤面の包みと同じ
it.each(["Fixes #12\n\ncc @someone\n", "a ` stray. Fixes #12\n", "```\nFixes #1\n```\n", "#1@x and GH-1GH-2 and `#3`\n", "naïve résumé #9\n"])(
  "生成した hook は message の参照を盤面の包みと同じに包み、exit 0 で stderr に1行出す: %j",
  async (message) => {
    const run = await runHook(message);

    expect(run.message).toBe(wrapReferencesInBackticks(message));
    expect(run.status).toBe(0);
    expect(run.stderr).toBe(
      "tidepool wrapped the GitHub references in this commit message in backticks so they do not link or close issues. Leave issue and pull request references and @mentions out of commit messages.\n",
    );
  },
);

// message は bytes のまま読み書きする —— UTF-8 として壊れた bytes も、包んだ参照の外は1 byte も変えない
it("UTF-8 として壊れた bytes を含む message でも exit 0 で参照を包み、ほかの bytes を変えない", async () => {
  const { dir, hook } = await runHook("");
  const file = join(dir, "BROKEN_EDITMSG");
  writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xc3]), Buffer.from(" Fixes #12 "), Buffer.from([0x80, 0xfe, 0x0a])]));

  expect(spawnSync(hook, [file]).status).toBe(0);
  expect(readFileSync(file)).toEqual(Buffer.concat([Buffer.from([0xff, 0xc3]), Buffer.from(" Fixes `#12` "), Buffer.from([0x80, 0xfe, 0x0a])]));
});

it("参照の無い message は変えず、何も出さない", async () => {
  const run = await runHook("Add the parser\n");

  expect([run.message, run.status, run.stderr]).toEqual(["Add the parser\n", 0, ""]);
});

// ADR 0462 決定2: hook が塞ぐと agent はどの commit も作れない —— hook 自体の失敗では message を変えずに通す
it("インタプリタが無ければ exit 0 で message を変えない", async () => {
  const run = await runHook("Fixes #12\n", { node: "/nonexistent/node", env: { PATH: await tempDir("empty-path-") } });

  expect([run.message, run.status]).toEqual(["Fixes #12\n", 0]);
});

it("message のファイルが読めなければ exit 0 で終わる", async () => {
  const { dir, hook } = await runHook("");

  expect(spawnSync(hook, [join(dir, "missing")]).status).toBe(0);
  expect(spawnSync(hook, [dir]).status).toBe(0);
});

it("包んだ message を書けなければ exit 0 で message を変えない", async () => {
  const { dir, hook } = await runHook("");
  const locked = join(dir, "locked");
  mkdirSync(locked);
  writeFileSync(join(locked, "COMMIT_EDITMSG"), "Fixes #12\n");
  // 置き換えのファイルを作れない dir —— 権限はテストの終わりに戻す(tempDir の削除より先に走る)
  chmodSync(locked, 0o555);
  onTestFinished(() => chmodSync(locked, 0o755));

  expect(spawnSync(hook, [join(locked, "COMMIT_EDITMSG")]).status).toBe(0);
  expect(readFileSync(join(locked, "COMMIT_EDITMSG"), "utf8")).toBe("Fixes #12\n");
});
