import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseDocument } from "yaml";
import { BelongingMarkMismatchError, claimBelongingMark, readBelongingMark } from "../src/belonging-mark.js";
import { openDb } from "../src/db.js";
import { NoOwnGitDirError, ShallowRepositoryError } from "../src/pickup-predicates.js";
import { InvalidWorkspaceNameError, loadRegistry } from "../src/registry.js";
import { registryDoorRefusalOf } from "../src/registry-door-refusal.js";
import { commitToRegistry, RegistryFetchFailedError, RegistryPushFailedError } from "../src/registry-write.js";
import { RepoAccessMissingError, RepoCredentialError } from "../src/repo-access.js";
import { announceHeadRepo } from "../src/workspace.js";
import {
  BoardNamedProtectedBranchError,
  BoardStateOverlapError,
  CloneDefaultBranchError,
  createWorkspace,
  LeftoverWorkspaceStateError,
  LiveCheckoutSignalsError,
  NotAGitRepositoryError,
  OrphanCheckoutMismatchError,
  RelativeClonePathError,
} from "../src/workspace-create.js";
import { FakeClock, FakeGitHubClient } from "./fakes.js";
import { startGitHttpRemote, startRecordingHttpRemote } from "./git-http-remote.js";
import { leaveBaseline, makeWorkspace, shimGit } from "./harness.js";
import { commitWorkspaceDeletion, makeRegistry, makeRemoteBackedRegistry, registryCloneOverlap, registryFixedPoints, rejectRegistryPushes, setWorkspaceEntry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

vi.mock("../src/github-auth.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/github-auth.js")>(),
  GIT_NETWORK_TIMEOUT_MS: 1000,
}));

it("clone が無音なら中断し、宛先を残さない(ADR 0334)", async () => {
  const registryDir = await makeMainRegistry();
  const deps = await makeDeps(registryDir);
  const remote = await tempDir("tidepool-clone-stall-");
  git(remote, "init", "--bare", "-b", "main");
  const repo = await startGitHttpRemote(remote, "stall-info");

  await expect(createWorkspace({ mode: "clone", name: "lagoon", repo }, deps)).rejects.toThrow(
    "`git clone` stalled: no bytes for 1 s (in " + join(deps.workspacesBaseDir, "lagoon") + ")",
  );
  expect(existsSync(join(deps.workspacesBaseDir, "lagoon"))).toBe(false);
}, 15_000);

it("registry の push が無音なら RegistryPushFailedError に中断理由を包む(ADR 0334)", async () => {
  const { registryDir } = await makeRemoteBackedRegistry();
  const remote = git(registryDir, "remote", "get-url", "origin");
  const repo = await startGitHttpRemote(remote, "stall-push");
  git(registryDir, "remote", "set-url", "origin", repo);
  let failure: unknown;
  try {
    commitToRegistry(
      { dir: registryDir, mode: "remote-backed", homeId: TEST_BOARD_HOME },
      undefined,
      (dir) => writeFileSync(join(dir, "notes.txt"), "registry write"),
      "write registry notes",
    );
  } catch (err) {
    failure = err;
  }
  expect(failure).toBeInstanceOf(RegistryPushFailedError);
  expect(failure).toHaveProperty("message", expect.stringContaining("`git push` stalled: no bytes for 1 s"));
}, 15_000);

// ADR 0052 Status 追記(#2827): 盤面所有の repo からの push は registry clone の写しを動かさない —— 写しは push の成功を見て盤面が書く
it("registry の push が拒まれれば写し origin/main は動かず、通れば着地した commit を指す", async () => {
  const { registryDir } = await makeRemoteBackedRegistry();
  const registry = { dir: registryDir, mode: "remote-backed" as const, homeId: TEST_BOARD_HOME };
  const remote = git(registryDir, "config", "remote.origin.url");
  const before = git(registryDir, "rev-parse", "refs/remotes/origin/main");
  rejectRegistryPushes(registryDir);
  const write = (body: string) => commitToRegistry(registry, undefined, (dir) => writeFileSync(join(dir, "notes.txt"), body), body);

  expect(() => write("rejected")).toThrow(RegistryPushFailedError);
  const rejected = git(registryDir, "rev-parse", "refs/remotes/origin/main");
  writeFileSync(join(remote, "hooks", "pre-receive"), "#!/bin/sh\nexit 0\n");
  const landed = write("landed");

  expect({ rejected, copy: git(registryDir, "rev-parse", "refs/remotes/origin/main"), remote: git(remote, "rev-parse", "main") }).toEqual({
    rejected: before,
    copy: landed,
    remote: landed,
  });
});

it("健全な遅い clone は stall の間隔より長く転送しても完走する(ADR 0334)", async () => {
  const registryDir = await makeMainRegistry();
  const deps = await makeDeps(registryDir);
  const upstream = await makeUpstream();
  await writeFile(join(upstream, "payload.bin"), randomBytes(160_000));
  commitAll(upstream, "bulk transfer");
  const remote = join(await tempDir("tidepool-slow-clone-"), "remote.git");
  git(upstream, "clone", "--bare", ".", remote);
  const repo = await startGitHttpRemote(remote, "slow-clone");

  const started = performance.now();
  const path = await createWorkspace({ mode: "clone", name: "lagoon", repo }, deps);

  expect(performance.now() - started).toBeGreaterThan(1000);
  expect(git(path, "rev-parse", "HEAD")).toBe(git(upstream, "rev-parse", "HEAD"));
  expect(git(path, "fsck", "--no-progress")).toBe("");
  expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toEqual({ repo });
}, 15_000);

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] })
    .toString()
    .trim();
}

/** registry クローンのブランチ名をホストの init.defaultBranch 設定に依存させ
 *  ない — ADR 0020 の「main はコード定数」に合わせ、fixture を main に正規化。 */
async function makeMainRegistry(): Promise<string> {
  const dir = await makeRegistry();
  git(dir, "branch", "-M", "main");
  return dir;
}

/** fixture の commit — ホストの user.name / user.email に依存させない。 */
function commitAll(dir: string, message: string): void {
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", message);
}

function commitEmpty(dir: string): void {
  git(dir, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "empty");
}

/** clone 元の実 git リポジトリ(ローカルパス = clone 可能な URL)。 */
async function makeUpstream(defaultBranch = "main"): Promise<string> {
  const dir = await tempDir("tidepool-upstream-");
  git(dir, "init", "-b", defaultBranch);
  await writeFile(join(dir, "readme.md"), "upstream fixture");
  commitAll(dir, "initial commit");
  return dir;
}

/** register モードが登録する「ホスト上に既にある checkout」— origin を持つ実クローン。 */
async function makeExistingCheckout(upstream: string): Promise<string> {
  const parent = await tempDir("tidepool-existing-");
  const dir = join(parent, "checkout");
  git(parent, "clone", "--quiet", upstream, dir);
  return dir;
}

/** register モードの対象 — git リポジトリだが origin を持たない、ローカルのみの
 *  checkout(ADR 0066 決定7 の門をくぐれる最小の fixture)。 */
async function makeLocalOnlyCheckout(): Promise<string> {
  const dir = await tempDir("tidepool-local-only-");
  git(dir, "init", "-b", "main");
  return dir;
}

/** 実 clone をネットワークへ出さずに「規約どおりの場所に要求 repo の孤児が居る」
 *  状態を作る: ローカル upstream から clone して origin だけ要求 URL に差し替える
 *  (ADR 0087 決定5 の流用条件を満たす最小の形)。 */
function placeMatchingOrphan(baseDir: string, name: string, upstream: string, repo: string): void {
  const dir = join(baseDir, name);
  git(baseDir, "clone", "--quiet", upstream, dir);
  git(dir, "remote", "set-url", "origin", repo);
}

async function makeDeps(registryDir: string) {
  return {
    registry: { dir: registryDir, mode: "purely-local" as const, homeId: TEST_BOARD_HOME },
    workspacesBaseDir: await tempDir("tidepool-ws-base-"),
    github: new FakeGitHubClient(),
    db: openDb(":memory:"),
    clock: new FakeClock(),
  };
}

