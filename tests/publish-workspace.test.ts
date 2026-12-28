import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { chmod, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BelongingMarkMismatchError, claimBelongingMark, readBelongingMark } from "../src/belonging-mark.js";
import { type Db, openDb } from "../src/db.js";
import { listEventsOfKinds } from "../src/events.js";
import { UnreadableRefError } from "../src/git.js";
import { GitHubAuth } from "../src/github-auth.js";
import { quarantineChecks, submitAnswer } from "../src/human-verbs.js";
import { loadRegistry } from "../src/registry.js";
import { registryDoorRefusalOf } from "../src/registry-door-refusal.js";
import { RegistryPushFailedError } from "../src/registry-write.js";
import { RepoAccessMissingError, RepoCredentialError } from "../src/repo-access.js";
import { registerTask } from "../src/tasks.js";
import { assertRememberedRepo, compareRefsBeforeLanding, pickupGate, refreshProtectedBranch, releaseWorkspace, resolveExecutionWorkspace } from "../src/workspace.js";
import {
  CheckoutHasOriginError,
  createWorkspace,
  deleteWorkspace,
  GitHubIdentityMissingError,
  publishWorkspace,
  WorkspaceAlreadyPublishedError,
} from "../src/workspace-create.js";
import { DANGLING, FORMS } from "./broken-refs.js";
import { type FakeBroker, issuedToken, startFakeBroker } from "./fake-broker.js";
import { FakeClock, FakeGitHubClient, unusedLanding } from "./fakes.js";
import { startGitHttpRemote } from "./git-http-remote.js";
import { GIT_FIXTURE_TEST_TIMEOUT, HUMAN_WEBUI, leaveBaseline, makeRemoteBackedWorkspace, prepareAtPickup, quarantineQuestion } from "./harness.js";
import { deletionReaders } from "./landing-fixture.js";
import { makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

vi.mock("../src/github-auth.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/github-auth.js")>(),
  GIT_NETWORK_TIMEOUT_MS: 1000,
}));

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

it("publish の push が無音なら origin を巻き戻し、registry に repo を書かない(ADR 0334 / ADR 0066)", async () => {
  const { registryDir, deps, checkout } = await makeBoard();
  const dest = await makeDestination();
  const repo = await startGitHttpRemote(dest, "stall-push");

  await expect(publishWorkspace({ name: "sandbox", repo }, deps)).rejects.toThrow(
    "`git push` stalled: no bytes for 1 s (in " + checkout + ")",
  );
  expect(() => git(checkout, "remote", "get-url", "origin")).toThrow();
  expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox?.repo).toBeUndefined();
}, 15_000);

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
    { cwd, stdio: ["ignore", "pipe", "pipe"] },
  )
    .toString()
    .trim();
}

/** 盤面の GitHub 身元(ADR 0093)。mode 600 の検査は `loadGitHubAuth` の側にあるので、
 *  ここは user token ファイルを1つ置くだけでよい。宛先が github.com を指すケース
 *  (到達性 probe の各テスト)では publish が仲介へ token を要求するので、仲介の
 *  代役も一緒に立てる —— テストの push 先は file:// なので token そのものは
 *  使われない。 */
const brokers: FakeBroker[] = [];
const dbs: Db[] = [];
afterEach(async () => {
  for (const broker of brokers.splice(0)) await broker.close();
  for (const db of dbs.splice(0)) db.close();
});

async function makeGitHubAuth(): Promise<GitHubAuth> {
  const dir = await tempDir("tidepool-token-");
  const file = join(dir, "token");
  await writeFile(file, "gho_test\n");
  await chmod(file, 0o600);
  const broker = await startFakeBroker(() => issuedToken("installation-token"));
  brokers.push(broker);
  return new GitHubAuth(file, broker.url);
}

/** purely-local な workspace を1つ持つ registry と、その checkout。 */
async function makeBoard(entries?: string) {
  const checkout = await tempDir("tidepool-sandbox-");
  git(checkout, "init", "-b", "main");
  await writeFile(join(checkout, "README.md"), "sandbox\n");
  git(checkout, "add", "-A");
  git(checkout, "commit", "-m", "initial");
  const registryDir = await makeRegistry({
    "workspaces.yaml":
      entries ??
      `sandbox:
  path: ${checkout}
`,
  });
  const db = openDb(join(await tempDir("tidepool-board-"), "board.sqlite"));
  dbs.push(db);
  return {
    registryDir,
    deps: {
      registry: { dir: registryDir, mode: "purely-local" as const, homeId: TEST_BOARD_HOME },
      workspacesBaseDir: await tempDir("tidepool-ws-base-"),
      githubAuth: await makeGitHubAuth(),
      db,
      clock: new FakeClock(),
    },
    checkout,
  };
}

/** publish の最中に走っているセッション —— checkout を pickup した状態。 */
async function runningSession(db: Db, checkout: string, clock: FakeClock) {
  const task = registerTask(
    db,
    { type: "work", title: "runs while the human publishes", purpose: "keep working", completion_criteria: "done" },
    clock.now(),
    ...HUMAN_WEBUI,
  );
  const workspace = { name: "sandbox", path: checkout };
  const place = await prepareAtPickup(db, workspace, task);
  return { release: () => releaseWorkspace(db, place, task, clock.now()) };
}

/** 人間が用意する宛先(ADR 0066 決定2): 盤面は repo を作らないので、テストでも
 *  空の bare repo を先に置く。 */
async function makeDestination(): Promise<string> {
  const dir = await tempDir("tidepool-dest-");
  git(dir, "init", "--bare", "-b", "main");
  return dir;
}

