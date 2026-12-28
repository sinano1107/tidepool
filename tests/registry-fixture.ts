import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { writeRegistryMark } from "../src/belonging-mark.js";
import { type BoardStatePath, boardStatePaths } from "../src/board-state.js";
import { loadRegistry, ownEntry } from "../src/registry.js";
import { SKILL_WILDCARD } from "../src/skill-allowlist.js";
import { AUTHORITY_WILDCARD } from "../src/tasks.js";
import { workspaceDeletionMessage } from "../src/workspace.js";
import { tempDir } from "./temp-dir.js";

/** 状態パスはどれも存在しない場所に置き、registry clone だけを本物の固定点にした盤面の固定点(ADR 0377 決定3)。
 *  `registryDir` を省けば registry の無い盤面。 */
export function registryFixedPoints(registryDir?: string): BoardStatePath[] {
  return boardStatePaths({
    home: "/nonexistent/board-home",
    moonshotApiKeyFile: "/nonexistent/moonshot-api-key",
    cwd: "/nonexistent/tidepool",
    servedRoot: "/nonexistent/tidepool",
    registryDir,
  });
}

/** spec #3273 text E1: `path` が registry clone に重なる拒否(登録・boot の一斉検査・pickup の述語で同じ文)。 */
export const registryCloneOverlap = (path: string, registryDir: string) =>
  `${path} overlaps the registry clone (${registryDir}), which is not a workspace. To let agents edit the registry, clone the registry's repository to another path and register that.`;

/** 削除の扉の registry の commit だけを打ち、行の削除の前に盤面が落ちた状態を作る(ADR 0401 決定5)。返すのはその commit。 */
export function commitWorkspaceDeletion(registryDir: string, name: string): string {
  const file = join(registryDir, "workspaces.yaml");
  const entries = parseDocument(readFileSync(file, "utf8"));
  entries.delete(name);
  writeFileSync(file, entries.toString());
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qam", workspaceDeletionMessage(name)], { cwd: registryDir, stdio: "pipe" });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: registryDir, encoding: "utf8" }).trim();
}

/** registry の workspaces.yaml で workspace `name` の欄 `key` を `value` に書き換えて commit する —— 設定の扉が受けない欄
 *  (`branch`、GitHub の外の `head_repo`、不正な `tree_context`)を宣言する手。 */
export function setWorkspaceEntry(registryDir: string, name: string, key: string, value: unknown): void {
  const file = join(registryDir, "workspaces.yaml");
  const entries = parseDocument(readFileSync(file, "utf8"));
  entries.setIn([name, key], value);
  writeFileSync(file, entries.toString());
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qam", `declare ${name}.${key}`], { cwd: registryDir, stdio: "pipe" });
}

/** registry の `main` に YAML として読めない workspaces.yaml を commit する。返すのは、元の内容を commit し直して直す手。 */
export function breakRegistry(registryDir: string): () => void {
  const file = join(registryDir, "workspaces.yaml");
  const original = readFileSync(file, "utf8");
  const commit = (body: string, message: string) => {
    writeFileSync(file, body);
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qam", message], { cwd: registryDir, stdio: "pipe" });
  };
  commit("tidepool: [unclosed\n", "break workspaces.yaml");
  return () => commit(original, "repair workspaces.yaml");
}

/** registry clone の原本に受け取りを拒ませる(push を落とす)。盤面の push は clone の pushurl を読まない(ADR 0339 決定5)ので、
 *  落とすのは原本の側である。 */