describe("createWorkspace: 新規作成モード(issue #57 / ADR 0066)", () => {
  it("GitHub を1度も呼ばずに workspace を作り、repo を書かない", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);

    const path = await createWorkspace({ mode: "create", name: "lagoon" }, deps);

    expect(deps.github.repoAccessCalls).toBe(0);
    // ADR 0082 決定1: 規約導出モードの着地先は、決めた側へ返って初めて読める
    expect(path).toBe(join(deps.workspacesBaseDir, "lagoon"));
    expect(existsSync(join(deps.workspacesBaseDir, "lagoon"))).toBe(true);
    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toEqual({});
  });

  it("初期ブランチは main — ホストの init.defaultBranch に依存しない", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    // ホストの init.defaultBranch を master に振っておく —— -b main が実装から
    // 抜けても既定が main のホストでは緑のままなので、判別力を持たせるには
    // 既定を master 側にずらして確かめる必要がある
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "init.defaultbranch");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "master");
    try {
      await createWorkspace({ mode: "create", name: "lagoon" }, deps);
    } finally {
      vi.unstubAllEnvs();
    }

    const checkoutDir = join(deps.workspacesBaseDir, "lagoon");
    expect(git(checkoutDir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    // 空リポジトリには main が存在しない(pickup がタスクブランチの fork 元を引けずに落ちる)
    // ので、初期コミットが実在することも押さえる
    expect(git(checkoutDir, "rev-list", "--count", "HEAD")).toBe("1");
    expect(existsSync(join(checkoutDir, "README.md"))).toBe(false);
    expect(git(checkoutDir, "show", "--format=", "--stat")).toBe("");
  });

  it("GitHub 身元が無い盤面(deps.github 不在)でも create が通る", async () => {
    const registryDir = await makeMainRegistry();
    const { github: _github, ...deps } = await makeDeps(registryDir);

    await createWorkspace({ mode: "create", name: "lagoon" }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toEqual({});
  });

  it("notes と protected は作成フォームからエントリへそのまま載る(protected を付けるのは安全方向なので確認なし)", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);

    await createWorkspace(
      { mode: "create", name: "lagoon", notes: "run npm install", protected: true },
      deps,
    );

    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toEqual({
      notes: "run npm install",
      protected: true,
    });
  });

  it("リトライは冪等: 規約どおりの場所に既に checkout があれば(前回 registry コミット直前で失敗した孤児)、済んだ手順として流用して登録まで進む", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    // 前回の孤児を模す: 規約どおりの場所に手作業で init と初期 commit まで済み
    git(deps.workspacesBaseDir, "init", "-b", "main", "lagoon");
    commitEmpty(join(deps.workspacesBaseDir, "lagoon"));

    await createWorkspace({ mode: "create", name: "lagoon" }, deps);

    expect(deps.github.repoAccessCalls).toBe(0);
    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toEqual({});
  });
});

describe("createWorkspace: register モード(issue #57)", () => {
  it("明示 path のエントリが workspaces.yaml に加わり、Tidepool 名義で registry にコミットされる", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const path = await makeLocalOnlyCheckout();

    await createWorkspace({ mode: "register", name: "sandbox", path }, deps);

    const registry = loadRegistry(registryDir, "purely-local");
    expect(registry.workspaces.sandbox).toEqual({ path });
    // 手編集(帯域外)ではなくコミット済み — ADR 0020 の読み取り規律と両立する。
    // registryDir 自身の working tree は checkout ではなく着地先の ref だけを見る
    // (ADR 0052 決定6: clone の working tree は正本ではないので触れない)
    expect(git(registryDir, "log", "-1", "--format=%an")).toBe("tidepool");
  });

  // ADR 0052 決定3 / issue #211: `repo` は機械が読むフィールドへ昇格した ——
  // 「この workspace はリモートの正本を持つ」の宣言である。register モードは今日
  // `{ path }` しか書かないので、盤面が checkout の origin URL を読んで焼く。
  // 焼かなければ、既存 checkout として登録された remote 付き workspace は
  // purely-local と宣言され続け、merge 済みの成果が見えない地点からタスクが始まる。
  it("origin を持つ既存 checkout の登録では、その URL が repo として焼かれる", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const upstream = await makeUpstream();
    const checkout = await makeExistingCheckout(upstream);

    await createWorkspace({ mode: "register", name: "sandbox", path: checkout }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox).toEqual({
      path: checkout,
      repo: upstream,
    });
  });

  // ADR 0406 決定2: origin の観測が資格情報を持てば宣言にしない —— 直すのは checkout の origin
  it("資格情報を持つ origin の checkout の登録は、origin の直し方を言って拒否され、文に秘密を出さず、コミットを積まない", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const checkout = await makeLocalOnlyCheckout();
    git(checkout, "remote", "add", "origin", "https://user:ghp_secret@git.example.com/acme/sandbox.git");
    const before = git(registryDir, "rev-parse", "HEAD");

    const err = (await createWorkspace({ mode: "register", name: "sandbox", path: checkout }, deps).catch((e: unknown) => e)) as Error;

    expect(err).toBeInstanceOf(RepoCredentialError);
    expect(err.message).toContain(
      `In ${checkout}, run \`git remote set-url origin https://git.example.com/acme/sandbox.git\`, or remove the \`url.*.insteadOf\` rule in its git config that adds the credential`,
    );
    expect(err.message).not.toContain("ghp_secret");
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });

  // 逆向き。remote を持たない checkout に `repo` を書けば、その宣言と実態のずれが
  // pickup で quarantine に落ちる —— 登録がその状態を自分で作ってはならない。
  it("origin を持たない既存 checkout の登録では repo を書かない", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const checkout = await makeLocalOnlyCheckout();

    await createWorkspace({ mode: "register", name: "sandbox", path: checkout }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox).toEqual({ path: checkout });
  });

  // ADR 0066 決定7: `repo` は登録の瞬間の観測(ADR 0052 決定3)であり、対象が
  // git リポジトリでなければ観測できない。旧挙動(origin なしとして repo を
  // 書かず通す)は撤回 — 観測に基づかない既定値を書いていた。
  it("git リポジトリでないパスの登録は拒否され、コミットを積まない", async () => {
    const registryDir = await makeMainRegistry();
    const before = git(registryDir, "rev-parse", "HEAD");
    const deps = await makeDeps(registryDir);
    const notAGitRepo = await tempDir("tidepool-not-a-repo-");

    await expect(
      createWorkspace({ mode: "register", name: "sandbox", path: notAGitRepo }, deps),
    ).rejects.toThrow(NotAGitRepositoryError);
    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox).toBeUndefined();
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });

  // ADR 0411 決定5: task の checkout は branch の閉包を全部持つ複製 —— shallow な checkout からは作れない
  it("shallow な checkout の登録は shallow であることと `git fetch --unshallow` を言って拒否され、コミットを積まない", async () => {
    const registryDir = await makeMainRegistry();
    const before = git(registryDir, "rev-parse", "HEAD");
    const deps = await makeDeps(registryDir);
    const upstream = (await makeWorkspace("register-shallow-upstream")).path;
    git(upstream, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "second");
    const checkout = join(await tempDir("tidepool-shallow-"), "checkout");
    git(upstream, "clone", "--quiet", "--depth", "1", `file://${upstream}`, checkout);

    const err = (await createWorkspace({ mode: "register", name: "sandbox", path: checkout, confirm: true }, deps).catch((e: unknown) => e)) as Error;

    expect(err).toBeInstanceOf(ShallowRepositoryError);
    expect(err.message).toContain("shallow");
    expect(err.message).toContain("git fetch --unshallow");
    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox).toBeUndefined();
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });

  // ADR 0146: linked worktree・submodule(`.git` がファイル)は同意しても動かないので、
  // #383 の信号のように提示せず拒否する
  it("`.git` がファイルのパスの登録は理由つきで拒否され、コミットを積まない", async () => {
    const registryDir = await makeMainRegistry();
    const before = git(registryDir, "rev-parse", "HEAD");
    const deps = await makeDeps(registryDir);
    const checkout = await makeLocalOnlyCheckout();
    await rm(join(checkout, ".git"), { recursive: true });
    await writeFile(join(checkout, ".git"), "gitdir: /nowhere\n");

    await expect(
      createWorkspace({ mode: "register", name: "sandbox", path: checkout, confirm: true }, deps),
    ).rejects.toThrow("linked worktrees and submodules cannot be workspaces");
    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox).toBeUndefined();
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });

  // issue #1964: 部分ディレクトリは git が親 repo を見つけて通ってしまうが、git 操作は
  // 親 repo 全体に効く —— `.git` がファイルの形と同じく同意しても動かないので拒否する
  it("親 repo の部分ディレクトリの登録は、自分の `.git` を持たないという理由で拒否され、コミットを積まない", async () => {
    const registryDir = await makeMainRegistry();
    const before = git(registryDir, "rev-parse", "HEAD");
    const deps = await makeDeps(registryDir);
    const parent = await makeLocalOnlyCheckout();
    await mkdir(join(parent, "sub"));
    await writeFile(join(parent, "sub", "file.md"), "sub\n");
    commitAll(parent, "add sub");

    await expect(
      createWorkspace({ mode: "register", name: "sandbox", path: join(parent, "sub"), confirm: true }, deps),
    ).rejects.toThrow(NoOwnGitDirError);
    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox).toBeUndefined();
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });
});

/** 信号1だけを立てる: 作業ツリーに untracked のファイルが1つある。 */
async function dirtyCheckout(): Promise<string> {
  const dir = await makeLocalOnlyCheckout();
  await writeFile(join(dir, "wip.md"), "human's work in progress");
  return dir;
}