/** GitHub UI の「Add a README」を模す: 宛先の `main` に無関係な履歴を1つ置く。 */
async function seedDestination(dest: string): Promise<void> {
  const seed = await tempDir("tidepool-seed-");
  git(seed, "init", "-b", "main");
  await writeFile(join(seed, "README.md"), "# added from the GitHub UI\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-m", "Initial commit");
  git(seed, "push", dest, "main");
}

/** 宛先にあるブランチ名(`git ls-remote --heads` の refname 側)。 */
function remoteBranches(dest: string): string[] {
  const out = git(dest, "ls-remote", "--heads", dest);
  return out === "" ? [] : out.split("\n").map((line) => line.split("refs/heads/")[1] ?? "");
}

/** 子 process で `publishWorkspace` を撃つ(ADR 0391 決定4 の中断の窓)。`setup` は publish の前に子で撃つ文で、`db` を使える。
 *  宛先はローカルの bare repo なので token は要らない。publish の直前に印を出す —— import で死んだ子と区別する。 */
async function publishInChild(board: Awaited<ReturnType<typeof makeBoard>>, repo: string, setup = "") {
  const module = (rel: string) => JSON.stringify(new URL(rel, import.meta.url).href);
  const child = spawnSync(
    process.execPath,
    [
      "--import", "tsx", "--input-type=module", "-e",
      `const { openDb } = await import(${module("../src/db.ts")});
       const { FakeClock } = await import(${module("./fakes.ts")});
       const { GitHubAuth } = await import(${module("../src/github-auth.ts")});
       const { publishWorkspace } = await import(${module("../src/workspace-create.ts")});
       const db = openDb(${JSON.stringify(board.deps.db.name)});
       ${setup}
       console.log("publishing");
       await publishWorkspace({ name: "sandbox", repo: ${JSON.stringify(repo)} }, {
         registry: { dir: ${JSON.stringify(board.registryDir)}, mode: "purely-local", homeId: ${JSON.stringify(TEST_BOARD_HOME)} },
         workspacesBaseDir: ${JSON.stringify(board.deps.workspacesBaseDir)},
         githubAuth: new GitHubAuth("/nonexistent-token"),
         db,
         clock: new FakeClock(),
       });`,
    ],
    { timeout: 30_000, encoding: "utf8" },
  );
  expect(child.stdout, child.stderr).toBe("publishing\n");
  return child;
}

async function publishWithFullBoard(board: Awaited<ReturnType<typeof makeBoard>>, repo: string, triggerWhen = "") {
  board.deps.db.exec("CREATE TABLE filler (b BLOB)");
  const trigger = "CREATE TEMP TRIGGER fill_on_remember AFTER UPDATE OF remembered_repo ON workspace_state "
    + triggerWhen + " BEGIN INSERT INTO filler VALUES (zeroblob(1048576)); END";
  const child = await publishInChild(board, repo, `
    db.exec(${JSON.stringify(trigger)});
    db.pragma("max_page_count = " + db.pragma("page_count", { simple: true }));`);

  expect(child.status, child.stderr).toBe(74);
  expect(child.stderr.trim().split("\n")).toEqual([
    expect.stringMatching(/^tidepool: board db refused an operation \| SQLITE_FULL \| sql=UPDATE workspace_state SET remembered_repo = /),
  ]);
}