export function rejectRegistryPushes(registryDir: string): void {
  const remote = execFileSync("git", ["config", "remote.origin.url"], { cwd: registryDir }).toString().trim();
  writeFileSync(join(remote, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
}

const AGENT_MD = `---
description: General work agent for the tidepool board
version: 0.3.1
authority: standard
provider: anthropic
skills:
  - "${SKILL_WILDCARD}"
---
You are Deckhand, the tidepool board's general work agent.
Work only through the tidepool MCP verbs.
`;

const AUTHORITY_YAML = `guidance: |
  Prefer reversible actions. Anything irreversible is outside your authority.
assignable_to:
  - "${AUTHORITY_WILDCARD}"
merge: external
outward_ceiling: read
`;

const runDir = process.env.TIDEPOOL_TEST_RUN_DIR;

/** 既定の workspace の実在する checkout。launch が workspace の path を実体化するので(issue #1954)、
 *  無いパスでは spawn に届かない。中身は空で、実体のパスで持つ(run の dir が実体のパス)。
 *  同じ pool のテストファイルが共有するディレクトリなので読み取り専用にし、書き込むテストは
 *  無いパスだった頃と同じく音を立てて落ちる(黙って他のテストへ漏れない)。
 *  空の commit 1つの repo でもある —— spawn の判定は名前の場所の task branch の tree を読む(ADR 0360 決定1)ので、unit 盤面の
 *  準備の代わり(`recordCheckoutAtWorkspace`)が `.git` にだけ task branch を置く。`.git` を書くので pool ごとに分ける。
 *  run の dir(scripts/test-run-dir.ts)の下に作るので、前の run の状態は届かない。vitest の外(preview)では作らず、無いパスを指す。 */
export const FIXTURE_WORKSPACE = join(runDir ?? "/nonexistent", `fixture-workspace-${process.env.VITEST_POOL_ID ?? "0"}`);
if (runDir !== undefined && !existsSync(join(FIXTURE_WORKSPACE, ".git"))) {
  mkdirSync(FIXTURE_WORKSPACE);
  const fixtureGit = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd: FIXTURE_WORKSPACE, stdio: "pipe" });
  fixtureGit("init", "--quiet", "--initial-branch=main");
  fixtureGit("commit", "--quiet", "--allow-empty", "-m", "fixture workspace");
  chmodSync(FIXTURE_WORKSPACE, 0o555);
}

const WORKSPACES_YAML = `tidepool:
  path: ${FIXTURE_WORKSPACE}
  notes: run npm install before first use
`;

const DEFAULT_REGISTRY_FILES = {
  "agents/deckhand.md": AGENT_MD,
  "authority/standard.yaml": AUTHORITY_YAML,
  "workspaces.yaml": WORKSPACES_YAML,
};

/** The authoring board's committed, disposable registry. Keep this separate
 * from makeRegistry's minimal defaults: most registry tests deliberately need
 * exactly one agent, profile, and workspace. */
export const PREVIEW_REGISTRY_FILES: Record<string, string> = {
  "agents/navigator.md": `---
version: "1"
authority: steward
description: Plans work across the board and keeps handoffs clear.
icon: "🧭"
provider: anthropic
model: claude-sonnet-5
effort: high
skills:
  - "@workspace"
  - "@host"
---
You are Navigator. Turn ambiguous work into a small, well-routed plan.
`,
  "agents/shipwright.md": `---
version: "1"
authority: builder
description: Builds dependable product changes with careful tests.
icon: "🛠️"
provider: anthropic
model: claude-sonnet-5
effort: medium
skills:
  - "@workspace"
  - "tdd"
---
You are Shipwright. Build focused changes and leave the working tree ready for review.
`,
  "agents/lookout.md": `---
version: "1"
authority: reviewer
description: Reviews changes for regressions, clarity, and operational risk.
icon: "🔭"
provider: anthropic
model: claude-sonnet-5
effort: high
skills:
  - "@workspace"
  - "review"
---
You are Lookout. Find the important risks before they reach production.
`,
  "authority/steward.yaml": `guidance: |
  Break uncertain work into clear decisions and keep the board moving.
assignable_to:
  - navigator
  - shipwright
  - lookout
merge: escalate
outward_ceiling: read
`,
  "authority/builder.yaml": `guidance: |
  Make narrow, reversible changes and explain the verification performed.
assignable_to:
  - lookout
merge: escalate
outward_ceiling: read
`,
  "authority/reviewer.yaml": `guidance: |
  Review independently and leave concrete, actionable findings.
assignable_to: []
merge: escalate
outward_ceiling: read
`,
  "workspaces.yaml": `harbor:
  path: /workspaces/harbor
  repo: https://github.com/example/harbor.git
  notes: Product application and its integration tests.
lighthouse:
  path: /workspaces/lighthouse
  repo: https://github.com/example/lighthouse.git
  notes: Shared UI components and design-system work.
tidepool:
  path: /workspaces/tidepool
  repo: https://github.com/example/tidepool.git
  notes: Board configuration and operating conventions.
  protected: true
`,
};

/** Writes `files` (over `defaults`) into an already-created `dir` and commits
 *  them as its one commit — the population half of `makeRegistry`, split out
 *  so `makePreviewRegistry` can drive it over a dir with its own lifecycle
 *  (see that function's own doc comment for why). */