/** 信号2だけを立てる: gitignore される `.claude/settings.local.json`(だから
 *  `git status --porcelain` には現れない — この検査が独立に要る根拠)。 */
async function checkoutWithLocalSettings(): Promise<string> {
  const dir = await makeLocalOnlyCheckout();
  await mkdir(join(dir, ".claude"), { recursive: true });
  await writeFile(join(dir, ".claude", "settings.local.json"), "{}");
  await writeFile(join(dir, ".gitignore"), ".claude/settings.local.json\n");
  commitAll(dir, "ignore local settings");
  return dir;
}

/** 信号2だけを立てる: 先の無い `.claude/settings.local.json` の symlink —— 存在は link を辿らずに読む(#2935)。 */
async function checkoutWithDanglingLocalSettings(): Promise<string> {
  const dir = await makeLocalOnlyCheckout();
  await mkdir(join(dir, ".claude"), { recursive: true });
  symlinkSync("../dang.json", join(dir, ".claude", "settings.local.json"));
  await writeFile(join(dir, ".gitignore"), ".claude/settings.local.json\n");
  commitAll(dir, "ignore local settings");
  return dir;
}

/** 信号3だけを立てる: hooks を持つ **tracked** な `.claude/settings.json`。
 *  `claude_settings_hooks` は tracked のときだけ立つ(未追跡は `claude_settings_untracked`)ので
 *  commit まで進める(add どまりだと staged = 信号1 も一緒に立ってしまう)。 */
async function checkoutWithProjectHooks(): Promise<string> {
  const dir = await makeLocalOnlyCheckout();
  await mkdir(join(dir, ".claude"), { recursive: true });
  await writeFile(
    join(dir, ".claude", "settings.json"),
    JSON.stringify({ hooks: { PreToolUse: [] } }),
  );
  commitAll(dir, "project hooks");
  return dir;
}

/** `.claude/agents/` に tracked な `<name>.md` を1つ置く(commit まで進めて信号1 を立てない)。
 *  `setup` は commit 前の細工(symlink 等)で、信号の主題だけを変える。 */
function checkoutWithAgentsDir(setup: (dir: string) => void | Promise<void>): () => Promise<string> {
  return async () => {
    const dir = await makeLocalOnlyCheckout();
    await setup(dir);
    // 空 dir は git status に出ず、commit する物が無い
    if (git(dir, "status", "--porcelain") !== "") commitAll(dir, "agents");
    return dir;
  };
}

/** 信号4だけを立てる: gitignore される `.claude/settings.json`(issue #686)。
 *  中身は読まないので、床キーと hooks の両持ちでも壊れた JSON でも同じ信号になる。
 *  .gitignore は commit して信号1 を立てない。 */
function checkoutWithUntrackedSettings(content: string): () => Promise<string> {
  return async () => {
    const dir = await makeLocalOnlyCheckout();
    await mkdir(join(dir, ".claude"), { recursive: true });
    await writeFile(join(dir, ".claude", "settings.json"), content);
    await writeFile(join(dir, ".gitignore"), ".claude/settings.json\n");
    commitAll(dir, "ignore project settings");
    return dir;
  };
}