describe("publishWorkspace: 遷移そのもの(ADR 0066 決定2/6)", () => {
  it("remembers a published destination and accepts a new one after repair, delete and register", async () => {
    const { registryDir, deps, checkout } = await makeBoard();
    const now = () => deps.clock.now();
    const resolve = () => resolveExecutionWorkspace(loadRegistry(registryDir, "purely-local"), "sandbox", null, deps.workspacesBaseDir);
    const refresh = () => refreshProtectedBranch(deps.db, resolve(), deps.githubAuth, now, null);
    const declare = async (repo?: string) => {
      await writeFile(join(registryDir, "workspaces.yaml"), `sandbox:\n  path: ${checkout}\n${repo ? `  repo: ${repo}\n` : ""}`);
      git(registryDir, "add", "workspaces.yaml");
      git(registryDir, "commit", "-m", "edit the workspace repo");
    };
    await leaveBaseline(deps.db, resolve());
    const dest = await makeDestination();

    await publishWorkspace({ name: "sandbox", repo: dest }, deps);
    await refresh();
    expect(git(checkout, "rev-parse", "refs/remotes/origin/main")).toBe(git(dest, "rev-parse", "refs/heads/main"));
    expect(quarantineQuestion(deps.db, "workspace", "sandbox")).toBeUndefined();

    const { workspace: replacement, publish } = await makeRemoteBackedWorkspace("replacement");
    const repair = `workspace sandbox was registered for repo ${dest}, but its registry entry now says ${replacement.repo}. Put \`repo:\` back and answer. To move the workspace to another repository, delete it afterwards and register it again.`;
    await declare(replacement.repo);
    await expect(refresh()).rejects.toThrow(repair);
    const question = quarantineQuestion(deps.db, "workspace", "sandbox")!;
    const answer = () => submitAnswer({ db: deps.db, pollNow: () => {}, landing: unusedLanding, quarantineChecks: quarantineChecks({ quarantineResolvers: {}, db: deps.db, clock: deps.clock, resolveWorkspace: resolve }) }, question, ["repaired by hand"], undefined, now, "webui");
    await expect(answer()).rejects.toThrow(repair);
    await declare(dest);
    await answer();
    await deleteWorkspace({ name: "sandbox", confirm: true }, { ...deps, ...deletionReaders(deps.db, resolve) });
    await createWorkspace({ name: "sandbox", mode: "register", path: replacement.path, confirm: true }, deps);

    await leaveBaseline(deps.db, resolve());
    publish("replacement.txt", "from the replacement repository\n", "advance replacement");
    await refresh();
    expect(git(replacement.path, "rev-parse", "refs/remotes/origin/main")).toBe(git(replacement.repo!, "rev-parse", "refs/heads/main"));
    expect(quarantineQuestion(deps.db, "workspace", "sandbox")).toBeUndefined();
  });

  // ADR 0395 決定3: publish の段1 が origin へ送るのは保護ブランチだけ —— タスクブランチは出元 repo の宣言(段2)が出元 repo へ送る
  it("purely-local な workspace が remote-backed として宣言され、保護ブランチだけが載り、写しも保護ブランチだけ", async () => {
    const { registryDir, deps, checkout } = await makeBoard();
    git(checkout, "branch", "task/abc123");
    git(checkout, "branch", "feature");
    // タグはドメイン上の意味を持たないので送らない(ADR 0066 決定6)
    git(checkout, "tag", "v0.1.0");
    const dest = await makeDestination();

    await publishWorkspace({ name: "sandbox", repo: dest }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox?.repo).toBe(dest);
    expect(git(registryDir, "log", "-1", "--format=%an %s")).toBe(
      "tidepool publish workspace sandbox via WebUI",
    );
    expect(remoteBranches(dest)).toEqual(["main"]);
    expect(git(dest, "ls-remote", "--tags", dest)).toBe("");
    expect(git(checkout, "remote", "get-url", "origin")).toBe(dest);
    expect(git(checkout, "for-each-ref", "--format=%(refname)", "refs/remotes/")).toBe("refs/remotes/origin/main");
    // ADR 0478 決定2・3: 基準の行の無い名前への publish も、書いた後に読み返した写しを盤面に付けて記録する
    expect(listEventsOfKinds(deps.db, ["ref_written_without_task"]).map(({ payload }) => payload)).toEqual([
      { kind: "ref_written_without_task", workspace: "sandbox", ref: "refs/remotes/origin/main", old: "", new: git(checkout, "rev-parse", "main"), reason: "publish" },
    ]);
  });

  // issue #5149: 読み返せないのは push と registry の commit が済んだ後 —— 済んだ publish を「失敗した」と言わない
  it("registry の commit の後に写しを読み返せなければ、publish は済んだと答え、盤面が ref を確かめられなかったと言い、直した後の比較が書き込みを記録する", async () => {
    const { registryDir, deps, checkout } = await makeBoard();
    const workspace = { name: "sandbox", path: checkout };
    await leaveBaseline(deps.db, workspace);
    const dest = await makeDestination();
    const main = git(checkout, "rev-parse", "main");
    const copy = join(checkout, ".git", "refs", "remotes", "origin", "main");
    const now = deps.clock.now();
    vi.spyOn(deps.clock, "now").mockImplementation(() => {
      if (git(registryDir, "log", "-1", "--format=%s") === "publish workspace sandbox via WebUI") writeFileSync(copy, "garbage\n");
      return now;
    });

    const message = await publishWorkspace({ name: "sandbox", repo: dest }, deps);

    expect(message).toContain("Published workspace sandbox: sent its protected branch main to origin");
    expect(message).toMatch(/But the board could not confirm the ref it wrote for that branch in the checkout: git could not read .+refs\/remotes\/origin\/main/);
    expect(remoteBranches(dest)).toEqual(["main"]);
    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox?.repo).toBe(dest);
    const written = () => listEventsOfKinds(deps.db, ["ref_written", "ref_written_without_task"]).flatMap(({ payload }) => (payload.ref === "refs/remotes/origin/main" ? [payload] : []));
    expect(written()).toEqual([]);

    writeFileSync(copy, `${main}\n`);
    compareRefsBeforeLanding(deps.db, { ...workspace, repo: dest }, { resolveRegistered: undefined, now });
    expect(written()).toEqual([{ kind: "ref_written_without_task", workspace: "sandbox", ref: "refs/remotes/origin/main", old: "", new: main, reason: "unknown" }]);
  });

  // ADR 0243 / ADR 0066 決定4: push する写しは予告され、押した値か予告の前(行が無い)の1値に畳まれる ——
  // 2値の行のまま残れば、もう片方の値へ動いた写しを解放が通してしまう。atomic に拒まれた push は写しを作らない
  it.each([
    ["通った", false],
    ["宛先に拒まれた", true],
  ])("publish の push が%sとき、走っているセッションの解放は写しが畳まれなかった側の値へ動いたことを違反と読む", async (_, rejected) => {
    const { deps, checkout } = await makeBoard();
    git(checkout, "branch", "task/abc123");
    const session = await runningSession(deps.db, checkout, deps.clock);
    const dest = await makeDestination();
    if (rejected) await seedDestination(dest);

    const published = publishWorkspace({ name: "sandbox", repo: dest }, deps);
    await (rejected ? expect(published).rejects.toThrow() : expect(published).resolves.toEqual(expect.any(String)));
    // 押した写しは消し、拒まれた写しは予告した値で作る
    const copy = "refs/remotes/origin/main";
    const main = git(checkout, "rev-parse", "main");
    git(checkout, "update-ref", ...(rejected ? [copy, main] : ["-d", copy]));
    session.release();

    expect(quarantineQuestion(deps.db, "workspace", "sandbox")?.purpose).toContain(
      rejected ? `now: ${main} ${copy}` : `was: ${main} ${copy}`,
    );
  });

  // ADR 0052 Status 追記(#2827): 盤面所有の repo からの push は checkout の写しを動かさない —— 押した写しは push の成功を見て盤面が書く
  it.each([
    ["通れば、押した保護ブランチの写しだけが押した sha を指す", false],
    ["拒まれれば、写しは1本も作られない", true],
  ])("publish の push が%s", async (_, rejected) => {
    const { deps, checkout } = await makeBoard();
    git(checkout, "branch", "task/abc123");
    const dest = await makeDestination();
    if (rejected) await seedDestination(dest);

    await publishWorkspace({ name: "sandbox", repo: dest }, deps).catch(() => {});

    const refs = (prefix: string) => git(checkout, "for-each-ref", "--format=%(objectname) %(refname:lstrip=3)", prefix);
    expect(refs("refs/remotes/origin")).toBe(rejected ? "" : `${git(checkout, "rev-parse", "main")} main`);
  });

  // 巻き戻しは口の内側にある: push が通った後に registry のコミットが落ちれば、写しを書く前の値(ここでは無い)へ戻した後に
  // 読み返して畳むので(ADR 0243 決定2)、基準は予告の前(行が無い)へ戻る
  it("push が通った後に registry のコミットが落ちて巻き戻っても、走っているセッションの解放は違反にならない", async () => {
    const { registryDir, deps, checkout } = await makeBoard();
    const session = await runningSession(deps.db, checkout, deps.clock);
    const dest = await makeDestination();
    // registry の着地(`update-ref`)だけを落とす —— ref の lock を先に置く
    await writeFile(join(registryDir, ".git", "refs", "heads", "main.lock"), "");

    await expect(publishWorkspace({ name: "sandbox", repo: dest }, deps)).rejects.toThrow(RegistryPushFailedError);
    expect(remoteBranches(dest)).toContain("main");
    expect(() => git(checkout, "remote", "get-url", "origin")).toThrow();
    session.release();
    const workspace = resolveExecutionWorkspace(loadRegistry(registryDir, "purely-local"), "sandbox", null, deps.workspacesBaseDir);
    await refreshProtectedBranch(deps.db, workspace, deps.githubAuth, () => new Date(0), null);

    expect(quarantineQuestion(deps.db, "workspace", "sandbox")).toBeUndefined();
  });

  // ADR 0066 決定5(#3197): 巻き戻しは publish が足した `remote.origin` の節と押した N 本の写しの逆だけ —— 節の無いまま
  // 残っていた写し・origin/HEAD・上流の設定(#3183 決定12 の修理文 `git config --remove-section remote.origin` が作る状態)は消さない
  it.each([
    ["push が宛先に拒まれた", "rejected"],
    ["push が通った後に registry のコミットが落ちた", "registry"],
  ] as const)("%sとき、remote の節が無いまま残っていた写しと上流の設定は publish の前のまま残り、比較は違反にならない", async (_, failure) => {
    const { registryDir, deps, checkout } = await makeBoard();
    const prior = git(checkout, "rev-parse", "main");
    git(checkout, "commit", "--allow-empty", "-m", "after the copies");
    git(checkout, "remote", "add", "origin", "https://github.com/sinano1107/old.git");
    git(checkout, "update-ref", "refs/remotes/origin/main", prior);
    git(checkout, "update-ref", "refs/remotes/origin/gone", prior);
    git(checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(checkout, "config", "branch.main.remote", "origin");
    git(checkout, "config", "--remove-section", "remote.origin");
    const session = await runningSession(deps.db, checkout, deps.clock);
    const dest = await makeDestination();
    if (failure === "rejected") await seedDestination(dest);
    else await writeFile(join(registryDir, ".git", "refs", "heads", "main.lock"), "");
    const state = () => [git(checkout, "for-each-ref", "--format=%(objectname) %(symref) %(refname)"), git(checkout, "config", "--local", "--list")];
    const before = state();

    await expect(publishWorkspace({ name: "sandbox", repo: dest }, deps)).rejects.toThrow(failure === "registry" ? RegistryPushFailedError : "`git push` failed");
    expect(git(dest, "rev-parse", "main") === git(checkout, "rev-parse", "main")).toBe(failure === "registry");
    expect(state()).toEqual(before);
    expect(() => git(checkout, "remote", "get-url", "origin")).toThrow();
    session.release();
    const workspace = resolveExecutionWorkspace(loadRegistry(registryDir, "purely-local"), "sandbox", null, deps.workspacesBaseDir);
    await refreshProtectedBranch(deps.db, workspace, deps.githubAuth, () => new Date(0), null);

    expect(quarantineQuestion(deps.db, "workspace", "sandbox")).toBeUndefined();
  });

  // 落ちて残った行は次の比較まで残り(ADR 0351 決定4)、次の予告はその上に重なる(ADR 0373 決定3・5)—— 戻す先は行ではなく、
  // publish が書く前に checkout にあった値(ADR 0066 決定5 の Status 追記、#3197)
  it("基準の写しの行が前に落ちた publish の2値のままでも、registry のコミットが落ちた巻き戻しは写しを publish の前の値へ戻す", async () => {
    const { registryDir, deps, checkout } = await makeBoard();
    const old = git(checkout, "rev-parse", "main");
    git(checkout, "commit", "--allow-empty", "-m", "pushed by the earlier publish");
    const earlier = git(checkout, "rev-parse", "main");
    const copy = "refs/remotes/origin/main";
    // 前に落ちた publish が書いた写しの側(節は人間が修理文どおりに外した)。その後の commit で、今回押す値は行のどちらとも違う
    git(checkout, "update-ref", copy, earlier);
    git(checkout, "commit", "--allow-empty", "-m", "after the earlier publish");
    const session = await runningSession(deps.db, checkout, deps.clock);
    deps.db.prepare("UPDATE workspace_state SET ref_snapshot = replace(ref_snapshot, ?, ?) WHERE name = ?").run(`${earlier} ${copy}`, `${old}|${earlier} ${copy}`, "sandbox");
    expect(deps.db.prepare("SELECT ref_snapshot FROM workspace_state WHERE name = ?").pluck().get("sandbox")).toContain(`${old}|${earlier} ${copy}`);
    const dest = await makeDestination();
    await writeFile(join(registryDir, ".git", "refs", "heads", "main.lock"), "");

    await expect(publishWorkspace({ name: "sandbox", repo: dest }, deps)).rejects.toThrow(RegistryPushFailedError);
    expect(git(dest, "rev-parse", "main")).toBe(git(checkout, "rev-parse", "main"));
    expect(git(checkout, "rev-parse", copy)).toBe(earlier);
    session.release();
    const workspace = resolveExecutionWorkspace(loadRegistry(registryDir, "purely-local"), "sandbox", null, deps.workspacesBaseDir);
    await refreshProtectedBranch(deps.db, workspace, deps.githubAuth, () => new Date(0), null);

    expect(quarantineQuestion(deps.db, "workspace", "sandbox")).toBeUndefined();
  });

  // ADR 0066 決定5 の Status 追記(#3197): 巻き戻しの手順は1つが落ちても残り(ADR 0391 決定3 の覚えた repo の畳みを含む)を撃ち、
  // 投げるのは巻き戻しの失敗で、元の失敗はその原因に残る
  it("巻き戻しで写しの削除が落ちても、覚えた repo は予告の前の値へ畳まれ、元の失敗を原因に持つ巻き戻しの失敗を投げる", async () => {
    const { registryDir, deps, checkout } = await makeBoard();
    await leaveBaseline(deps.db, { name: "sandbox", path: checkout });
    const dest = await makeDestination();
    await writeFile(join(registryDir, ".git", "refs", "heads", "main.lock"), "");
    // ref の削除だけが packed-refs の lock を取る —— push の後の写しの書き込みは通り、巻き戻しの削除だけが落ちる
    await writeFile(join(checkout, ".git", "packed-refs.lock"), "");

    const err = await publishWorkspace({ name: "sandbox", repo: dest }, deps).then(
      () => new Error("publish resolved — expected a failure"),
      (e) => e as Error,
    );

    expect(err.cause).toBeInstanceOf(RegistryPushFailedError);
    expect(err.message).toContain(`failed: ${(err.cause as Error).message}; rolling it back failed: `);
    expect(() => git(checkout, "remote", "get-url", "origin")).toThrow();
    expect(deps.db.prepare("SELECT remembered_repo FROM workspace_state WHERE name = ?").pluck().get("sandbox")).toBe("null");
  });

  // 前の値のままの写しは巻き戻しで撃たない —— 残った `origin/main/x` と D/F で衝突する `origin/main` は、書けずに落ちた後の
  // `update-ref -d` も落ちる。何も残っていない巻き戻しを失敗と言わない
  it("残った写しと名前が衝突して写しを書けずに落ちた publish は、巻き戻しの失敗でなく元の失敗を投げ、publish の前のままに戻る", async () => {
    const { deps, checkout } = await makeBoard();
    git(checkout, "update-ref", "refs/remotes/origin/main/x", git(checkout, "rev-parse", "main"));
    const state = () => [git(checkout, "for-each-ref", "--format=%(objectname) %(symref) %(refname)"), git(checkout, "config", "--local", "--list")];
    const before = state();
    const dest = await makeDestination();

    const err = await publishWorkspace({ name: "sandbox", repo: dest }, deps).then(
      () => new Error("publish resolved — expected a failure"),
      (e) => e as Error,
    );

    expect(err.message).toContain("refs/remotes/origin/main");
    expect(err.message).not.toContain("rolling it back failed");
    expect(state()).toEqual(before);
    expect(() => git(checkout, "remote", "get-url", "origin")).toThrow();
  });

  // ADR 0391 決定4(#3336 の本文の窓): registry に届く前に死んだ publish は、宣言が無く origin があり、覚えた repo は2値で残る。案内は
  // origin の検査の文で、origin を外せば予告の前の値へ畳まれ、もう一度 publish すれば完了する
  it("registry の書き込みで死んだ publish は origin の検査で止まり、origin を外すと畳まれ、もう一度 publish すると完了する", async () => {
    const board = await makeBoard();
    const { registryDir, deps, checkout } = board;
    await leaveBaseline(deps.db, { name: "sandbox", path: checkout });
    const dest = await makeDestination();

    // registry の着地の `update-ref` に入った所で子を止める
    const child = await publishInChild(board, dest, `
      const childProcess = process.getBuiltinModule("node:child_process");
      const execFileSync = childProcess.execFileSync;
      childProcess.execFileSync = (file, args, options) => {
        if (args[0] === "update-ref" && options?.cwd === ${JSON.stringify(registryDir)}) process.exit(75);
        return execFileSync(file, args, options);
      };
      process.getBuiltinModule("node:module").syncBuiltinESMExports();`);

    expect(child.status, child.stderr).toBe(75);
    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox?.repo).toBeUndefined();
    expect(git(checkout, "remote", "get-url", "origin")).toBe(dest);
    const resolve = () => resolveExecutionWorkspace(loadRegistry(registryDir, "purely-local"), "sandbox", null, deps.workspacesBaseDir);
    const task = registerTask(deps.db, { type: "work", title: "next pickup", purpose: "p", completion_criteria: "c", workspace: "sandbox" }, new Date(), ...HUMAN_WEBUI);
    const gate = () => pickupGate(deps.db, resolve(), task, deps.workspacesBaseDir, () => new Date(0));
    // 覚えた repo の検査は「宣言無し」を通し(行が宛先の1値なら「`repo:` を戻せ」で止まる)、次の origin の検査が止める
    await expect(gate()).rejects.toThrow(`workspace sandbox declares no remote source of truth (no repo) but its checkout has an 'origin' remote. In ${checkout}, run \`git config --remove-section remote.origin\`.`);

    git(checkout, "config", "--remove-section", "remote.origin");
    await gate();
    await publishWorkspace({ name: "sandbox", repo: dest }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox?.repo).toBe(dest);
    expect(git(checkout, "remote", "get-url", "origin")).toBe(dest);
    expect(quarantineQuestion(deps.db, "workspace", "sandbox")).toBeUndefined();
    // 宛先へ畳まれている —— 予告のままなら、origin がある間の「宣言無し」は通る
    expect(() => assertRememberedRepo(deps.db, { name: "sandbox", path: checkout, repo: undefined }, new Date())).toThrow(
      `workspace sandbox was registered for repo ${dest}, but its registry entry no longer declares one.`,
    );
  });

  // ADR 0391 決定1: 覚えた repo の予告は remote add より前なので、盤面がその場で終わっても復旧時に Git を直す必要がない。
  it("覚えた repo の予告が SQLITE_FULL で拒まれると Git に痕跡が残らず、復旧後に publish できる", async () => {
    const board = await makeBoard();
    const { registryDir, deps, checkout } = board;
    await leaveBaseline(deps.db, { name: "sandbox", path: checkout });
    const dest = await makeDestination();

    await publishWithFullBoard(board, dest);

    expect(remoteBranches(dest)).toEqual([]);
    expect(() => git(checkout, "remote", "get-url", "origin")).toThrow();
    expect(git(checkout, "for-each-ref", "refs/remotes/")).toBe("");
    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox?.repo).toBeUndefined();
    const recovered = await publishInChild(board, dest);
    expect(recovered.status, recovered.stderr).toBe(0);
    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox?.repo).toBe(dest);
  });

  // ADR 0391 決定3: Git を戻してから予告を畳むので、畳みの拒否で終了しても次の検査が元へ畳める。
  it("巻き戻しの畳みで盤面 DB が書きを拒んでも、復旧後に publish できる", async () => {
    const board = await makeBoard();
    const { registryDir, deps, checkout } = board;
    await leaveBaseline(deps.db, { name: "sandbox", path: checkout });
    const dest = await makeDestination();
    const lock = join(registryDir, ".git", "refs", "heads", "main.lock");
    await writeFile(lock, "");

    await publishWithFullBoard(board, dest, "WHEN OLD.remembered_repo LIKE '[%'");

    expect(() => git(checkout, "remote", "get-url", "origin")).toThrow();
    expect(git(checkout, "for-each-ref", "refs/remotes/")).toBe("");
    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox?.repo).toBeUndefined();
    await unlink(lock);
    const recovered = await publishInChild(board, dest);
    expect(recovered.status, recovered.stderr).toBe(0);
    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox?.repo).toBe(dest);
  });

  // ADR 0066 決定5: 成功の畳みは巻き戻しの外 —— registry の commit の後に巻き戻すと、宣言された `repo:` に origin が無いずれそのものを残す。
  // 畳めなかった行は予告のまま残り、次の検査が宣言と origin の揃った宛先へ畳む(ADR 0391 決定3)
  it("registry の commit の後に覚えた repo の畳みを盤面 DB が拒んでも、origin と `repo:` は残り、次の検査が宛先へ畳む", async () => {
    const board = await makeBoard();
    const { registryDir, deps, checkout } = board;
    await leaveBaseline(deps.db, { name: "sandbox", path: checkout });
    const dest = await makeDestination();

    await publishWithFullBoard(board, dest, "WHEN OLD.remembered_repo LIKE '[%'");
    expect(git(checkout, "remote", "get-url", "origin")).toBe(dest);
    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox?.repo).toBe(dest);
    const check = (repo?: string) => assertRememberedRepo(deps.db, { name: "sandbox", path: checkout, repo }, new Date());

    check(dest);

    expect(() => check(undefined)).toThrow(`workspace sandbox was registered for repo ${dest}, but its registry entry no longer declares one.`);
  });

  // ADR 0066 決定5 + issue #285 やること2/4: 最も起きやすい2つの人為ミスのうち
  // 「GitHub UI の Add a README」。送るのは保護ブランチ1本だけ(ADR 0395 決定3)—— 1本の push なので、non-fast-forward の拒否は
  // そのまま publish 全体の失敗になり、ローカルにも宛先にも痕跡は残らない。
  it("宛先が空でなければ保護ブランチの push が non-fast-forward で落ち、ローカルの origin も宛先のブランチも増えない", async () => {
    const { registryDir, deps, checkout } = await makeBoard();
    git(checkout, "branch", "task/abc123");
    const dest = await makeDestination();
    await seedDestination(dest);
    const before = git(registryDir, "rev-parse", "HEAD");

    await expect(publishWorkspace({ name: "sandbox", repo: dest }, deps)).rejects.toThrow();

    expect(() => git(checkout, "remote", "get-url", "origin")).toThrow();
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox?.repo).toBeUndefined();
    expect(remoteBranches(dest)).toEqual(["main"]);
  });
});