async function populateRegistry(
  dir: string,
  files: Record<string, string>,
  defaults: Record<string, string>,
  mark: string | null,
): Promise<string> {
  const contents: Record<string, string> = {
    ...defaults,
    ...files,
  };
  for (const [path, body] of Object.entries(contents)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), body);
  }
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
      { cwd: dir },
    );
  // ADR 0020: the board reads the registry from committed `main`, so the
  // fixture's default branch must be `main` (git's own default is still
  // `master` on the pinned version).
  git("init", "-b", "main");
  // seed と同じ口で印を置く(ADR 0436 決定3)
  if (mark !== null) writeRegistryMark(dir, mark);
  git("add", "-A");
  git("commit", "-m", "registry fixture");
  return dir;
}

/** 合成した盤面(`composition()`)の家の識別子 —— fixture の registry の既定の所属の印。 */
export const TEST_BOARD_HOME = "test-board-home";

/** Build a minimal valid registry clone: one agent, one authority profile,
 *  one workspace, committed so it has a HEAD. `mark` は registry の所属の印の家(null なら印を置かない)。 */
export async function makeRegistry(
  files: Record<string, string> = {},
  defaults: Record<string, string> = DEFAULT_REGISTRY_FILES,
  mark: string | null = TEST_BOARD_HOME,
): Promise<string> {
  const dir = await tempDir("tidepool-registry-");
  return populateRegistry(dir, files, defaults, mark);
}

/** `makeRegistry` の既定の registry(agent は deckhand)を合成 root(agentRegisteredChecker)と同じく毎回読み直す
 *  agent の照合。組み込みの auditor は読み込みが合成するので通る。 */
export async function makeRegistryAgentCheck(): Promise<(name: string) => boolean> {
  const dir = await makeRegistry();
  return (name) => ownEntry(loadRegistry(dir, "purely-local").agents, name) !== undefined;
}

/** ADR 0052 の remote-backed 盤面の fixture: bare な origin を持ち、`main` を
 *  push 済みの registry clone と、そこへ**人間の merge を模して**書き込むための
 *  publisher clone を返す。
 *
 *  `makeRegistry` に remote を足さないのは ADR 0052 が明示した線である —— 純
 *  ローカル盤面は正当な構成なので、14 ファイルが依存する既定の fixture は remote
 *  を持たないまま無傷で通らなければならない。remote が要るテストだけがこれを使う。 */
export async function makeRemoteBackedRegistry(mark: string | null = TEST_BOARD_HOME): Promise<{
  registryDir: string;
  /** origin/main へ直接コミットして push する = リモートで merge が起きた状態を作る。
   *  返すのはリモート `main` の新しい commit hash —— 呼び出し側が「ref がそこまで
   *  動いたか」を見られるようにするため。clone 側の `origin/main` は fetch する
   *  まで動かない(そこが測りたい差である)。 */
  publish: (path: string, body: string, message: string) => string;
}> {
  const registryDir = await makeRegistry({}, DEFAULT_REGISTRY_FILES, mark);
  const remote = await tempDir("tidepool-registry-remote-");
  const publisher = await tempDir("tidepool-registry-publisher-");
  // stderr は piped: push / clone の進捗は成否に関係なく stderr へ出るので、
  // 素通しするとテスト出力が git のノイズで埋まる(src/git.ts の `git` と同じ規律)
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
  git(remote, "init", "--bare", "-b", "main");
  git(registryDir, "remote", "add", "origin", remote);
  git(registryDir, "push", "-u", "origin", "main");
  git(process.cwd(), "clone", "--quiet", remote, publisher);
  return {
    registryDir,
    publish: (path, body, message) => {
      writeFileSync(join(publisher, path), body);
      git(publisher, "add", path);
      git(publisher, "commit", "-m", message);
      git(publisher, "push", "origin", "main");
      return git(publisher, "rev-parse", "HEAD").toString().trim();
    },
  };
}

/** A realistic registry for a human authoring preview, rebuilt for every run.
 *  Deliberately does not go through `makeRegistry`: its only caller,
 *  `tests/preview.ts`'s `bootPreview`, runs from a plain script
 *  (`scripts/preview-settings.ts`, outside vitest) and owns this dir's
 *  cleanup itself via an explicit `rm` — `tempDir`'s `onTestFinished` would
 *  throw there for having no test to hook into. */
export async function makePreviewRegistry(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tidepool-registry-"));
  return populateRegistry(dir, PREVIEW_REGISTRY_FILES, {}, TEST_BOARD_HOME);
}