describe("createWorkspace: 生きた dev checkout の信号(issue #383)", () => {
  const cases: [string, () => Promise<string>, string][] = [
    ["uncommitted changes / untracked files", dirtyCheckout, "uncommitted_changes"],
    [".claude/settings.local.json の存在", checkoutWithLocalSettings, "claude_settings_local"],
    [".claude/settings.local.json の dangling な symlink", checkoutWithDanglingLocalSettings, "claude_settings_local"],
    [".claude/settings.json の hooks", checkoutWithProjectHooks, "claude_settings_hooks"],
    [
      "tracked な .claude/agents/<x>.md",
      checkoutWithAgentsDir(async (dir) => {
        await mkdir(join(dir, ".claude", "agents"), { recursive: true });
        await writeFile(join(dir, ".claude", "agents", "reviewer.md"), "# reviewer\n");
      }),
      "claude_subagents",
    ],
    [
      "gitignore された .claude/settings.json(床キーと hooks)",
      checkoutWithUntrackedSettings(
        JSON.stringify({ permissions: { allow: ["Bash"] }, hooks: { PreToolUse: [] } }),
      ),
      "claude_settings_untracked",
    ],
    [
      "gitignore された .claude/settings.json(壊れた JSON)",
      checkoutWithUntrackedSettings("{ not json"),
      "claude_settings_untracked",
    ],
  ];
  for (const [label, makeCheckout, code] of cases) {
    it(`${label} だけでも、confirm 無しの register は拒まれコミットを積まない`, async () => {
      const registryDir = await makeMainRegistry();
      const before = git(registryDir, "rev-parse", "HEAD");
      const deps = await makeDeps(registryDir);
      const path = await makeCheckout();

      await expect(
        createWorkspace({ mode: "register", name: "sandbox", path }, deps),
      ).rejects.toMatchObject({ name: "LiveCheckoutSignalsError", reasons: [code] });
      expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox).toBeUndefined();
      expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    });
  }

  // bare repo は `rev-parse --git-dir` を通ってここへ来る(NotAGitRepositoryError が
  // 拾わない)。`git status` は「作業ツリーの外」で落ちるので、素通しすると素の例外が
  // 呼び出し側の入力の問題を盤面の故障(502)に化けさせる。「読めなかった」は
  // 「きれい」ではないという線で、拒まずに信号として見せる。
  it("作業ツリーを持たないパス(bare repo)は例外ではなく信号として現れる", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const parent = await tempDir("tidepool-bare-");
    const path = join(parent, "bare.git");
    git(parent, "init", "--bare", path);

    await expect(
      createWorkspace({ mode: "register", name: "sandbox", path }, deps),
    ).rejects.toMatchObject({ name: "LiveCheckoutSignalsError", reasons: ["worktree_unreadable"] });
  });

  it.each(["local", "remote"])("%s の保護 ref の .claude が symlink なら、別ブランチにいても Claude の pickup 停止を提示し、同意すれば登録する", async (source) => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const recorded = await makeUpstream();
    symlinkSync("elsewhere", join(recorded, ".claude"));
    commitAll(recorded, "protected branch has a symlink");
    const path = source === "local" ? recorded : await makeExistingCheckout(recorded);
    git(path, "checkout", "-b", "dev", "main^");
    if (source === "remote") git(path, "branch", "-f", "main", "dev");
    const input = { mode: "register", name: "sandbox", path } as const;

    await expect(createWorkspace(input, deps)).rejects.toMatchObject({
      name: "LiveCheckoutSignalsError",
      reasons: ["claude_settings_unhideable"],
      cloneLanding: null,
      message: expect.stringContaining(
        "The protected branch has .claude as a symlink. Claude tasks in this workspace that inherit this shape will stop at pickup.",
      ),
    });
    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox).toBeUndefined();

    await createWorkspace({ ...input, confirm: true }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox).toEqual(
      source === "local" ? { path } : { path, repo: recorded },
    );
  });

  it("保護ブランチの .claude が通常の dir なら、作業ツリーだけの symlink は Claude の信号にならない", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const path = await makeUpstream();
    await mkdir(join(path, ".claude"));
    await writeFile(join(path, ".claude", "settings.json"), "{}");
    commitAll(path, "protected branch has a settings directory");
    const input = { mode: "register", name: "sandbox", path } as const;

    await expect(createWorkspace({ ...input, name: "clean" }, deps)).resolves.toBe(path);

    git(path, "checkout", "-b", "dev");
    await rm(join(path, ".claude"), { recursive: true });
    commitAll(path, "dev branch removes the settings directory");
    symlinkSync("elsewhere", join(path, ".claude"));

    await expect(createWorkspace(input, deps)).rejects.toMatchObject({
      name: "LiveCheckoutSignalsError",
      reasons: ["uncommitted_changes"],
    });
  });

  it("保護ブランチが読めなくても、作業ツリーが clean な別ブランチなら登録できる", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const path = await makeUpstream();
    git(path, "checkout", "-b", "dev");
    const missingObject = "1".repeat(git(path, "rev-parse", "HEAD").length);
    await writeFile(join(path, ".git", "refs", "heads", "main"), missingObject + "\n");

    await expect(createWorkspace({ mode: "register", name: "sandbox", path }, deps)).resolves.toBe(path);
    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox).toEqual({ path });
  });

  // 既に規約どおりの場所にある checkout を register で拾った場合、clone 入口の
  // 「代わりにこちらへ」は自分自身を指してしまう —— 提案になっていないので出さない。
  it("登録先が既に規約由来の着地先そのものなら、clone 入口の提案は出ない", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const upstream = await makeUpstream();
    const path = join(deps.workspacesBaseDir, "sandbox");
    git(deps.workspacesBaseDir, "clone", "--quiet", upstream, path);
    await writeFile(join(path, "wip.md"), "human's work in progress");

    const err = await createWorkspace({ mode: "register", name: "sandbox", path }, deps).catch(
      (e: unknown) => e,
    );

    expect((err as LiveCheckoutSignalsError).cloneLanding).toBeNull();
  });

  // 信号は hooks の有無だけを見る(ADR 0346 決定3)。hooks の無い tracked な settings は隠されるだけなので門は黙って通す。
  it.each([
    ["床キーだけ", JSON.stringify({ permissions: { allow: ["Bash"] } })],
    ["壊れた JSON", "{ not json"],
    ["object でない値", "null"],
  ])("tracked な .claude/settings.json の%sは信号にならず、confirm 無しで登録される", async (_, content) => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const path = await makeLocalOnlyCheckout();
    await mkdir(join(path, ".claude"), { recursive: true });
    await writeFile(join(path, ".claude", "settings.json"), content);
    commitAll(path, "settings without hooks");

    await createWorkspace({ mode: "register", name: "sandbox", path }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox).toEqual({ path });
  });

  // ADR 0354 決定3: claude_subagents は `.claude/agents` が実ディレクトリで、直下に通常ファイルの *.md があるときだけ。
  // 0-byte の shadow file(ADR 0069)・link・空 dir・*.md でない物・*.md の link は立たない
  it.each<[string, (dir: string) => void | Promise<void>]>([
    ["0-byte の .claude/agents ファイル", async (dir) => {
      await mkdir(join(dir, ".claude"), { recursive: true });
      await writeFile(join(dir, ".claude", "agents"), "");
    }],
    [".claude/agents が .md を含むディレクトリへの symlink", async (dir) => {
      const target = join(dir, "elsewhere");
      await mkdir(target, { recursive: true });
      await writeFile(join(target, "reviewer.md"), "# reviewer\n");
      await mkdir(join(dir, ".claude"), { recursive: true });
      symlinkSync(target, join(dir, ".claude", "agents"));
    }],
    [".claude/agents が空のディレクトリ", async (dir) => {
      await mkdir(join(dir, ".claude", "agents"), { recursive: true });
    }],
    ["*.md でないファイルだけ", async (dir) => {
      await mkdir(join(dir, ".claude", "agents"), { recursive: true });
      await writeFile(join(dir, ".claude", "agents", "notes.txt"), "x");
    }],
    ["*.md が symlink", async (dir) => {
      await mkdir(join(dir, ".claude", "agents"), { recursive: true });
      await writeFile(join(dir, "real.md"), "# real\n");
      symlinkSync("../../real.md", join(dir, ".claude", "agents", "reviewer.md"));
    }],
    ["*.md が下位ディレクトリにだけある", async (dir) => {
      await mkdir(join(dir, ".claude", "agents", "nested"), { recursive: true });
      await writeFile(join(dir, ".claude", "agents", "nested", "reviewer.md"), "# reviewer\n");
    }],
  ])("%s は claude_subagents にならず、confirm 無しで登録される", async (_, setup) => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const path = await checkoutWithAgentsDir(setup)();

    await createWorkspace({ mode: "register", name: "sandbox", path }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox).toEqual({ path });
  });

  // ADR 0346 決定3: 信号は hooks の有無だけを見る —— 門は拒まず提示するので、床キーと両持ちでも立てる
  it("tracked な .claude/settings.json の床キーと hooks は claude_settings_hooks を立てる", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const path = await makeLocalOnlyCheckout();
    await mkdir(join(path, ".claude"), { recursive: true });
    await writeFile(
      join(path, ".claude", "settings.json"),
      JSON.stringify({ permissions: { allow: ["Bash"] }, hooks: { PreToolUse: [] } }),
    );
    commitAll(path, "floor key and hooks");

    await expect(
      createWorkspace({ mode: "register", name: "sandbox", path }, deps),
    ).rejects.toMatchObject({ name: "LiveCheckoutSignalsError", reasons: ["claude_settings_hooks"] });
  });

  // #2935: hooks は通常ファイルのときだけ読む —— FIFO を指す link を開くと門が event loop ごと止まり、vitest の timeout は
  // 発火しない。門は子 process で上限つきで走らせ、止まれば kill されて落ちる
  it("tracked な .claude/settings.json が FIFO を指す symlink なら、門は先を開かずに返り、信号にならない", async () => {
    const registryDir = await makeMainRegistry();
    const workspacesBaseDir = await tempDir("tidepool-ws-base-");
    const fifo = join(await tempDir("tidepool-fifo-"), "settings.fifo");
    execFileSync("mkfifo", [fifo]);
    const path = await makeLocalOnlyCheckout();
    await mkdir(join(path, ".claude"), { recursive: true });
    symlinkSync(fifo, join(path, ".claude", "settings.json"));
    commitAll(path, "settings link");

    const module = (rel: string) => JSON.stringify(new URL(rel, import.meta.url).href);
    const child = spawnSync(
      process.execPath,
      [
        "--import", "tsx", "--input-type=module", "-e",
        `const { createWorkspace } = await import(${module("../src/workspace-create.ts")});
         const { openDb } = await import(${module("../src/db.ts")});
         const { FakeClock } = await import(${module("./fakes.ts")});
         await createWorkspace({ mode: "register", name: "sandbox", path: ${JSON.stringify(path)} },
           { registry: { dir: ${JSON.stringify(registryDir)}, mode: "purely-local", homeId: ${JSON.stringify(TEST_BOARD_HOME)} }, workspacesBaseDir: ${JSON.stringify(workspacesBaseDir)}, db: openDb(":memory:"), clock: new FakeClock() });`,
      ],
      { timeout: 5000, encoding: "utf8" },
    );

    expect({ signal: child.signal, status: child.status }, child.stderr).toEqual({ signal: null, status: 0 });
    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox).toEqual({ path });
  });

  it("confirm: true の再送は従来どおり登録する — エントリに confirm は残らない", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const path = await dirtyCheckout();

    await createWorkspace({ mode: "register", name: "sandbox", path, confirm: true }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox).toEqual({ path });
  });

  // 拒否ではなく提示: origin があるなら clone 入口の着地先を決定の瞬間に名指しする
  // (ADR 0082)。
  it("origin を持つ checkout では、規約由来の clone 着地先が提案に載る", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const upstream = await makeUpstream();
    const path = await makeExistingCheckout(upstream);
    await writeFile(join(path, "wip.md"), "human's work in progress");

    const err = await createWorkspace({ mode: "register", name: "sandbox", path }, deps).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(LiveCheckoutSignalsError);
    expect((err as LiveCheckoutSignalsError).cloneLanding).toBe(
      join(deps.workspacesBaseDir, "sandbox"),
    );
    expect((err as LiveCheckoutSignalsError).message).toContain(
      join(deps.workspacesBaseDir, "sandbox"),
    );
    // ADR 0356 決定7: worker には commit されたものだけが届く(旧: 盤面が最初の pickup から ignored を消すと告げた)
    expect((err as LiveCheckoutSignalsError).message).toContain(
      "Workers receive only committed content: ignored files in this checkout (such as .claude/settings.local.json, .env, and node_modules) do not reach them.",
    );
    expect((err as LiveCheckoutSignalsError).message).not.toContain("deletes ignored files");
  });

  // purely-local には代替の入口が無い(コピーは ADR 0052/0053 でこの issue が
  // 退けている)ので、提案そのものを出さない。
  it("origin を持たない checkout では clone 入口の提案が無い", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const path = await dirtyCheckout();

    const err = await createWorkspace({ mode: "register", name: "sandbox", path }, deps).catch(
      (e: unknown) => e,
    );

    expect((err as LiveCheckoutSignalsError).cloneLanding).toBeNull();
    expect((err as LiveCheckoutSignalsError).message).not.toContain("clone entrance");
  });
});