// ADR 0067 決定8(issue #285 のコメント): ADR 0066 決定5 が自分で名指しした最頻の
// 人為ミス「repo は作ったが bot の招待を忘れた」を、直せる材料が手元にあるうちに閉じる。
// probe は `await` を含むが、まだ外部効果を1つも起こしていない位置(`remote add` の
// 手前)なので不可分性の要求には触れない。
describe("publishWorkspace: 宛先への到達性(ADR 0067 決定8)", () => {
  it("仲介が token を出せなければ remote add すら撃たずに拒否する", async () => {
    const { registryDir, deps, checkout } = await makeBoard();
    const github = new FakeGitHubClient();
    github.scriptUnreachable("sinano1107/sandbox");
    const before = git(registryDir, "rev-parse", "HEAD");

    await expect(
      publishWorkspace(
        { name: "sandbox", repo: "https://github.com/sinano1107/sandbox.git" },
        { ...deps, github },
      ),
    ).rejects.toThrow(RepoAccessMissingError);

    expect(() => git(checkout, "remote", "get-url", "origin")).toThrow();
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });

  it("直せなかったときの案内は repo の名指し・install リンク・仲介の理由を持つ", async () => {
    const { deps } = await makeBoard();
    const github = new FakeGitHubClient();
    github.scriptUnreachable("sinano1107/sandbox");

    const err: Error = await publishWorkspace(
      { name: "sandbox", repo: "https://github.com/sinano1107/sandbox.git" },
      { ...deps, github },
    ).then(
      () => new Error("publish resolved — expected a refusal"),
      (e) => e as Error,
    );

    expect(err.message).toContain("sinano1107/sandbox");
    expect(err.message).toContain("/installations/new");
    expect(err.message).toContain("HTTP 404: repo_unreachable");
  });

  // probe は唯一の `await` なので、その往復が registry を読んでから書くまでの窓を作る。
  // publish の対象は**既に登録済み**の workspace なので、`createWorkspace` の
  // 「途中失敗が残すのは registry が知らない孤児だけ」という根拠は引き継げない。
  it("probe の往復中に landed した publish を上書きせず、拒否へ落ちる", async () => {
    const { registryDir, deps, checkout } = await makeBoard();
    const github = new FakeGitHubClient();
    // probe が撃たれた瞬間に、別の扉から publish が landed したことにする
    const original = github.tokenRefusal.bind(github);
    github.tokenRefusal = async (ref) => {
      await writeFile(
        join(registryDir, "workspaces.yaml"),
        `sandbox:\n  path: ${checkout}\n  repo: https://github.com/sinano1107/first.git\n`,
      );
      git(registryDir, "add", "-A");
      git(registryDir, "commit", "-m", "another door published first");
      return original(ref);
    };

    await expect(
      publishWorkspace(
        { name: "sandbox", repo: "https://github.com/sinano1107/sandbox.git" },
        { ...deps, github },
      ),
    ).rejects.toThrow(WorkspaceAlreadyPublishedError);

    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox?.repo).toBe(
      "https://github.com/sinano1107/first.git",
    );
    expect(() => git(checkout, "remote", "get-url", "origin")).toThrow();
  });

  it("非 GitHub の宛先では probe が1回も撃たれない", async () => {
    const { deps } = await makeBoard();
    const github = new FakeGitHubClient();
    const dest = await makeDestination();

    await publishWorkspace({ name: "sandbox", repo: dest }, { ...deps, github });

    expect(github.repoAccessCalls).toBe(0);
  });
});