describe("createWorkspace: clone モード(issue #57)", () => {
  it("リポジトリが <workspacesBaseDir>/<name> に clone され、path なし・repo ありのエントリが登録される(ADR 0018)", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const upstream = await makeUpstream();

    const cloneDir = await createWorkspace({ mode: "clone", name: "lagoon", repo: upstream }, deps);

    expect(cloneDir).toBe(join(deps.workspacesBaseDir, "lagoon"));
    expect(git(cloneDir, "rev-parse", "HEAD")).toBe(git(upstream, "rev-parse", "HEAD"));
    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toEqual({ repo: upstream });
  });

  it("default branch が main 以外なら branch: に自動記録される — 最初の pickup が quarantine で死なない(issue #27 統合)", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const upstream = await makeUpstream("trunk");

    await createWorkspace({ mode: "clone", name: "lagoon", repo: upstream }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toEqual({
      repo: upstream,
      branch: "trunk",
    });
  });

  // spec #3273 pin A18: 作業台で盤面が引き直す `refs/heads/board/*` と重なる保護ブランチは登録しない
  it.each(["board", "board/main"])("default branch が %s なら拒否し、registry に何も書かず clone も残さない", async (defaultBranch) => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const upstream = await makeUpstream(defaultBranch);

    await expect(createWorkspace({ mode: "clone", name: "lagoon", repo: upstream }, deps)).rejects.toThrow(BoardNamedProtectedBranchError);

    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toBeUndefined();
    // 自分が作った clone は残さない —— 残すと同じ名前の登録が孤児を流用して拒まれ続ける
    expect(existsSync(join(deps.workspacesBaseDir, "lagoon"))).toBe(false);
  });

  it("仲介が token を出せない repo は clone を撃たずに拒否し、install の案内を message に載せる(ADR 0093 決定8)", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    deps.github.scriptUnreachable("sinano1107/tidepool");

    const err = await createWorkspace(
      { mode: "clone", name: "lagoon", repo: "https://github.com/sinano1107/tidepool" },
      deps,
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(RepoAccessMissingError);
    expect((err as Error).message).toContain("sinano1107/tidepool");
    expect((err as Error).message).toContain("/installations/new");
    expect((err as Error).message).toContain("HTTP 404: repo_unreachable");
    // 門は clone の**前**にある — 拒否は checkout を1つも残さない
    expect(existsSync(join(deps.workspacesBaseDir, "lagoon"))).toBe(false);
    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toBeUndefined();
  });

  // ADR 0406 決定2: 入力の判定は最初の副作用(到達性の probe・clone)の手前
  it("資格情報を持つ repo は probe も clone も撃たずに拒否され、文に秘密を出さず、何も残さない", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    deps.github.scriptUnreachable("sinano1107/tidepool");
    const before = git(registryDir, "rev-parse", "HEAD");

    const err = (await createWorkspace(
      { mode: "clone", name: "lagoon", repo: "https://ghp_secret@github.com/sinano1107/tidepool" },
      deps,
    ).catch((e: unknown) => e)) as Error;

    expect(err).toBeInstanceOf(RepoCredentialError);
    expect(err.message).not.toContain("ghp_secret");
    expect(deps.github.repoAccessCalls).toBe(0);
    expect(existsSync(join(deps.workspacesBaseDir, "lagoon"))).toBe(false);
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });

  it("仲介が token を出せる repo は門を通って登録される", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const upstream = await makeUpstream();
    // 規約どおりの場所に前回の孤児が居る形を借りて、実 clone をネットワークへ
    // 出さずに門の先まで通す(冪等リトライは下のテストが単独で押さえている)。
    // origin は要求 repo に揃える —— 流用は要求と整合するときだけ(ADR 0087 決定5)
    placeMatchingOrphan(deps.workspacesBaseDir, "lagoon", upstream, "https://github.com/sinano1107/tidepool");

    await createWorkspace(
      { mode: "clone", name: "lagoon", repo: "https://github.com/sinano1107/tidepool" },
      deps,
    );

    expect(deps.github.repoAccessCalls).toBe(1);
    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toEqual({
      repo: "https://github.com/sinano1107/tidepool",
    });
  });

  it("非 GitHub の URL では probe が発火しない —— clone の入力欄は「anything git clone accepts」のまま", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const upstream = await makeUpstream();

    await createWorkspace({ mode: "clone", name: "lagoon", repo: upstream }, deps);

    expect(deps.github.repoAccessCalls).toBe(0);
  });

  it("盤面が GitHub 身元を持たない(deps.github 不在)なら probe を撃たず今日の挙動のまま", async () => {
    const registryDir = await makeMainRegistry();
    const { github: _github, ...deps } = await makeDeps(registryDir);
    // 規約どおりの場所に要求 repo の孤児を置いておけば、身元なしでもネットワークに出ずに通る
    const upstream = await makeUpstream();
    placeMatchingOrphan(deps.workspacesBaseDir, "lagoon", upstream, "https://github.com/sinano1107/tidepool");

    await createWorkspace(
      { mode: "clone", name: "lagoon", repo: "https://github.com/sinano1107/tidepool" },
      deps,
    );

    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toEqual({
      repo: "https://github.com/sinano1107/tidepool",
    });
  });

  it("リトライは冪等: 規約どおりの場所に既に clone がある(前回 registry コミット直前で失敗した孤児)なら、済んだ手順として流用して登録まで進む", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const upstream = await makeUpstream();
    git(deps.workspacesBaseDir, "clone", upstream, join(deps.workspacesBaseDir, "lagoon"));

    await createWorkspace({ mode: "clone", name: "lagoon", repo: upstream }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toEqual({ repo: upstream });
  });

  // 盤面の clone の origin は盤面が組んだ https(ADR 0339 決定4)なので、ssh 綴りの再送も同じ repo の孤児を流用する
  it("リトライの孤児は、要求と origin の両方が GitHub に解けるなら綴りが違っても repo key で同じと読んで流用する", async () => {
    const registryDir = await makeMainRegistry();
    const { github: _github, ...deps } = await makeDeps(registryDir);
    placeMatchingOrphan(deps.workspacesBaseDir, "lagoon", await makeUpstream(), "https://github.com/sinano1107/tidepool.git");

    await createWorkspace({ mode: "clone", name: "lagoon", repo: "git@github.com:sinano1107/tidepool.git" }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toEqual({ repo: "git@github.com:sinano1107/tidepool.git" });
  });

  // ADR 0339 決定4: 比べるのは insteadOf 適用前の origin の値 —— 盤面の網に出る git が読むのと同じ値
  it("リトライの孤児の origin は insteadOf を当てる前の値で比べ、孤児の checkout の insteadOf に読み替えられない", async () => {
    const registryDir = await makeMainRegistry();
    const { github: _github, ...deps } = await makeDeps(registryDir);
    const repo = "https://github.com/sinano1107/tidepool.git";
    placeMatchingOrphan(deps.workspacesBaseDir, "lagoon", await makeUpstream(), repo);
    git(join(deps.workspacesBaseDir, "lagoon"), "config", "url.https://github.com/someone/else.git.insteadOf", repo);

    await createWorkspace({ mode: "clone", name: "lagoon", repo }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toEqual({ repo });
  });

  // 盤面所有の HOME から撃つ clone は、無い宛先の親を自分で作ってしまう —— 置き場が無ければ撃たずに名指して止まる
  it("workspacesBaseDir が無ければ clone を撃たず、その在り処を名指して拒否する", async () => {
    const registryDir = await makeMainRegistry();
    const deps = { ...(await makeDeps(registryDir)), workspacesBaseDir: join(await tempDir("tidepool-ws-parent-"), "missing") };

    await expect(createWorkspace({ mode: "clone", name: "lagoon", repo: await makeUpstream() }, deps)).rejects.toThrow(
      `\`git clone\` cannot run: the directory ${deps.workspacesBaseDir} does not exist`,
    );
    expect(existsSync(deps.workspacesBaseDir)).toBe(false);
  });

  // ADR 0339 決定5: clone は盤面所有の HOME から撃つので、相対 path は workspacesBaseDir ではない場所に解ける
  it("非 GitHub の clone 入力が相対 path なら、clone を撃たずに絶対 path を求めて拒否する", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);

    await expect(createWorkspace({ mode: "clone", name: "lagoon", repo: "upstream-checkout" }, deps)).rejects.toThrow(
      RelativeClonePathError,
    );
    expect(existsSync(join(deps.workspacesBaseDir, "lagoon"))).toBe(false);
  });

  // ADR 0339 決定5 / #2828: clone の cwd は workspacesBaseDir でなく盤面所有の HOME —— 親 checkout の config は読まれない
  it("workspacesBaseDir の親に cookieFile と URL 付き extraHeader を持つ checkout があっても、clone は拒まれず Cookie も出ない", async () => {
    const registryDir = await makeMainRegistry();
    const upstream = await makeUpstream();
    const remote = join(await tempDir("tidepool-clone-src-"), "remote.git");
    git(upstream, "clone", "--quiet", "--bare", ".", remote);
    const reached = await startRecordingHttpRemote(remote);
    const parent = await tempDir("tidepool-parent-checkout-");
    git(parent, "init", "-b", "main");
    const cookies = join(parent, "cookies.txt");
    await writeFile(cookies, "127.0.0.1\tFALSE\t/\tFALSE\t0\tsession\tcookie-secret\n");
    git(parent, "config", "http.cookieFile", cookies);
    git(parent, "config", `http.${reached.url}.extraHeader`, "X-Leak: header-secret");
    const deps = { ...(await makeDeps(registryDir)), workspacesBaseDir: join(parent, "workspaces") };
    await mkdir(deps.workspacesBaseDir);

    const path = await createWorkspace({ mode: "clone", name: "lagoon", repo: reached.url }, deps);

    expect({
      head: git(path, "rev-parse", "HEAD"),
      leaked: reached.requests().filter((r) => r.headers.cookie !== undefined || r.headers["x-leak"] !== undefined),
    }).toEqual({ head: git(upstream, "rev-parse", "HEAD"), leaked: [] });
  });
});

/** `git clone` を `half`(sh。`$src` から `$dir` へ途中まで進める)で止めて自分を SIGKILL する shim。返すのは死んだ瞬間の置き場の一覧。 */
async function killCloneAfter(half: string): Promise<() => string[]> {
  const real = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  const shim = await tempDir("tidepool-git-kill-");
  const seen = join(shim, "seen");
  writeFileSync(
    join(shim, "git"),
    `#!/bin/sh\ncase " $* " in *" clone "*) ;; *) exec '${real}' "$@";; esac\n` +
      `for a; do src=$dir; dir=$a; done\ngit='${real}'\n${half}\nls "$(dirname "$dir")" > '${seen}'\nkill -9 $$\n`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", `${shim}:${process.env.PATH}`);
  return () => readFileSync(seen, "utf8").split("\n").filter(Boolean);
}

// issue #2773: 規約パスに在ることを完成の印にする —— 途中の checkout は規約パスに現れない(ADR 0401 決定1)
describe("createWorkspace: checkout は完成してから規約パスに現れる", () => {
  it.each([
    ["fetch", `"$git" init -q "$dir"; "$git" -C "$dir" remote add origin "$src"`],
    ["checkout", `"$git" clone -q --no-checkout -- "$src" "$dir"; touch "$dir/.git/index.lock"`],
  ])("clone が %s 中に SIGKILL されても規約パスには何も現れず、途中の一時ディレクトリが残っていても再試行は成功する", async (_, half) => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const upstream = await makeUpstream();
    const create = () => createWorkspace({ mode: "clone", name: "lagoon", repo: upstream }, deps);
    const seen = await killCloneAfter(half);
    try {
      await expect(create()).rejects.toThrow(`\`git clone\` failed (in ${join(deps.workspacesBaseDir, "lagoon")})`);
    } finally {
      vi.unstubAllEnvs();
    }

    const atDeath = seen();
    expect(atDeath).toEqual([expect.stringMatching(/^lagoon@/)]);
    expect(readdirSync(deps.workspacesBaseDir)).toEqual([]);

    // 盤面ごと落ちれば、一時ディレクトリは片付けられずに残る
    const left = join(deps.workspacesBaseDir, atDeath[0]!);
    await mkdir(left);
    await writeFile(join(left, "half"), "half");
    const path = await create();
    expect(git(path, "status", "--porcelain")).toBe("");
    expect(git(path, "rev-parse", "HEAD")).toBe(git(upstream, "rev-parse", "HEAD"));
    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toEqual({ repo: upstream });
  });

  it.each(["init", "commit"])("create が git %s で失敗すると、置き場には何も残らず、文は一時ディレクトリを名指さない", async (verb) => {
    const deps = await makeDeps(await makeMainRegistry());
    await shimGit({ fails: [verb, "boom"] });
    const failure = (await createWorkspace({ mode: "create", name: "lagoon" }, deps).catch((e: unknown) => e)) as Error;

    expect(failure.message).toContain("boom");
    expect(failure.message).not.toContain("lagoon@");
    expect(readdirSync(deps.workspacesBaseDir)).toEqual([]);
  });
});

// issue #2773: 保護ブランチを決められない clone 元は、原因と直し方を名指して拒む
describe("createWorkspace: default branch を決められない clone 元", () => {
  it.each<[string, (upstream: string) => void, string, (upstream: string) => void]>([
    [
      "commit が1つも無い",
      (upstream) => git(upstream, "init", "-b", "main"),
      "has no commit on any branch — push a first commit to its default branch, then try again",
      (upstream) => commitEmpty(upstream),
    ],
    [
      "HEAD が無いブランチを指し、commit は別のブランチにある",
      (upstream) => {
        git(upstream, "init", "-b", "main");
        commitEmpty(upstream);
        git(upstream, "symbolic-ref", "HEAD", "refs/heads/gone");
      },
      "has commits, but its default branch does not exist — set its default branch to a branch that exists, then try again",
      (upstream) => git(upstream, "symbolic-ref", "HEAD", "refs/heads/main"),
    ],
    [
      "HEAD が detached",
      (upstream) => {
        git(upstream, "init", "-b", "main");
        commitEmpty(upstream);
        commitEmpty(upstream);
        git(upstream, "checkout", "--quiet", "--detach", "HEAD~1");
      },
      "has a HEAD that is not on a branch, so it names no default branch — set its default branch to a branch that exists, then try again",
      (upstream) => git(upstream, "checkout", "--quiet", "main"),
    ],
  ])("%s なら理由と直し方を言って拒み、何も残さず、直した後の再試行は成功する", async (_, breakIt, reason, repair) => {
    const registryDir = await makeMainRegistry();
    const before = git(registryDir, "rev-parse", "HEAD");
    const deps = await makeDeps(registryDir);
    const upstream = await tempDir("tidepool-upstream-");
    breakIt(upstream);
    const create = () => createWorkspace({ mode: "clone", name: "lagoon", repo: upstream }, deps);

    const refusal = await create().catch((e: unknown) => e);

    expect(refusal).toBeInstanceOf(CloneDefaultBranchError);
    expect((refusal as Error).message).toBe(`clone source ${upstream} ${reason}`);
    expect(readdirSync(deps.workspacesBaseDir)).toEqual([]);
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);

    repair(upstream);
    await create();
    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toEqual({ repo: upstream });
  });
});

describe("createWorkspace: 削除の途中で残った行の上には登録しない(ADR 0401 決定5 / issue #3198)", () => {
  it("削除の扉の commit の後で基準の行が残った名前は断られ、文が削除の commit と出口を順に名指し、clone を残さない", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const reef = await makeWorkspace("reef");
    setWorkspaceEntry(registryDir, "reef", "path", reef.path);
    const deletion = commitWorkspaceDeletion(registryDir, "reef");
    await leaveBaseline(deps.db, reef);

    await expect(createWorkspace({ mode: "create", name: "reef" }, deps)).rejects.toThrow(
      `workspace "reef" cannot be registered: the board still holds state from an earlier workspace with that name. A deletion of "reef" stopped midway: registry commit ${deletion} removed the entry, but the board kept its state. To clear it, in order: put the entry back in the registry under that name as it was in workspaces.yaml at ${deletion}^, with its repo and head_repo as well as its path (a repo other than the one the board remembers is refused again); accept the open Quarantine question for "reef", if any; delete the workspace through the deletion door; register it again (under a new name to rename it).`,
    );
    expect(existsSync(join(deps.workspacesBaseDir, "reef"))).toBe(false);
  });

  it("撮りを持たない行(出元 repo を覚えただけ)が残る名前も断られる", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    announceHeadRepo(deps.db, await makeWorkspace("reef"), { repo: "octo/reef-fork", id: "1" });

    await expect(createWorkspace({ mode: "create", name: "reef" }, deps)).rejects.toThrow(LeftoverWorkspaceStateError);
    expect(existsSync(join(deps.workspacesBaseDir, "reef"))).toBe(false);
  });

  it("扉で削除した後に登録し直して手で消した名前は、古い削除の commit を名指さず条件つきの文になる", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const reef = await makeWorkspace("reef");
    setWorkspaceEntry(registryDir, "reef", "path", reef.path);
    const completed = commitWorkspaceDeletion(registryDir, "reef");
    setWorkspaceEntry(registryDir, "reef", "path", (await makeWorkspace("reef-moved")).path);
    const file = join(registryDir, "workspaces.yaml");
    const entries = parseDocument(readFileSync(file, "utf8"));
    entries.delete("reef");
    writeFileSync(file, entries.toString());
    commitAll(registryDir, "remove reef by hand");
    await leaveBaseline(deps.db, reef);

    const refusal = createWorkspace({ mode: "create", name: "reef" }, deps);

    await expect(refusal).rejects.toThrow('The board found no registry commit from the deletion door for "reef"');
    await expect(refusal).rejects.not.toThrow(completed);
  });
});

describe("createWorkspace: 名前検証(#68 の assertValidWorkspaceName が入口で効く)", () => {
  it("registry に既にある名前は InvalidWorkspaceNameError で拒否され、コミットを積まない", async () => {
    const registryDir = await makeMainRegistry();
    const before = git(registryDir, "rev-parse", "HEAD");
    const deps = await makeDeps(registryDir);

    await expect(
      createWorkspace({ mode: "register", name: "tidepool", path: "/tmp/elsewhere" }, deps),
    ).rejects.toThrow(InvalidWorkspaceNameError);
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });
});