describe("publishWorkspace: 3つの拒否(ADR 0066 決定5 / issue #285)", () => {
  it("既に remote-backed な workspace は拒否され、痕跡を残さない", async () => {
    const { registryDir, deps, checkout } = await makeBoard(
      `sandbox:
  path: ${await tempDir("tidepool-unused-")}
  repo: https://github.com/sinano1107/sandbox.git
`,
    );
    const before = git(registryDir, "rev-parse", "HEAD");

    await expect(
      publishWorkspace({ name: "sandbox", repo: "https://github.com/sinano1107/other.git" }, deps),
    ).rejects.toThrow(WorkspaceAlreadyPublishedError);

    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(loadRegistry(registryDir, "purely-local").workspaces.sandbox?.repo).toBe(
      "https://github.com/sinano1107/sandbox.git",
    );
    expect(() => git(checkout, "remote", "get-url", "origin")).toThrow();
  });

  // 送る保護ブランチが checkout に無ければ、`remote add` の手前で名指して拒む —— refspec の無い push を撃たない
  it("保護ブランチが checkout に無ければ拒否され、痕跡を残さない", async () => {
    const checkout = await tempDir("tidepool-unborn-");
    git(checkout, "init", "-b", "main");
    const { registryDir, deps } = await makeBoard(`sandbox:\n  path: ${checkout}\n  branch: trunk\n`);
    const before = git(registryDir, "rev-parse", "HEAD");

    await expect(publishWorkspace({ name: "sandbox", repo: await makeDestination() }, deps)).rejects.toThrow(
      `workspace "sandbox" cannot be published: its protected branch trunk does not exist in its checkout (${checkout}). Create trunk there, then publish again.`,
    );

    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(() => git(checkout, "remote", "get-url", "origin")).toThrow();
  });

  // ADR 0427 決定1・3: 読めない ref は「無い」でなく「分からない」—— 扉が名指して拒み、Quarantine は立てない
  // ADR 0526 決定3: 行き先の無い symref は、publish 自身が読み書きする写しのときだけ拒む
  it.each([
    ...FORMS.flatMap(([form, breaks]) => ["refs/heads/main", "refs/remotes/origin/main", "refs/heads/task/abc123"].map((ref) => [form, ref, breaks] as const)),
    [DANGLING[0], "refs/remotes/origin/main", DANGLING[2]] as const,
  ])(
    "%sで %s が読めなければ、origin を足す前にそれを名指して拒み、痕跡を残さない",
    async (_, ref, breaks) => {
      const { registryDir, deps, checkout } = await makeBoard();
      git(checkout, "branch", "task/abc123");
      git(checkout, "update-ref", "refs/remotes/origin/main", "main");
      const dest = await makeDestination();
      const before = git(registryDir, "rev-parse", "HEAD");
      breaks({ path: checkout }, ref);

      const refused = await publishWorkspace({ name: "sandbox", repo: dest }, { ...deps, boardState: { homeId: "this-board-home" } }).then(() => undefined, (err: Error) => err);

      expect(refused?.message).toMatch(/^git could not read /);
      expect(refused?.message).toContain(ref);
      expect(refused?.message).toContain(checkout);
      // ADR 0538 決定4: publish 自身の拒否に包む
      expect(registryDoorRefusalOf(refused)).toMatchObject({ kind: "correctable", message: refused?.message });
      expect(refused?.cause).toBeInstanceOf(UnreadableRefError);
      expect(() => git(checkout, "remote", "get-url", "origin")).toThrow();
      expect(remoteBranches(dest)).toEqual([]);
      expect(readBelongingMark(checkout)).toBeUndefined();
      expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
      expect(quarantineQuestion(deps.db, "workspace", "sandbox")).toBeUndefined();
    },
  );

  // ADR 0526 決定3
  it("行き先の無い `origin/HEAD` が残る checkout でも publish は通る", async () => {
    const { deps, checkout } = await makeBoard();
    git(checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/renamed-away");
    const dest = await makeDestination();

    await publishWorkspace({ name: "sandbox", repo: dest }, deps);

    expect(remoteBranches(dest)).toEqual(["main"]);
  });

  // ADR 0406 決定2: 宛先の判定は最初の副作用(到達性の probe・remote add)の手前 —— 後で落ちると checkout の `.git/config` に token が残る
  it("資格情報を持つ宛先は probe も remote add も撃たずに拒否され、文に秘密を出さず、痕跡を残さない", async () => {
    const { registryDir, deps, checkout } = await makeBoard();
    const github = new FakeGitHubClient();
    github.scriptUnreachable("sinano1107/sandbox");
    const before = git(registryDir, "rev-parse", "HEAD");

    const err = (await publishWorkspace(
      { name: "sandbox", repo: "https://x-access-token:ghp_secret@github.com/sinano1107/sandbox.git" },
      { ...deps, github },
    ).catch((e: unknown) => e)) as Error;

    expect(err).toBeInstanceOf(RepoCredentialError);
    expect(err.message).toContain("https://github.com/sinano1107/sandbox.git carries a credential");
    expect(err.message).not.toContain("ghp_secret");
    expect(github.repoAccessCalls).toBe(0);
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(() => git(checkout, "remote", "get-url", "origin")).toThrow();
  });

  it("checkout の origin が資格情報を持っても、origin の在る拒否の文に秘密を出さない(ADR 0406 帰結)", async () => {
    const { deps, checkout } = await makeBoard();
    git(checkout, "remote", "add", "origin", "https://x-access-token:ghp_secret@github.com/sinano1107/out-of-band.git");

    const err = (await publishWorkspace({ name: "sandbox", repo: "https://github.com/sinano1107/sandbox.git" }, deps).catch((e: unknown) => e)) as Error;

    expect(err).toBeInstanceOf(CheckoutHasOriginError);
    expect(err.message).toContain("(https://github.com/sinano1107/out-of-band.git)");
    expect(err.message).not.toContain("ghp_secret");
  });

  it("GitHub 身元を持たない盤面では拒否される(push できない)", async () => {
    const { registryDir, deps, checkout } = await makeBoard();
    const before = git(registryDir, "rev-parse", "HEAD");

    await expect(
      publishWorkspace(
        { name: "sandbox", repo: "https://github.com/sinano1107/sandbox.git" },
        { ...deps, githubAuth: undefined },
      ),
    ).rejects.toThrow(GitHubIdentityMissingError);

    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(() => git(checkout, "remote", "get-url", "origin")).toThrow();
  });

  // 宣言(`repo` 無し)と実態(`origin` 在り)が既にずれている = 帯域外の手作業が
  // 作った ADR 0052 のずれ状態。pickup でどのみち quarantine に落ちるので、publish が
  // 上書きして辻褄を合わせる形は採らない。**publish が足していない remote は消さない。**
  it("checkout に既に origin が在る workspace は拒否され、その origin も消さない", async () => {
    const { registryDir, deps, checkout } = await makeBoard();
    git(checkout, "remote", "add", "origin", "https://github.com/sinano1107/out-of-band.git");
    const before = git(registryDir, "rev-parse", "HEAD");

    const refused = publishWorkspace({ name: "sandbox", repo: "https://github.com/sinano1107/sandbox.git" }, deps);
    await expect(refused).rejects.toThrow(CheckoutHasOriginError);
    // spec #3273 text A12(H12 → F4): 手で直せとだけ言わず、ref を動かさない直し方を言う
    await expect(refused).rejects.toThrow(`. In ${checkout}, run \`git config --remove-section remote.origin\`.`);

    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(git(checkout, "remote", "get-url", "origin")).toBe(
      "https://github.com/sinano1107/out-of-band.git",
    );
  });
});

// ADR 0436 決定3・4: publish は名前の場所に書く(`remote add`・push の写し)前に印を照らす —— 登録済みなので食い違いはその workspace の Quarantine
describe("publishWorkspace: 名前の場所の所属の印", () => {
  it("別の家の印を持つ名前の場所の publish は、その workspace の Quarantine を立てて BelongingMarkMismatchError で拒み、origin も registry も変えない", async () => {
    const { registryDir, deps, checkout } = await makeBoard();
    const dest = await makeDestination();
    claimBelongingMark(checkout, "another-board-home");
    const before = git(registryDir, "rev-parse", "HEAD");

    await expect(publishWorkspace({ name: "sandbox", repo: dest }, { ...deps, boardState: { homeId: "this-board-home" } })).rejects.toThrow(BelongingMarkMismatchError);

    expect(quarantineQuestion(deps.db, "workspace", "sandbox")).toBeDefined();
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(() => git(checkout, "remote", "get-url", "origin")).toThrow();
  });

  it("ほかの理由で拒まれた publish は名前の場所に印を残さない", async () => {
    const { deps, checkout } = await makeBoard();

    await expect(
      publishWorkspace({ name: "sandbox", repo: "https://x-access-token:ghp_secret@github.com/sinano1107/sandbox.git" }, { ...deps, boardState: { homeId: "this-board-home" } }),
    ).rejects.toThrow(RepoCredentialError);

    expect(readBelongingMark(checkout)).toBeUndefined();
  });
});