describe("createWorkspace: 盤面の状態パスとの重なりは登録の門で即拒否(ADR 0040 / issue #149)", () => {
  it("register モード: 明示 path が盤面の状態パスと重なれば拒否され、コミットを積まない", async () => {
    const registryDir = await makeMainRegistry();
    const before = git(registryDir, "rev-parse", "HEAD");
    const boardDir = await tempDir("tidepool-board-");
    const deps = {
      ...(await makeDeps(registryDir)),
      boardState: { fixedPoints: [{ label: "board home (TIDEPOOL_HOME)", path: join(boardDir, "board-home") }] },
    };

    await expect(
      createWorkspace({ mode: "register", name: "self", path: boardDir }, deps),
    ).rejects.toThrow(BoardStateOverlapError);
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });

  it("clone モード: 規約由来の clone 先(<workspacesBaseDir>/<name>)が重なれば、clone する前に拒否する", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const upstream = await makeUpstream();
    const guarded = {
      ...deps,
      // 盤面の家の中に workspace を掘る形 — 逆包含も同じ交差
      boardState: { fixedPoints: [{ label: "board home (TIDEPOOL_HOME)", path: deps.workspacesBaseDir }] },
    };

    await expect(
      createWorkspace({ mode: "clone", name: "lagoon", repo: upstream }, guarded),
    ).rejects.toThrow(BoardStateOverlapError);
    // 未作成のディレクトリでも判定できる(親の realpath + 字句結合)— clone は走らない
    expect(existsSync(join(deps.workspacesBaseDir, "lagoon"))).toBe(false);
  });

  it("新規作成モード: 重なる clone 先なら checkout を作る前に拒否する(外部作用の手前で止める)", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const guarded = {
      ...deps,
      boardState: { fixedPoints: [{ label: "the board's own checkout (process cwd)", path: deps.workspacesBaseDir }] },
    };

    await expect(createWorkspace({ mode: "create", name: "lagoon" }, guarded)).rejects.toThrow(
      BoardStateOverlapError,
    );
    expect(existsSync(join(deps.workspacesBaseDir, "lagoon"))).toBe(false);
  });

  // ADR 0377 決定1・3: registry clone は固定点 —— 中や外側を包む path も同じ比較が拒む(包含の規則は boardStateOverlap の側で釘)
  it("register モード: registry clone を指す path は spec #3273 text E1 で拒否され、コミットを積まない", async () => {
    const registryDir = await makeMainRegistry();
    const before = git(registryDir, "rev-parse", "HEAD");
    const deps = { ...(await makeDeps(registryDir)), boardState: { fixedPoints: registryFixedPoints(registryDir) } };

    await expect(createWorkspace({ mode: "register", name: "registry", path: registryDir }, deps)).rejects.toThrow(
      registryCloneOverlap(registryDir, registryDir),
    );
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(loadRegistry(registryDir, "purely-local").workspaces.registry).toBeUndefined();
  });

  it("交差しない登録は従来どおり通る", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const boardDir = await tempDir("tidepool-board-");
    const path = await makeLocalOnlyCheckout();

    await createWorkspace({ mode: "register", name: "sandbox", path }, {
      ...deps,
      boardState: { fixedPoints: [{ label: "board home (TIDEPOOL_HOME)", path: join(boardDir, "board-home") }] },
    });

    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox).toEqual({ path });
  });
});

// ADR 0436 決定3・4: 登録の扉は印の無い名前の場所に自分の家の印を置き、別の家の印なら拒む(未登録なので Quarantine は立たない)
describe("createWorkspace: 名前の場所の所属の印", () => {
  it("印の無い名前の場所を登録すると、その場所に盤面の家の印が付く", async () => {
    const registryDir = await makeMainRegistry();
    const path = await makeLocalOnlyCheckout();

    await createWorkspace({ mode: "register", name: "sandbox", path }, { ...(await makeDeps(registryDir)), boardState: { homeId: "this-board-home" } });

    expect(readBelongingMark(path)).toBe("this-board-home");
  });

  it("別の家の印を持つ名前の場所の登録は BelongingMarkMismatchError で拒否され、コミットを積まず印も変えない", async () => {
    const registryDir = await makeMainRegistry();
    const before = git(registryDir, "rev-parse", "HEAD");
    const path = await makeLocalOnlyCheckout();
    claimBelongingMark(path, "another-board-home");

    await expect(
      createWorkspace({ mode: "register", name: "sandbox", path }, { ...(await makeDeps(registryDir)), boardState: { homeId: "this-board-home" } }),
    ).rejects.toThrow(BelongingMarkMismatchError);
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(readBelongingMark(path)).toBe("another-board-home");
  });
});

describe("createWorkspace: checkout の位置に依存しない書き込み(ADR 0052 決定6 / issue #210)", () => {
  // 旧テスト「外部処理(リポジトリ作成)の最中に...」は削除した。create モードの
  // 外部処理は ADR 0066 決定1 で GitHub 呼び出しから mkdir + git init + 初期コミット
  // (ローカル・同期)に変わり、フックできる非同期の差し込み点が無くなった —— 同じ
  // 性質(worktree は毎回その場で切るので registryDir のブランチ移動に影響されない)
  // は、以下の「registry-edit タスクのブランチに居ても...」(呼び出し**前**にブランチが
  // 動いている形)と clone モードの ADR 0067 probe を差し込む版で引き続き押さえる。
  it("clone モードの repo-access probe の最中に registry クローンのブランチが動いても、着地先は影響を受けない(/code-review TOCTOU 指摘)", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    const deps = { ...(await makeDeps(registryDir)), registry: { dir: registryDir, mode: "remote-backed" as const, homeId: TEST_BOARD_HOME } };
    const upstream = await makeUpstream();
    // 規約どおりの場所に前回の孤児を置き、実 clone をネットワークへ出さずに
    // probe の先まで通す(冪等リトライは clone モードの別テストが単独で押さえている)
    placeMatchingOrphan(deps.workspacesBaseDir, "lagoon", upstream, "https://github.com/sinano1107/tidepool");
    // 遅い外部手順(repo-access probe)の間に registry-edit タスクがブランチを
    // checkout する — worktree は毎回その場で切るので、この移動に影響されない
    const inner = deps.github.tokenRefusal.bind(deps.github);
    deps.github.tokenRefusal = async (ref) => {
      git(registryDir, "checkout", "-b", "task/registry-edit-1");
      return inner(ref);
    };

    await createWorkspace(
      { mode: "clone", name: "lagoon", repo: "https://github.com/sinano1107/tidepool" },
      deps,
    );

    expect(loadRegistry(registryDir, "remote-backed").workspaces.lagoon).toEqual({
      repo: "https://github.com/sinano1107/tidepool",
    });
    expect(git(registryDir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("task/registry-edit-1");
  });

  it("registry クローンが registry-edit タスクのブランチに居ても、リモート main へエントリが着地する", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    git(registryDir, "checkout", "-b", "task/registry-edit-1");
    const deps = { ...(await makeDeps(registryDir)), registry: { dir: registryDir, mode: "remote-backed" as const, homeId: TEST_BOARD_HOME } };
    const path = await makeLocalOnlyCheckout();

    await createWorkspace({ mode: "register", name: "sandbox", path }, deps);

    expect(loadRegistry(registryDir, "remote-backed").workspaces.sandbox).toEqual({ path });
    expect(git(registryDir, "log", "-1", "--format=%s", "refs/remotes/origin/main")).toBe(
      "add workspace sandbox via WebUI",
    );
  });

  it("push が失敗すると致命 — リモートにもコミットが残らない", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    rejectRegistryPushes(registryDir);
    const deps = { ...(await makeDeps(registryDir)), registry: { dir: registryDir, mode: "remote-backed" as const, homeId: TEST_BOARD_HOME } };
    const path = await makeLocalOnlyCheckout();

    await expect(
      createWorkspace({ mode: "register", name: "sandbox", path }, deps),
    ).rejects.toThrow(RegistryPushFailedError);
    expect(loadRegistry(registryDir, "remote-backed").workspaces.sandbox).toBeUndefined();
  });

  it("入口の fetch が失敗すると致命 — コミットを一切積まない", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    git(registryDir, "remote", "set-url", "origin", "/no/such/remote");
    const deps = { ...(await makeDeps(registryDir)), registry: { dir: registryDir, mode: "remote-backed" as const, homeId: TEST_BOARD_HOME } };

    await expect(
      createWorkspace({ mode: "register", name: "sandbox", path: "/tmp/sandbox" }, deps),
    ).rejects.toThrow(RegistryFetchFailedError);
    expect(loadRegistry(registryDir, "remote-backed").workspaces.sandbox).toBeUndefined();
  });

  it("純ローカル registry(remote なし)でも、タスクブランチに居る状態から書き込みが通る", async () => {
    const registryDir = await makeMainRegistry();
    git(registryDir, "checkout", "-b", "task/registry-edit-1");
    const deps = await makeDeps(registryDir);
    const path = await makeLocalOnlyCheckout();

    await createWorkspace({ mode: "register", name: "sandbox", path }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox).toEqual({ path });
    expect(git(registryDir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("task/registry-edit-1");
  });
});

describe("createWorkspace: 孤児流用の門(ADR 0087 決定5 / issue #205)", () => {
  it("clone モード: 規約パスの既存 checkout の origin が要求 repo と違えば、その場所を名指しして拒否する", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const stale = await makeUpstream();
    const wanted = await makeUpstream();
    // 削除済み workspace の checkout が残っている状態を模す
    git(deps.workspacesBaseDir, "clone", stale, join(deps.workspacesBaseDir, "lagoon"));

    await expect(
      createWorkspace({ mode: "clone", name: "lagoon", repo: wanted }, deps),
    ).rejects.toThrow(OrphanCheckoutMismatchError);

    await expect(
      createWorkspace({ mode: "clone", name: "lagoon", repo: wanted }, deps),
    ).rejects.toThrow(
      `${join(deps.workspacesBaseDir, "lagoon")} cannot be reused for this creation (its 'origin' is ${stale}, expected ${wanted}) — register it with the register mode, or move it aside by hand, then try again`,
    );
    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toBeUndefined();
  });

  it("clone モード: 孤児の origin が資格情報を持っても、拒否の文に秘密を出さない(ADR 0406 帰結)", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    placeMatchingOrphan(deps.workspacesBaseDir, "lagoon", await makeUpstream(), "https://user:ghp_secret@git.example.com/acme/stale.git");

    const err = (await createWorkspace({ mode: "clone", name: "lagoon", repo: await makeUpstream() }, deps).catch((e: unknown) => e)) as Error;

    expect(err).toBeInstanceOf(OrphanCheckoutMismatchError);
    expect(err.message).toContain("its 'origin' is https://git.example.com/acme/stale.git");
    expect(err.message).not.toContain("ghp_secret");
  });

  // register モードも拒む origin には、register モードを案内しない
  it("孤児の origin が資格情報を持てば、拒否の文は register モードを案内しない", async () => {
    const deps = await makeDeps(await makeMainRegistry());
    placeMatchingOrphan(deps.workspacesBaseDir, "lagoon", await makeUpstream(), "https://user:ghp_secret@git.example.com/acme/stale.git");

    const err = (await createWorkspace({ mode: "create", name: "lagoon" }, deps).catch((e: unknown) => e)) as Error;

    expect(err.message).toBe(
      `${join(deps.workspacesBaseDir, "lagoon")} cannot be reused for this creation (its 'origin' is https://git.example.com/acme/stale.git, expected none) — move it aside by hand, then try again`,
    );
  });

  // issue #2773: 流用するのは完成した checkout だけ。どの形も、欠けているのは名指した1つだけになるように origin は要求に揃える
  const byHand = " — move it aside by hand, then try again";
  const notReusable = (reason: string) => (dir: string) => `${dir} cannot be reused for this creation (${reason})${byHand}`;
  /** `dir` に commit 1つの checkout を置く。 */
  const place = (dir: string) => {
    git(join(dir, ".."), "init", "-b", "main", dir);
    commitEmpty(dir);
  };
  const shapes: [string, (dir: string) => void | Promise<void>, (dir: string) => string][] = [
    ["ディレクトリでないもの", (dir) => writeFile(dir, "a file"), notReusable("it is not a directory")],
    ["非 Git のディレクトリ", async (dir) => void (await mkdir(dir)), (dir) => notReusable(`${dir} is not a git repository`)(dir)],
    [
      "外側の repo の中のディレクトリ",
      async (dir) => {
        place(join(dir, ".."));
        await mkdir(dir);
      },
      (dir) => notReusable(`${dir} has no .git of its own — it is a subdirectory of the repository at ${realpathSync(join(dir, ".."))} and cannot be a workspace`)(dir),
    ],
    [
      "`.git` がディレクトリでない checkout",
      async (dir) => void git(await makeUpstream(), "worktree", "add", "--quiet", "-b", "linked", dir),
      (dir) => notReusable(`${join(dir, ".git")} is not a directory — linked worktrees and submodules cannot be workspaces`)(dir),
    ],
    ["指す先の無い symlink", (dir) => symlinkSync(`${dir}-gone`, dir), notReusable("it is a symbolic link whose target cannot be reached")],
    [
      "外側の repo の中で `.git` が空のディレクトリ",
      async (dir) => {
        place(join(dir, ".."));
        await mkdir(join(dir, ".git"), { recursive: true });
      },
      notReusable("its .git is not a complete git directory"),
    ],
    ["bare repo", (dir) => void git(join(dir, ".."), "init", "--bare", "-b", "main", dir), notReusable("it is a bare repository")],
    [
      "shallow な checkout",
      async (dir) => {
        const upstream = await makeUpstream();
        commitEmpty(upstream);
        git(upstream, "clone", "--quiet", "--depth", "1", `file://${upstream}`, dir);
        git(dir, "remote", "remove", "origin");
      },
      notReusable("it is a shallow clone, which does not hold its branch's whole history"),
    ],
    ["HEAD の無い checkout", (dir) => void git(join(dir, ".."), "init", "-b", "main", dir), notReusable("its branch main has no commit")],
    [
      "detached HEAD の checkout",
      (dir) => {
        place(dir);
        git(dir, "checkout", "--quiet", "--detach");
      },
      notReusable("its HEAD is not on a branch"),
    ],
    [
      "ref の壊れた checkout",
      (dir) => {
        place(dir);
        writeFileSync(join(dir, ".git", "refs", "heads", "main"), "");
      },
      (dir) => `${dir} cannot be reused for this creation (git could not read `,
    ],
  ];

  /** 規約パスに `shape` を置いて作成を撃ち、拒否・registry・既存のファイルを確かめ、文が案内する出口(手で退ける)が通ることを確かめる。 */
  async function expectNotReused(mode: "clone" | "create", shape: (dir: string) => void | Promise<void>, message: (dir: string) => string) {
    const registryDir = await makeMainRegistry();
    const before = git(registryDir, "rev-parse", "HEAD");
    const deps = await makeDeps(registryDir);
    const dir = join(deps.workspacesBaseDir, "lagoon");
    await shape(dir);
    const repo = await makeUpstream();
    if (mode === "clone") spawnSync("git", ["remote", "add", "origin", repo], { cwd: dir });
    const content = (file: string) => {
      const stat = lstatSync(file);
      return stat.isSymbolicLink() ? readlinkSync(file) : stat.isFile() ? readFileSync(file, "base64") : "directory";
    };
    const files = () =>
      [dir, ...(lstatSync(dir).isDirectory() ? readdirSync(dir, { recursive: true }).map((file) => join(dir, String(file))).sort() : [])]
        .map((file) => [file, content(file)]);
    const placed = files();
    const siblings = readdirSync(deps.workspacesBaseDir);
    const create = () => createWorkspace(mode === "clone" ? { mode, name: "lagoon", repo } : { mode, name: "lagoon" }, deps);

    const err = await create().catch((e: unknown) => e);

    expect((err as Error).message).toContain(message(dir));
    expect(registryDoorRefusalOf(err)).toMatchObject({ kind: "correctable" });
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(files()).toEqual(placed);
    expect(readdirSync(deps.workspacesBaseDir)).toEqual(siblings);

    renameSync(dir, `${dir}-aside`);
    await expect(create()).resolves.toBe(dir);
  }

  describe.each(["clone", "create"] as const)("%s モード", (mode) => {
    it.each(shapes)("規約パスの %s は、理由を名指して拒み、registry にも既存のファイルにも触れない", (_, shape, message) => expectNotReused(mode, shape, message));
  });

  it("規約パスの symlink が要求と整合する完成した checkout を指せば、流用する", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const upstream = await makeUpstream();
    const elsewhere = join(await tempDir("tidepool-elsewhere-"), "checkout");
    git(upstream, "clone", "--quiet", upstream, elsewhere);
    const dir = join(deps.workspacesBaseDir, "lagoon");
    symlinkSync(elsewhere, dir);

    await expect(createWorkspace({ mode: "clone", name: "lagoon", repo: upstream }, deps)).resolves.toBe(dir);

    expect(readlinkSync(dir)).toBe(elsewhere);
    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toEqual({ repo: upstream });
  });

  it("create モード: `main` の無い checkout は、entry の保護ブランチが `main` になるので拒む", () =>
    expectNotReused(
      "create",
      (dir) => {
        git(join(dir, ".."), "init", "-b", "dev", dir);
        commitEmpty(dir);
      },
      notReusable("it has no branch main, which would be the protected branch"),
    ));

  it("新規作成モード: 規約パスの既存 checkout が origin を持てば流用せず拒否する", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const upstream = await makeUpstream();
    git(deps.workspacesBaseDir, "clone", upstream, join(deps.workspacesBaseDir, "lagoon"));

    await expect(createWorkspace({ mode: "create", name: "lagoon" }, deps)).rejects.toThrow(
      OrphanCheckoutMismatchError,
    );

    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toBeUndefined();
  });
});
