import { execFileSync } from "node:child_process";
import { chmod, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { BelongingMarkMismatchError, claimBelongingMark } from "../src/belonging-mark.js";
import { type Db, openDb } from "../src/db.js";
import { GitHubAuth, workspaceHeadRepoDestination } from "../src/github-auth.js";
import { createLanding } from "../src/landing.js";
import { InvalidReviewAllowedCommandError, loadRegistry } from "../src/registry.js";
import { RegistryPushFailedError } from "../src/registry-write.js";
import {
  announceHeadRepo,
  compareRefsBeforeLanding,
  recordHeadRepo,
  resolveExecutionWorkspace,
  stampTaskRecord,
  WorkspaceRepoMismatchError,
  withRememberedRepoCheck,
  workspaceProtectionReader,
} from "../src/workspace.js";
import {
  createWorkspace,
  deleteWorkspace,
  HeadRepoRejectedError,
  HeadRepoTaskBranchesNotSentError,
  listWorkspaceViews,
  updateWorkspace,
  WorkspaceConfirmationRequiredError,
} from "../src/workspace-create.js";
import { FORMS } from "./broken-refs.js";
import { issuedToken, startFakeBroker } from "./fake-broker.js";
import { FakeClock, FakeGitHubClient } from "./fakes.js";
import { checkoutTaskBranch, commitWork, GIT_FIXTURE_TEST_TIMEOUT, makeWorkspace, quarantineQuestion, shimGit } from "./harness.js";
import { answerPromotion, convergeOn, finish, landingWork, promotionFailures } from "./landing-fixture.js";
import { makeRegistry, makeRemoteBackedRegistry, rejectRegistryPushes, setWorkspaceEntry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] })
    .toString()
    .trim();
}

/** createWorkspace 側のテストと同じ正規化 — fixture を main に。 */
async function makeMainRegistry(files?: Record<string, string>): Promise<string> {
  const dir = await makeRegistry(files);
  git(dir, "branch", "-M", "main");
  return dir;
}

async function makeDeps(registryDir: string) {
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  return {
    registry: { dir: registryDir, mode: "purely-local" as const, homeId: TEST_BOARD_HOME },
    workspacesBaseDir: await tempDir("tidepool-ws-base-"),
    db,
    clock: new FakeClock(),
  };
}

it("removing a declared human merge path requires confirmation, and additions do not", async () => {
  const registryDir = await makeMainRegistry();
  const deps = await makeDeps(registryDir);
  const mergePaths = () => loadRegistry(registryDir, "purely-local").workspaces.tidepool?.human_merge_paths;

  await updateWorkspace({ name: "tidepool", human_merge_paths: ["deploy/**", "release.sh"] }, deps);
  expect(mergePaths()).toEqual(["deploy/**", "release.sh"]);

  await expect(updateWorkspace({ name: "tidepool", human_merge_paths: ["release.sh"] }, deps))
    .rejects.toMatchObject({ name: "WorkspaceConfirmationRequiredError", reasons: ["human_merge_paths_removed"] });
  await expect(updateWorkspace({ name: "tidepool", human_merge_paths: [] }, deps))
    .rejects.toMatchObject({ name: "WorkspaceConfirmationRequiredError", reasons: ["human_merge_paths_removed"] });
  expect(mergePaths()).toEqual(["deploy/**", "release.sh"]);

  await updateWorkspace({ name: "tidepool", human_merge_paths: [], confirm: true }, deps);
  expect(mergePaths()).toBeUndefined();
});

it("a confirmed Settings edit cannot remove a human merge path added after the confirmation prompt", async () => {
  const registryDir = await makeMainRegistry();
  const deps = await makeDeps(registryDir);
  await updateWorkspace({ name: "tidepool", human_merge_paths: ["deploy/**"] }, deps);

  const remove = { name: "tidepool", human_merge_paths: [], expected_human_merge_paths: ["deploy/**"] };
  await expect(updateWorkspace(remove, deps)).rejects.toBeInstanceOf(WorkspaceConfirmationRequiredError);
  await updateWorkspace({ name: "tidepool", human_merge_paths: ["deploy/**", "release.sh"] }, deps);

  await expect(updateWorkspace({ ...remove, confirm: true }, deps)).rejects.toThrow("human merge paths changed");
  expect(loadRegistry(registryDir, "purely-local").workspaces.tidepool?.human_merge_paths).toEqual(["deploy/**", "release.sh"]);

  await updateWorkspace({ ...remove, human_merge_paths: ["release.sh"], expected_human_merge_paths: ["deploy/**", "release.sh"], confirm: true }, deps);
  expect(loadRegistry(registryDir, "purely-local").workspaces.tidepool?.human_merge_paths).toEqual(["release.sh"]);
});

describe("updateWorkspace: notes / protected の編集(issue #57 フェーズ3)", () => {
  it("notes の変更が Tidepool 名義で registry にコミットされる", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);

    await updateWorkspace({ name: "tidepool", notes: "a checkout of the tidepool repository" }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.tidepool?.notes).toBe(
      "a checkout of the tidepool repository",
    );
    expect(git(registryDir, "log", "-1", "--format=%an %s")).toBe(
      "tidepool update workspace tidepool via WebUI",
    );
  });

  it("protected の付与は confirm なしで通る(付けるのは安全方向、issue #57)", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);

    await updateWorkspace({ name: "tidepool", protected: true }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.tidepool?.protected).toBe(true);
  });

  it("protected の解除は confirm がなければ拒否され、コミットを積まない(#55 と同型の確認ステップ)", async () => {
    const { path } = await makeWorkspace("lagoon");
    const registryDir = await makeMainRegistry({ "workspaces.yaml": `lagoon:\n  path: ${path}\n  protected: true\n` });
    const before = git(registryDir, "rev-parse", "HEAD");
    const deps = await makeDeps(registryDir);

    await expect(updateWorkspace({ name: "lagoon", protected: false }, deps)).rejects.toThrow(
      WorkspaceConfirmationRequiredError,
    );
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon?.protected).toBe(true);
  });

  it("protected の解除は confirm: true で通り、エントリから protected が消える", async () => {
    const { path } = await makeWorkspace("lagoon");
    const registryDir = await makeMainRegistry({ "workspaces.yaml": `lagoon:\n  path: ${path}\n  protected: true\n` });
    const deps = await makeDeps(registryDir);

    await updateWorkspace({ name: "lagoon", protected: false, confirm: true }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon).toEqual({ path });
  });

  it("変更ゼロの更新(同値の notes)は失敗にならず、コミットも積まない(/code-review 指摘: no-op PATCH が 502 に見える穴)", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const before = git(registryDir, "rev-parse", "HEAD");

    // fixture の tidepool エントリは notes を既に持つ — 同じ値を送る
    await updateWorkspace({ name: "tidepool", notes: "run npm install before first use" }, deps);

    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });

  it("flag の無い workspace でも、宣言 repo が registry と同じ GitHub repo なら保護を解除できない(ADR 0381 決定1 / E3)", async () => {
    const workspace = await makeWorkspace("registry-edits");
    const repo = "https://github.com/octocat/registry.git";
    const registryDir = await makeMainRegistry({
      "workspaces.yaml": `registry-edits:\n  path: ${workspace.path}\n  repo: git@GitHub.COM:OctoCat/Registry\n`,
    });
    git(registryDir, "remote", "add", "origin", "https://github.com/octocat/other.git");
    git(registryDir, "config", "--add", "remote.origin.url", repo.replace("https://", "https://git:example-token@"));
    const deps = await makeDeps(registryDir);

    await expect(
      updateWorkspace({ name: "registry-edits", protected: false, confirm: true }, deps),
    ).rejects.toThrow(
      `workspace "registry-edits" shares the registry's repository (${repo}), so it is always protected; this cannot be bought with a confirmation.`,
    );
  });

  it("SCP の origin も資格情報を除いて E3 に表示する", async () => {
    const workspace = await makeWorkspace("registry-mirror");
    const rawOrigin = "example-user@git.example.com:registry.git";
    const registryDir = await makeMainRegistry({
      "workspaces.yaml": `registry-mirror:\n  path: ${workspace.path}\n  repo: ${rawOrigin}\n`,
    });
    git(registryDir, "remote", "add", "origin", rawOrigin);

    await expect(
      updateWorkspace({ name: "registry-mirror", protected: false, confirm: true }, await makeDeps(registryDir)),
    ).rejects.toThrow("shares the registry's repository (git.example.com:registry.git)");
  });

  it("checkout の origin が読めなくても保護の理由にならず、flag の保護は確認付きで解除できる(ADR 0381 決定4)", async () => {
    const workspace = await makeWorkspace("broken-origin");
    const config = join(workspace.path, ".git", "config");
    await rm(config);
    await symlink("missing-config", config);
    const registryDir = await makeMainRegistry({
      "workspaces.yaml": `broken-origin:\n  path: ${workspace.path}\n  protected: true\n`,
    });

    await updateWorkspace({ name: "broken-origin", protected: false, confirm: true }, await makeDeps(registryDir));

    expect(loadRegistry(registryDir, "purely-local").workspaces["broken-origin"]).toEqual({ path: workspace.path });
  });

  it("registry 側の origin を読めないときは registry clone の修理を示す", async () => {
    const workspace = await makeWorkspace("maybe-registry");
    const registryDir = await makeMainRegistry({
      "workspaces.yaml": `maybe-registry:\n  path: ${workspace.path}\n  repo: /srv/git/registry.git\n`,
    });
    const config = join(registryDir, ".git", "config");
    await rm(config);
    await symlink("missing-config", config);

    await expect(
      updateWorkspace({ name: "maybe-registry", protected: false, confirm: true }, await makeDeps(registryDir)),
    ).rejects.toThrow(
      'the origin of the registry clone cannot be read, so workspace "maybe-registry" is treated as protected; repair the registry checkout first.',
    );
  });
});

describe("updateWorkspace: review_allowed_commands の編集(issue #264 / ADR 0061)", () => {
  it("confirm: true 付きの設定が registry に着地する", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);

    await updateWorkspace(
      { name: "tidepool", review_allowed_commands: ["npm test"], confirm: true },
      deps,
    );

    expect(loadRegistry(registryDir, "purely-local").workspaces.tidepool?.review_allowed_commands).toEqual([
      "npm test",
    ]);
  });

  it("非空の設定は confirm なしでは拒まれ、理由コードを運ぶ(コミットも積まない)", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const before = git(registryDir, "rev-parse", "HEAD");

    await expect(
      updateWorkspace({ name: "tidepool", review_allowed_commands: ["npm test"] }, deps),
    ).rejects.toMatchObject({
      name: "WorkspaceConfirmationRequiredError",
      reasons: ["review_allowed_commands_set"],
    });
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });

  it("notes だけの PATCH は、設定済みの workspace でも確認を要求しない — 判定はペイロードだけを見る(ADR 0061 決定2)", async () => {
    const registryDir = await makeMainRegistry({
      "workspaces.yaml": "tidepool:\n  path: /home/pi/work/tidepool\n  review_allowed_commands:\n    - npm test\n",
    });
    const deps = await makeDeps(registryDir);

    await updateWorkspace({ name: "tidepool", notes: "run npm install first" }, deps);

    const entry = loadRegistry(registryDir, "purely-local").workspaces.tidepool;
    expect(entry?.notes).toBe("run npm install first");
    expect(entry?.review_allowed_commands).toEqual(["npm test"]);
  });

  it("空配列は確認なしでキーごと消える — 床を下げる向きに摩擦は置かない(ADR 0061 決定2)", async () => {
    const registryDir = await makeMainRegistry({
      "workspaces.yaml": "tidepool:\n  path: /home/pi/work/tidepool\n  review_allowed_commands:\n    - npm test\n",
    });
    const deps = await makeDeps(registryDir);

    await updateWorkspace({ name: "tidepool", review_allowed_commands: [] }, deps);

    expect(loadRegistry(registryDir, "purely-local").workspaces.tidepool).toEqual({
      path: "/home/pi/work/tidepool",
    });
  });

  it("文法違反のエントリは書き込み前に弾かれ、registry は読める状態のまま(ADR 0061 根拠5)", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);
    const before = git(registryDir, "rev-parse", "HEAD");

    await expect(
      updateWorkspace(
        { name: "tidepool", review_allowed_commands: ["npm test,rm -rf /"], confirm: true },
        deps,
      ),
    ).rejects.toThrow(InvalidReviewAllowedCommandError);
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(loadRegistry(registryDir, "purely-local").workspaces.tidepool?.review_allowed_commands).toBeUndefined();
  });
});

describe("updateWorkspace: allowed_domains の編集(issue #321 / ADR 0072)", () => {
  it("非空の設定は confirm なしでは allowed_domains_set を理由に拒む", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);

    await expect(
      updateWorkspace({ name: "tidepool", allowed_domains: ["registry.npmjs.org"] }, deps),
    ).rejects.toMatchObject({
      name: "WorkspaceConfirmationRequiredError",
      reasons: ["allowed_domains_set"],
    });
  });

  it("confirm: true 付きの設定が registry に着地する", async () => {
    const registryDir = await makeMainRegistry();
    const deps = await makeDeps(registryDir);

    await updateWorkspace(
      { name: "tidepool", allowed_domains: ["registry.npmjs.org"], confirm: true },
      deps,
    );

    expect(loadRegistry(registryDir, "purely-local").workspaces.tidepool?.allowed_domains).toEqual([
      "registry.npmjs.org",
    ]);
  });
});

it("updateWorkspace: 任意のサイトの取得は confirm なしでは web_fetch_any_site_set を理由に拒み、confirm 付きで保存し、ほかの欄の編集で消えず、false は confirm なしで欄を消す(ADR 0559 決定3)", async () => {
  const registryDir = await makeMainRegistry();
  const deps = await makeDeps(registryDir);
  const entry = () => loadRegistry(registryDir, "purely-local").workspaces.tidepool!;
  const accept = { name: "tidepool", web_fetch_any_site: true };

  await expect(updateWorkspace(accept, deps)).rejects.toMatchObject({
    name: "WorkspaceConfirmationRequiredError",
    reasons: ["web_fetch_any_site_set"],
  });
  expect(entry()).not.toHaveProperty("web_fetch_any_site");

  await updateWorkspace({ ...accept, confirm: true }, deps);
  await updateWorkspace({ name: "tidepool", notes: "run npm install first" }, deps);
  expect(entry()).toMatchObject({ web_fetch_any_site: true, notes: "run npm install first" });

  await updateWorkspace({ name: "tidepool", web_fetch_any_site: false }, deps);
  expect(entry()).not.toHaveProperty("web_fetch_any_site");
});

describe("updateWorkspace: 第三者の代理サーバの受容(ADR 0327 決定3)", () => {
  const SERVERS = {
    "proxied-servers/context7.yaml": "operator: third_party\ntools: {}\n",
    "proxied-servers/blender.yaml": "operator: self\ntools: {}\n",
  };

  it("空でない列は confirm なしでは accepted_third_party_servers_set を理由に拒み、confirm 付きで保存し、空の列は confirm なしで欄を消す", async () => {
    const registryDir = await makeMainRegistry(SERVERS);
    const deps = await makeDeps(registryDir);
    const entry = () => loadRegistry(registryDir, "purely-local").workspaces.tidepool!;
    const accept = { name: "tidepool", accepted_third_party_servers: ["context7"] };

    await expect(updateWorkspace(accept, deps)).rejects.toMatchObject({
      name: "WorkspaceConfirmationRequiredError",
      reasons: ["accepted_third_party_servers_set"],
    });
    expect(entry()).not.toHaveProperty("accepted_third_party_servers");

    await updateWorkspace({ ...accept, confirm: true }, deps);
    expect(entry().accepted_third_party_servers).toEqual(["context7"]);
    expect(listWorkspaceViews(deps, "configured").workspaces).toContainEqual(
      expect.objectContaining({ name: "tidepool", accepted_third_party_servers: ["context7"] }),
    );

    await updateWorkspace({ name: "tidepool", accepted_third_party_servers: [] }, deps);
    expect(entry()).not.toHaveProperty("accepted_third_party_servers");
  });

  it.each([
    ["*", "there is no wildcard"],
    ["ghost", "has no definition of this server"],
    ["blender", "operator is self"],
  ])("%s は confirm の有無に依らず、直せる誤りとして拒む", async (name, reason) => {
    const deps = await makeDeps(await makeMainRegistry(SERVERS));
    for (const confirm of [undefined, true]) {
      const refused = updateWorkspace({ name: "tidepool", accepted_third_party_servers: ["context7", name], confirm }, deps);
      await expect(refused).rejects.toMatchObject({ name: "InvalidAcceptedServerError", message: expect.stringContaining(reason) });
    }
  });
});

describe("updateWorkspace: checkout の位置に依存しない書き込み(ADR 0052 決定6 / issue #210)", () => {
  it("registry クローンが registry-edit タスクのブランチに居ても、編集がリモート main へ着地する", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    git(registryDir, "checkout", "-b", "task/registry-edit-1");
    const deps = { ...(await makeDeps(registryDir)), registry: { dir: registryDir, mode: "remote-backed" as const, homeId: TEST_BOARD_HOME } };

    await updateWorkspace({ name: "tidepool", notes: "a checkout of the tidepool repository" }, deps);

    expect(loadRegistry(registryDir, "remote-backed").workspaces.tidepool?.notes).toBe(
      "a checkout of the tidepool repository",
    );
    expect(git(registryDir, "log", "-1", "--format=%s", "refs/remotes/origin/main")).toBe(
      "update workspace tidepool via WebUI",
    );
    expect(git(registryDir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("task/registry-edit-1");
  });

  it("push が失敗すると致命 — リモートに編集が残らない(ADR 0052 決定1)", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    rejectRegistryPushes(registryDir);
    const deps = { ...(await makeDeps(registryDir)), registry: { dir: registryDir, mode: "remote-backed" as const, homeId: TEST_BOARD_HOME } };

    await expect(
      updateWorkspace({ name: "tidepool", notes: "a checkout of the tidepool repository" }, deps),
    ).rejects.toThrow(RegistryPushFailedError);

    expect(loadRegistry(registryDir, "remote-backed").workspaces.tidepool?.notes).not.toBe(
      "a checkout of the tidepool repository",
    );
  });
});

// ADR 0381 決定1・2: 保護は宣言 `repo` の網の行き先と registry clone の網の行き先で決まり、checkout の origin は読まない。
describe("workspaceProtectionReader: 宣言 repo による registry の床", () => {
  const registryRepo = "https://github.com/octocat/registry.git";

  async function registryWithOrigin(origin: string): Promise<string> {
    const dir = await makeMainRegistry();
    git(dir, "remote", "add", "origin", origin);
    return dir;
  }

  it("宣言が registry の repo なら、checkout の origin を別の repo へ向け替えても保護になる", async () => {
    const workspace = await makeWorkspace("declared-registry");
    git(workspace.path, "remote", "add", "origin", "https://github.com/octocat/other.git");

    expect(workspaceProtectionReader(await registryWithOrigin(registryRepo))({ repo: registryRepo }, workspace.path)).toEqual({
      reason: "registry_repository",
      repo: registryRepo,
    });
  });

  it("宣言が別の repo なら、checkout の origin が registry を指していても保護にならない", async () => {
    const workspace = await makeWorkspace("declared-other");
    git(workspace.path, "remote", "add", "origin", registryRepo);

    expect(
      workspaceProtectionReader(await registryWithOrigin(registryRepo))({ repo: "https://github.com/octocat/other.git" }, workspace.path),
    ).toBeUndefined();
  });

  it("綴りだけ違う宣言(ssh・.git なし・大文字小文字・相対 path)も同じ repo として保護になる", async () => {
    const read = workspaceProtectionReader(await registryWithOrigin(registryRepo));
    const path = await tempDir("tidepool-unread-checkout-");
    for (const repo of ["git@github.com:octocat/registry.git", "https://github.com/octocat/registry", "https://github.com/OctoCat/Registry.git"]) {
      expect(read({ repo }, path)).toMatchObject({ reason: "registry_repository" });
    }
    const local = join(dirname(path), "registry-remote.git");
    expect(workspaceProtectionReader(await registryWithOrigin(local))({ repo: "../registry-remote.git" }, path)).toMatchObject({
      reason: "registry_repository",
    });
  });

  it("registry clone の origin が読めなければ宣言を持つ workspace は保護になり、宣言の無い workspace は flag だけで決まる", async () => {
    const registryDir = await makeMainRegistry();
    const config = join(registryDir, ".git", "config");
    await rm(config);
    await symlink("missing-config", config);
    const workspace = await makeWorkspace("undeclared");
    git(workspace.path, "remote", "add", "origin", registryRepo);
    const read = workspaceProtectionReader(registryDir);

    expect(read({ repo: registryRepo }, workspace.path)).toEqual({ reason: "unreadable_registry_origin" });
    expect(read({}, workspace.path)).toBeUndefined();
    expect(read({ protected: true }, workspace.path)).toEqual({ reason: "flag" });
  });

  it("registry clone の Git config が FIFO を include していても、origin の読み取りを打ち切って保護する", async () => {
    const registryDir = await makeMainRegistry();
    const pipe = join(registryDir, "config-pipe");
    git(registryDir, "config", "--add", "include.path", pipe);
    execFileSync("mkfifo", [pipe]);

    expect(workspaceProtectionReader(registryDir)({ repo: registryRepo }, registryDir)).toEqual({ reason: "unreadable_registry_origin" });
  });
});

describe("listWorkspaceViews: 設定面の一覧(issue #57 フェーズ3)", () => {
  // ADR 0377 決定1: registry clone は workspace にならないので、一覧に盤面自身の clone の印は無い
  it("保護の計算結果と、それが registry の repo から来たときの理由を返す", async () => {
    const registryDir = await makeMainRegistry();
    const registryEdits = await makeWorkspace("registry-edits");
    const lagoon = await makeWorkspace("lagoon");
    const broken = await makeWorkspace("broken");
    const origin = "/srv/git/registry.git";
    git(registryDir, "remote", "add", "origin", origin);
    await writeFile(join(broken.path, ".git", "config"), "[broken\n");
    await writeFile(
      join(registryDir, "workspaces.yaml"),
      `registry-edits:\n  path: ${registryEdits.path}\n  repo: ${origin}\nlagoon:\n  path: ${lagoon.path}\n  branch: trunk\n  notes: run npm install\nbroken:\n  path: ${broken.path}\n`,
    );
    execFileSync(
      "git",
      ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-am", "self"],
      { cwd: registryDir },
    );

    const deps = await makeDeps(registryDir);

    expect(listWorkspaceViews(deps, "configured").workspaces).toEqual([
      { name: "registry-edits", path: registryEdits.path, repo: origin, protected: true, protectionReason: "registry_repository" },
      {
        name: "lagoon",
        path: lagoon.path,
        branch: "trunk",
        notes: "run npm install",
        protected: false,
      },
      { name: "broken", path: broken.path, protected: false },
    ]);
  });

  // ADR 0082 決定1/2: 規約導出の着地先を人間に見せるための基点は、一覧の属性として
  // 返る。出所を添えるのは「意図した設定」と「未設定の既定」を区別させるため。
  it("基点ディレクトリを出所つきで返す", async () => {
    const deps = await makeDeps(await makeMainRegistry());

    expect(listWorkspaceViews(deps, "configured").workspacesBaseDir).toEqual({
      path: deps.workspacesBaseDir,
      source: "configured",
    });
    expect(listWorkspaceViews(deps, "default").workspacesBaseDir).toEqual({
      path: deps.workspacesBaseDir,
      source: "default",
    });
  });
});

// ADR 0395 決定2 を ADR 0391 決定1〜3 の順で書く扉: registry に届かなければ、足した remote を外し、覚えた値を前の値へ畳む
describe("updateWorkspace: 出元 repo の書き込みの巻き戻し", () => {
  it("registry の push が落ちると、remote を前の状態へ戻し、宣言を変えず、次の検査は Quarantine なしに通る", async () => {
    const { registryDir, publish } = await makeRemoteBackedRegistry();
    const checkout = await makeWorkspace("lagoon");
    publish("workspaces.yaml", `lagoon:\n  path: ${JSON.stringify(checkout.path)}\n  repo: https://github.com/acme/lagoon.git\n`, "add lagoon");
    rejectRegistryPushes(registryDir);
    const github = new FakeGitHubClient();
    github.scriptRepositoryIdAndParent("acme/fork", "acme/lagoon");
    const deps = { ...(await makeDeps(registryDir)), registry: { dir: registryDir, mode: "remote-backed" as const, homeId: TEST_BOARD_HOME }, github };
    const declared = () => resolveExecutionWorkspace(loadRegistry(registryDir, "remote-backed"), "lagoon", "lagoon", deps.workspacesBaseDir);

    await expect(updateWorkspace({ name: "lagoon", head_repo: "acme/fork", confirm: true }, deps)).rejects.toThrow(RegistryPushFailedError);

    expect(git(checkout.path, "remote")).toBe("");
    expect(declared().head_repo).toBeUndefined();
    expect(workspaceHeadRepoDestination(withRememberedRepoCheck(deps.db, declared(), () => new Date(0)))).toBeUndefined();
    expect(quarantineQuestion(deps.db, "workspace", "lagoon")).toBeUndefined();
  });
});

/** setup のみ: 決まった id の決着した task の行。`declaration` は pickup が記録した宣言で、無ければ記録は NULL。 */
function recordedTask(db: Db, id: string, declaration?: Parameters<typeof stampTaskRecord>[2]) {
  db.prepare(
    "INSERT INTO tasks (id, type, status, title, purpose, completion_criteria, workspace, sort_key, created_at) VALUES (?, 'work', 'cancelled', 't', 'p', 'c', 'lagoon', 1, '2026-12-29T00:00:00.000Z')",
  ).run(id);
  if (declaration) stampTaskRecord(db, id, declaration);
}

// ADR 0395 決定3: 出元 repo が宣言されたとき、扉が `task/*` を出元 repo へ送る(送るのは1本ずつ)。issue #3563: 失敗しても宣言は残り、同じ値をもう一度
// 通せば送り直す。出元 repo は GitHub の名前なので、盤面が組んだ網の行き先を shim で手元の bare へ回す
describe("updateWorkspace: タスクブランチを出元 repo へ送る", { timeout: GIT_FIXTURE_TEST_TIMEOUT }, () => {
  async function headRepoBoard() {
    const checkout = await makeWorkspace("lagoon");
    const registryDir = await makeMainRegistry({ "workspaces.yaml": `lagoon:\n  path: ${JSON.stringify(checkout.path)}\n  repo: https://github.com/acme/lagoon.git\n` });
    git(registryDir, "remote", "add", "origin", "https://github.com/acme/registry.git");
    const github = new FakeGitHubClient();
    github.scriptRepositoryIdAndParent("acme/fork", "acme/lagoon");
    const broker = await startFakeBroker((request) => issuedToken(`token-for-${request.repo}`));
    onTestFinished(() => broker.close());
    const tokenFile = join(await tempDir("tidepool-token-"), "token");
    await writeFile(tokenFile, "gho_test\n");
    await chmod(tokenFile, 0o600);
    const deps = { ...(await makeDeps(registryDir)), github, githubAuth: new GitHubAuth(tokenFile, broker.url) };
    const entry = () => loadRegistry(registryDir, "purely-local").workspaces.lagoon!;
    const workspace = { name: "lagoon", path: checkout.path, repo: "https://github.com/acme/lagoon.git" };
    // 着地の最初の撮りは pickup の開く前の項を撃つ(ADR 0399 決定7)—— 宣言の repo を指す origin を持つ checkout
    git(checkout.path, "remote", "add", "origin", workspace.repo);
    git(checkout.path, "branch", "task/aaa");
    git(checkout.path, "branch", "task/bbb");
    for (const id of ["aaa", "bbb"]) recordedTask(deps.db, id, workspace);
    git(checkout.path, "branch", "feature");
    const sha = git(checkout.path, "rev-parse", "main");
    // fork の task/aaa は盤面の知らない履歴にある —— non-fast-forward で拒まれる
    const fork = await tempDir("tidepool-fork-");
    git(fork, "init", "--bare", "-b", "main");
    const outside = await tempDir("tidepool-outside-");
    git(outside, "init", "-b", "main");
    git(outside, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "diverged on the fork");
    git(outside, "push", fork, "main:refs/heads/task/aaa");
    const diverged = git(fork, "rev-parse", "task/aaa");
    const calls = await shimGit({ route: ["https://github.com/acme/fork.git", fork] });
    return {
      deps, entry, workspace, sha, fork, diverged, calls,
      set: () => updateWorkspace({ name: "lagoon", head_repo: "acme/fork", confirm: true }, deps),
      forkBranches: () => git(fork, "for-each-ref", "--format=%(refname:lstrip=2) %(objectname)", "refs/heads/"),
    };
  }

  it("タスクブランチだけを1本ずつ出元 repo の token で送り、送れなかったタスクブランチがあっても宣言は残り、同じ値をもう一度通すと送り直す", async () => {
    const { entry, workspace, sha, fork, diverged, calls, set, forkBranches } = await headRepoBoard();

    const failed = await set().then(() => undefined, (e: Error) => e);

    expect(failed).toBeInstanceOf(HeadRepoTaskBranchesNotSentError);
    expect(failed?.message).toMatch(
      /^The head repo acme\/fork of workspace lagoon was saved, but these task branches were not sent to it: task\/aaa \(.+\)\. Set the same head repo again to send them\.$/s,
    );
    expect(entry().head_repo).toBe("acme/fork");
    expect(forkBranches()).toBe(`task/aaa ${diverged}\ntask/bbb ${sha}`);
    // origin の写しは書かない
    expect(git(workspace.path, "for-each-ref", "refs/remotes/origin/")).toBe("");
    expect(calls().filter(({ args }) => args.includes("push")).map(({ args, env }) => [args.at(-1), env.GH_TOKEN])).toEqual([
      [`${sha}:refs/heads/task/aaa`, "token-for-acme/fork"],
      [`${sha}:refs/heads/task/bbb`, "token-for-acme/fork"],
    ]);

    // ADR 0395 Status 追記: task/bbb は送った記録があるので送らない —— 送るのは記録の無い task/aaa だけ
    git(fork, "update-ref", "-d", "refs/heads/task/aaa");
    const before = calls().length;
    await set();

    expect(entry().head_repo).toBe("acme/fork");
    expect(forkBranches()).toBe(`task/aaa ${sha}\ntask/bbb ${sha}`);
    expect(pushedRefs(calls, before)).toEqual([`${sha}:refs/heads/task/aaa`]);
  });

  // ADR 0395 Status 追記(#3605): 写しのあるタスクブランチは盤面が一度送ったもので、扉は送り直さない —— 人間の巻き戻しを fast-forward で戻さない
  it.each([false, true])("送れたタスクブランチを出元 repo で祖先へ戻してから同じ値で宣言し直しても、扉は写しの無いタスクブランチだけを送り、戻したブランチは動かない(送った後に local が進んだ = %s)", async (advanced) => {
    const { workspace, sha, fork, calls, set } = await headRepoBoard();
    const sent = commitOn(workspace, sha, "sent");
    git(workspace.path, "update-ref", "refs/heads/task/bbb", sent);
    await expect(set()).rejects.toBeInstanceOf(HeadRepoTaskBranchesNotSentError);
    expect(git(fork, "rev-parse", "task/bbb")).toBe(sent);
    if (advanced) git(workspace.path, "update-ref", "refs/heads/task/bbb", commitOn(workspace, sent, "after the send"));
    git(fork, "update-ref", "refs/heads/task/bbb", sha);
    const before = calls().length;

    const again = await set().then(() => undefined, (e: Error) => e);

    expect(again?.message).toMatch(/these task branches were not sent to it: task\/aaa \(.+\)\. Set the same head repo again/s);
    expect(pushedRefs(calls, before)).toEqual([`${sha}:refs/heads/task/aaa`]);
    expect(git(fork, "rev-parse", "task/bbb")).toBe(sha);
  });

  /** 出元 repo へ送った記録の loose な file —— 在り処は、読める記録のどれかから引く。 */
  const recordFile = (path: string, branch: string) =>
    join(path, ".git", git(path, "for-each-ref", "--format=%(refname)", "refs/head-repo-pushed/").split("\n")[0]!.replace(/task\/.*$/, branch));

  // ADR 0427 決定1: 壊れた記録を「まだ送っていない」と読んで送り直せば、人間の巻き戻しを上書きする
  it.each(FORMS)("送った記録が%sで読めなければ、同じ値の宣言し直しは1つも push せず、宣言は保存されたが送らなかったと、壊れた ref を名指して言う", async (_, breaks) => {
    const { workspace, sha, fork, calls, set } = await headRepoBoard();
    git(workspace.path, "update-ref", "refs/heads/task/bbb", commitOn(workspace, sha, "sent"));
    git(fork, "update-ref", "-d", "refs/heads/task/aaa");
    await set();
    git(fork, "update-ref", "refs/heads/task/bbb", sha);
    breaks(workspace, recordFile(workspace.path, "task/bbb").slice(join(workspace.path, ".git/").length));
    const before = calls().length;

    const again = await set().then(() => undefined, (e: Error) => e);

    expect(again).toBeInstanceOf(HeadRepoTaskBranchesNotSentError);
    expect(again?.message).toMatch(/^The head repo acme\/fork of workspace lagoon was saved, but no task branch was sent to it: git could not read .+refs\/head-repo-pushed\/.+\/task\/bbb.*\. Repair it by hand first\. Set the same head repo again to send them\.$/s);
    expect(pushedRefs(calls, before)).toEqual([]);
    expect(git(fork, "rev-parse", "task/bbb")).toBe(sha);
  });

  // ADR 0427 決定1: 一覧から落ちたタスクブランチを送らないまま、成功と返さない
  it.each(FORMS.flatMap(([form, breaks]) => [[form, "まだ送っていない", breaks, false] as const, [form, "送り済みの", breaks, true] as const]))(
    "%sで読めない%sタスクブランチがあれば、扉は1つも push せずにそれを名指し、直して同じ値をもう一度通すと残りを送る",
    async (_form, _state, breaks, sent) => {
      const { entry, workspace, sha, fork, calls, set } = await headRepoBoard();
      git(fork, "update-ref", "-d", "refs/heads/task/aaa");
      if (sent) await set();
      const repair = breaks(workspace, "refs/heads/task/aaa");
      const before = calls().length;

      const refused = await set().then(() => undefined, (e: Error) => e);

      expect(refused).toBeInstanceOf(HeadRepoTaskBranchesNotSentError);
      expect(refused?.message).toMatch(/was saved, but no task branch was sent to it: git could not read .+refs\/heads\/task\/aaa.*\. Repair it by hand first\. Set the same head repo again to send them\.$/s);
      expect(entry().head_repo).toBe("acme/fork");
      expect(pushedRefs(calls, before)).toEqual([]);

      repair();
      await set();
      expect(pushedRefs(calls, before)).toEqual(sent ? [] : [`${sha}:refs/heads/task/aaa`, `${sha}:refs/heads/task/bbb`]);
    },
  );

  // ADR 0526 決定3: 行き先の無い symref は、読もうとしている ref 自身のときだけ読めないに数える
  it("行き先の無い `origin/HEAD` が残る checkout でも、扉はタスクブランチを送る", async () => {
    const { workspace, sha, fork, set, forkBranches } = await headRepoBoard();
    git(fork, "update-ref", "-d", "refs/heads/task/aaa");
    git(workspace.path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/renamed-away");

    await set();

    expect(forkBranches()).toBe(`task/aaa ${sha}\ntask/bbb ${sha}`);
  });

  // issue #5149: 読み返せないのは送った後 —— 送れたタスクブランチを「送れなかった」と言わない
  it.each([false, true])("送った後に記録を読み返せなければ、送ったが盤面が ref を確かめられなかったと言い、撃ち直しは送れたものを送り直さない(送れなかったタスクブランチもある = %s)", async (someRejected) => {
    const { deps, entry, workspace, sha, fork, calls, set } = await headRepoBoard();
    git(workspace.path, "branch", "task/ccc");
    recordedTask(deps.db, "ccc", workspace);
    if (!someRejected) git(fork, "update-ref", "-d", "refs/heads/task/aaa");
    // the push of task/ccc is the last: its hook spoils the record that the board wrote for task/bbb
    const hook = join(fork, "hooks", "post-receive");
    await writeFile(hook, `#!/bin/sh\ngrep -q task/ccc || exit 0\nfor f in $(find '${workspace.path}/.git/refs' -path '*/task/bbb' ! -path '*/refs/heads/*'); do echo garbage > "$f"; done\n`);
    await chmod(hook, 0o755);

    const failed = await set().then(() => undefined, (e: Error) => e);

    expect(entry().head_repo).toBe("acme/fork");
    expect(git(fork, "rev-parse", "task/bbb", "task/ccc")).toBe(`${sha}\n${sha}`);
    expect(failed?.message).toMatch(
      someRejected
        ? /^The head repo acme\/fork of workspace lagoon was saved, but these task branches were not sent to it: task\/aaa \(.+\)\. The board could not confirm the refs it wrote for the rest: git could not read .+\/task\/bbb\)\. Set the same head repo again/s
        : /^The head repo acme\/fork of workspace lagoon was saved and its task branches were sent to it, but the board could not confirm the refs it wrote for them: git could not read .+\/task\/bbb\)\.$/s,
    );

    await writeFile(recordFile(workspace.path, "task/bbb"), `${sha}\n`);
    git(fork, "update-ref", "-d", "refs/heads/task/aaa");
    const before = calls().length;
    await set();
    expect(pushedRefs(calls, before)).toEqual(someRejected ? [`${sha}:refs/heads/task/aaa`] : []);
  });

  // ADR 0395 Status 追記(#3605): 送った後に出元 repo で消されたタスクブランチは人間が消したもの —— 扉は作り直さない
  it("送れたタスクブランチを出元 repo で消してから同じ値で宣言し直しても、扉はそれを作り直さない", async () => {
    const { fork, set, forkBranches, diverged } = await headRepoBoard();
    await expect(set()).rejects.toBeInstanceOf(HeadRepoTaskBranchesNotSentError);
    git(fork, "update-ref", "-d", "refs/heads/task/bbb");

    await expect(set()).rejects.toThrow(/these task branches were not sent to it: task\/aaa \(.+\)\. Set/s);

    expect(forkBranches()).toBe(`task/aaa ${diverged}`);
  });

  // ADR 0243: 記録は口を通る —— 扉が書いた記録は基準に入り、次の比較は Quarantine を立てない
  it("基準があっても、扉が送ったタスクブランチの記録で次の比較は違反にならない", async () => {
    const { deps, workspace, set } = await headRepoBoard();
    const now = () => new Date();
    compareRefsBeforeLanding(deps.db, workspace, { resolveRegistered: undefined, now: now() });

    await expect(set()).rejects.toBeInstanceOf(HeadRepoTaskBranchesNotSentError);

    compareRefsBeforeLanding(deps.db, { ...workspace, head_repo: "acme/fork" }, { resolveRegistered: undefined, now: now() });
    expect(quarantineQuestion(deps.db, "workspace", "lagoon")).toBeUndefined();
  });

  /** 扉が acme/fork から another/fork への変更を予告・remote・registry の commit まで書き、最後の畳みの前に死んだ形。 */
  function dieChangingToAnotherFork(deps: Awaited<ReturnType<typeof headRepoBoard>>["deps"], workspace: { name: string; path: string; repo: string }) {
    announceHeadRepo(deps.db, { ...workspace, head_repo: "acme/fork" }, { repo: "another/fork", id: "2002" });
    git(workspace.path, "remote", "set-url", "head-repo", "https://github.com/another/fork.git");
    setWorkspaceEntry(deps.registry.dir, "lagoon", "head_repo", "another/fork");
  }

  // ADR 0422 決定5: 扉が途中で死んだ変更は、行き先の検査が人間を待たずに畳む。畳みは前の fork の記録を消さない(決定2)
  it("扉が registry の commit まで書いて死んだ変更が畳まれても、A へ戻る扉は A で消されたブランチを送り直さない", async () => {
    const { deps, workspace, sha, fork, set } = await headRepoBoard();
    await expect(set()).rejects.toBeInstanceOf(HeadRepoTaskBranchesNotSentError);
    git(fork, "update-ref", "-d", "refs/heads/task/bbb");
    dieChangingToAnotherFork(deps, workspace);

    await expect(set()).rejects.toThrow(/these task branches were not sent to it: task\/aaa \(.+\)\. Set/s);
    expect(git(fork, "for-each-ref", "refs/heads/task/bbb")).toBe("");
    expect(git(fork, "rev-parse", "task/aaa")).not.toBe(sha);
  });

  // 扉の最後の畳みが落ちても扉はエラーを返すだけ —— 残った予告は行き先の検査が人間を待たずに畳む(ADR 0422 決定5)
  it("扉の最後の畳みが落ちると、扉は Quarantine を立てずにエラーを返す", async () => {
    const { deps, entry, set } = await headRepoBoard();
    await expect(set()).rejects.toBeInstanceOf(HeadRepoTaskBranchesNotSentError);
    await anotherFork(deps);
    // 畳み(予告の2値を1値へ書く)だけを落とす
    deps.db.exec(`CREATE TRIGGER fold_fails BEFORE UPDATE OF remembered_head_repo ON workspace_state WHEN NEW.remembered_head_repo NOT LIKE '[%'
      BEGIN SELECT RAISE(ABORT, 'the fold failed'); END`);

    await expect(updateWorkspace({ name: "lagoon", head_repo: "another/fork", confirm: true }, deps)).rejects.toThrow("the fold failed");

    expect(entry().head_repo).toBe("another/fork");
    expect(quarantineQuestion(deps.db, "workspace", "lagoon")).toBeUndefined();
  });

  // ADR 0376 決定6 / ADR 0395 Status 追記(#3605): 扉は写しのあるタスクブランチを送らないので、収束が text D2 で止めた巻き戻しを上書きしない
  it("convergence refuses to overwrite a rewind of a task branch sent only by publish, and declaring the same head repo again leaves the rewind for retry to keep refusing", async () => {
    const { deps, workspace, sha, fork, set } = await headRepoBoard();
    const { clock } = deps;
    git(workspace.path, "update-ref", "refs/remotes/origin/main", sha);
    const work = landingWork(deps.db, clock, workspace.name);
    checkoutTaskBranch(deps.db, workspace, work.id);
    commitWork(workspace.path, "feature.txt", "ready\n");
    git(workspace.path, "checkout", "main");
    finish(deps.db, clock, work);
    const branch = `refs/heads/task/${work.id}`;
    const pushed = git(workspace.path, "rev-parse", branch);
    await expect(set()).rejects.toBeInstanceOf(HeadRepoTaskBranchesNotSentError);
    expect(git(fork, "rev-parse", branch)).toBe(pushed);
    git(fork, "update-ref", branch, sha);
    const landing = createLanding({ ...deps, defaultAgentName: "tako", workspace: { ...workspace, head_repo: "acme/fork" } });

    await expect(convergeOn(landing, work.id)).resolves.toMatchObject({
      kind: "failed", reason: "promotion_failed", error: expect.stringContaining(`head repo acme/fork's task/${work.id} was rewound`),
    });

    expect(git(fork, "rev-parse", branch)).toBe(sha);
    expect(deps.github.requests).toEqual([]);

    await expect(set()).rejects.toThrow(/these task branches were not sent to it: task\/aaa \(.+\)\. Set/s);

    expect(git(fork, "rev-parse", branch)).toBe(sha);
    const [failure] = promotionFailures(deps.db, work.id);
    await expect(answerPromotion(deps.db, clock, landing, { ...workspace, head_repo: "acme/fork" }, failure!, "retry"))
      .rejects.toThrow(`head repo acme/fork's task/${work.id} was rewound`);
    expect(git(fork, "rev-parse", branch)).toBe(sha);
    expect(deps.github.requests).toEqual([]);
  });

  /** 2つ目の fork `another/fork`(空の bare)を shim で回し、親を宣言の repo にする。 */
  async function anotherFork(deps: Awaited<ReturnType<typeof headRepoBoard>>["deps"]) {
    const other = await tempDir("tidepool-another-fork-");
    git(other, "init", "--quiet", "--bare", "-b", "main");
    await shimGit({ route: ["https://github.com/another/fork.git", other] });
    deps.github.scriptRepositoryIdAndParent("another/fork", "acme/lagoon");
    return other;
  }
  const declare = (deps: Awaited<ReturnType<typeof headRepoBoard>>["deps"], head_repo: string) =>
    updateWorkspace({ name: "lagoon", head_repo, confirm: true }, deps).catch((err: Error) => {
      if (!(err instanceof HeadRepoTaskBranchesNotSentError)) throw err;
    });
  /** `parent` の上の空の commit。 */
  const commitOn = (workspace: { path: string }, parent: string, message: string) =>
    git(workspace.path, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit-tree", "-p", parent, "-m", message, `${parent}^{tree}`);
  const pushedRefs = (calls: Awaited<ReturnType<typeof headRepoBoard>>["calls"], from: number) =>
    calls().slice(from).filter(({ args }) => args.includes("push")).map(({ args }) => args.at(-1));

  /** done の根を1本作り、その task/<root> を返す。 */
  function doneRoot(deps: Awaited<ReturnType<typeof headRepoBoard>>["deps"], workspace: { name: string; path: string; repo: string }, sha: string, clock: FakeClock) {
    git(workspace.path, "update-ref", "refs/remotes/origin/main", sha);
    const work = landingWork(deps.db, clock, workspace.name);
    checkoutTaskBranch(deps.db, workspace, work.id);
    commitWork(workspace.path, "feature.txt", "ready\n");
    git(workspace.path, "checkout", "main");
    finish(deps.db, clock, work);
    return { work, branch: `refs/heads/task/${work.id}` };
  }

  // ADR 0422 決定1・2(#3851 の観測): 前に使った fork へ戻る扉も、外した後に置き直す扉も、A で祖先へ戻したタスクブランチを送り直さない
  it.each([
    ["A → B → A", "another/fork"],
    ["外す → A", ""],
  ])("%s と宣言し直しても、A で祖先へ戻したタスクブランチを扉は fast-forward で戻さない", async (_, between) => {
    const { deps, workspace, sha, fork, calls } = await headRepoBoard();
    const sent = commitOn(workspace, sha, "sent");
    git(workspace.path, "update-ref", "refs/heads/task/bbb", sent);
    await declare(deps, "acme/fork");
    expect(git(fork, "rev-parse", "task/bbb")).toBe(sent);
    git(fork, "update-ref", "refs/heads/task/bbb", sha);
    if (between) await anotherFork(deps);
    await declare(deps, between);
    const before = calls().length;

    await declare(deps, "acme/fork");

    expect(git(fork, "rev-parse", "task/bbb")).toBe(sha);
    expect(pushedRefs(calls, before)).toEqual([`${sha}:refs/heads/task/aaa`]);
  });

  // ADR 0422 帰結の未測定: PR の記録のある根の task/<root> を、戻った扉が記録無しに PR の head へ送らない
  it("A → B → A の後、PR の記録のある根の task/<root> を扉は A へ送らない", async () => {
    const { deps, workspace, sha, fork, calls } = await headRepoBoard();
    const { clock } = deps;
    const { work, branch } = doneRoot(deps, workspace, sha, clock);
    await declare(deps, "acme/fork");
    const landing = createLanding({ ...deps, defaultAgentName: "tako", workspace: { ...workspace, head_repo: "acme/fork" } });
    await expect(convergeOn(landing, work.id)).resolves.toMatchObject({ kind: "landed", form: "pull_request_opened" });
    const prHead = git(fork, "rev-parse", branch);
    // 盤面がまだ push していない内容(修理など)が local に載る
    git(workspace.path, "checkout", "--quiet", `task/${work.id}`);
    commitWork(workspace.path, "repair.txt", "later\n");
    git(workspace.path, "checkout", "--quiet", "main");
    await anotherFork(deps);
    await declare(deps, "another/fork");
    const before = calls().length;

    await declare(deps, "acme/fork");

    expect(git(fork, "rev-parse", branch)).toBe(prHead);
    expect(pushedRefs(calls, before)).toEqual([`${sha}:refs/heads/task/aaa`]);
  });

  // ADR 0422 決定2 / ADR 0376 決定6: A → B → A の後も、PR の無い根の巻き戻しを収束は text D2 で止め、push しない
  it.each([
    ["A を巻き戻してから B → A", "before-return"],
    ["B → A の後で A を巻き戻す", "after-return"],
    ["A を巻き戻してから B → A、戻る扉の送出は網で落ちる", "door-push-fails"],
  ])("A → B → A の後の PR の無い根の巻き戻しを、収束は text D2 で止める(%s)", async (_, when) => {
    const { deps, workspace, sha, fork, calls } = await headRepoBoard();
    const { clock } = deps;
    const { work, branch } = doneRoot(deps, workspace, sha, clock);
    await declare(deps, "acme/fork");
    expect(git(fork, "rev-parse", branch)).not.toBe(sha);
    if (when !== "after-return") git(fork, "update-ref", branch, sha);
    await anotherFork(deps);
    await declare(deps, "another/fork");
    const before = calls().length;
    const path = process.env.PATH;
    if (when === "door-push-fails") await shimGit({ fails: ["push", "network down"] });
    await declare(deps, "acme/fork");
    process.env.PATH = path;
    const doorPushed = pushedRefs(calls, before);
    // 戻る扉の送出が落ちた形は、扉が fork を動かしていないことを確かめて、収束だけの経路を測る
    if (when === "door-push-fails") expect(git(fork, "rev-parse", branch)).toBe(sha);
    if (when === "after-return") git(fork, "update-ref", branch, sha);
    const landing = createLanding({ ...deps, defaultAgentName: "tako", workspace: { ...workspace, head_repo: "acme/fork" } });

    await expect(convergeOn(landing, work.id)).resolves.toMatchObject({
      kind: "failed", reason: "promotion_failed", error: expect.stringContaining(`head repo acme/fork's task/${work.id} was rewound`),
    });

    expect(git(fork, "rev-parse", branch)).toBe(sha);
    expect(deps.github.requests).toEqual([]);
    if (when !== "door-push-fails") expect(doorPushed).toEqual([`${sha}:refs/heads/task/aaa`]);
  });

  // ADR 0422 決定3: 記録は checkout に属し、削除の扉と登録し直しでも消えない
  it("workspace を削除して登録し直し、同じ fork を宣言しても、A で祖先へ戻したタスクブランチを扉は戻さない", async () => {
    const { deps, workspace, sha, fork, calls } = await headRepoBoard();
    const sent = commitOn(workspace, sha, "sent");
    git(workspace.path, "update-ref", "refs/heads/task/bbb", sent);
    await declare(deps, "acme/fork");
    git(fork, "update-ref", "refs/heads/task/bbb", sha);
    const none = () => [];
    await deleteWorkspace({ name: "lagoon", confirm: true }, {
      ...deps, countUnsettledTasks: () => 0, listAwaitingLandingTaskIds: none, listUnpushedPrRootIds: none, listLandingInProgressTaskIds: none,
      listMergedPrRootIdsWithUnfinishedLanding: none, listPrRootIdsLackingUnpushedContent: none,
    });
    await createWorkspace({ name: "lagoon", mode: "register", path: workspace.path, confirm: true }, deps);
    const before = calls().length;

    await declare(deps, "acme/fork");

    expect(git(fork, "rev-parse", "task/bbb")).toBe(sha);
    expect(pushedRefs(calls, before)).toEqual([`${sha}:refs/heads/task/aaa`]);
  });

  /** 同じ checkout を、削除の扉 → 登録の扉で acme/other の `lagoon` として登録し直し、その fork 2つを shim で回す。 */
  async function reRegisterAsOther({ deps, workspace }: Awaited<ReturnType<typeof headRepoBoard>>) {
    const none = () => [];
    await deleteWorkspace({ name: "lagoon", confirm: true }, {
      ...deps, countUnsettledTasks: () => 0, listAwaitingLandingTaskIds: none, listUnpushedPrRootIds: none, listLandingInProgressTaskIds: none,
      listMergedPrRootIdsWithUnfinishedLanding: none, listPrRootIdsLackingUnpushedContent: none,
    });
    git(workspace.path, "remote", "set-url", "origin", "https://github.com/acme/other.git");
    await createWorkspace({ name: "lagoon", mode: "register", path: workspace.path, confirm: true }, deps);
    for (const fork of ["one/fork", "two/fork"]) {
      const bare = await tempDir("tidepool-other-fork-");
      git(bare, "init", "--quiet", "--bare", "-b", "main");
      await shimGit({ route: [`https://github.com/${fork}.git`, bare] });
      deps.github.scriptRepositoryIdAndParent(fork, "acme/other", fork === "one/fork" ? "11" : "12");
    }
    return { ...workspace, repo: "https://github.com/acme/other.git" };
  }

  // ADR 0419 決定7: 旧い repo を記録した task のブランチは新しい repo の fork へ運ばれず、送らなかったことはエラーにしない
  it("同じ checkout を別の repo で登録し直した名前で出元 repo を設定しても差し替えても、扉は旧い repo を記録した task のブランチを送らず、エラーも返さない", async () => {
    const board = await headRepoBoard();
    const { deps, workspace, sha, calls } = board;
    const other = await reRegisterAsOther(board);
    git(workspace.path, "branch", "task/ccc");
    recordedTask(deps.db, "ccc", other);

    for (const head_repo of ["one/fork", "two/fork"]) {
      const before = calls().length;
      await updateWorkspace({ name: "lagoon", head_repo, confirm: true }, deps);
      expect(pushedRefs(calls, before)).toEqual([`${sha}:refs/heads/task/ccc`]);
    }
  });

  // ADR 0419 決定7: 比較は fail-closed —— 記録の無いものは送らず、どの宣言とも一致する purely-local の記録は送る(ADR 0399 決定3)
  it("扉は task の行の無いブランチも記録が NULL の task のブランチも送らず、エラーも返さない。purely-local を記録した task のブランチは送る", async () => {
    const { deps, workspace, sha, calls } = await headRepoBoard();
    await anotherFork(deps);
    for (const id of ["local", "norecord", "norow"]) git(workspace.path, "branch", `task/${id}`);
    recordedTask(deps.db, "local", { name: "lagoon", path: workspace.path });
    recordedTask(deps.db, "norecord");

    await updateWorkspace({ name: "lagoon", head_repo: "another/fork", confirm: true }, deps);

    expect(pushedRefs(calls, 0)).toEqual(["aaa", "bbb", "local"].map((id) => `${sha}:refs/heads/task/${id}`));
  });

  // ADR 0419 決定7: 出元 repo の記録の食い違いは根の着地が比べる
  it("出元 repo の記録だけが食い違う task のブランチは、出元 repo を差し替えると新しい出元 repo へ送られる", async () => {
    const { deps, sha } = await headRepoBoard();
    recordHeadRepo(deps.db, "bbb", { key: "acme/fork", url: "https://github.com/acme/fork.git" });
    const other = await anotherFork(deps);

    await updateWorkspace({ name: "lagoon", head_repo: "another/fork", confirm: true }, deps);

    expect(git(other, "rev-parse", "task/bbb")).toBe(sha);
  });

  // ADR 0422 決定4: 鍵は repo id —— 改名は同じ fork、作り直しは別の fork。決定2: 宣言中の fork に記録の無いブランチは初めての送出
  it("名前を変えた fork(同じ id)へは送り直さず、B の間にできたブランチは戻った A へ初めて送り、作り直した fork(違う id)へは全部を送る", async () => {
    const { deps, workspace, sha, fork, calls } = await headRepoBoard();
    deps.github.scriptRepositoryIdAndParent("acme/fork", "acme/lagoon", "7");
    await declare(deps, "acme/fork");
    git(fork, "update-ref", "-d", "refs/heads/task/bbb");
    await anotherFork(deps);
    await declare(deps, "another/fork");
    git(workspace.path, "branch", "task/ccc");
    recordedTask(deps.db, "ccc", workspace);
    await shimGit({ route: ["https://github.com/acme/renamed.git", fork] });
    deps.github.scriptRepositoryIdAndParent("acme/renamed", "acme/lagoon", "7");
    let before = calls().length;

    await declare(deps, "acme/renamed");

    expect(pushedRefs(calls, before)).toEqual([`${sha}:refs/heads/task/aaa`, `${sha}:refs/heads/task/ccc`]);
    expect(git(fork, "for-each-ref", "refs/heads/task/bbb")).toBe("");

    const recreated = await tempDir("tidepool-recreated-fork-");
    git(recreated, "init", "--quiet", "--bare", "-b", "main");
    await shimGit({ route: ["https://github.com/acme/renamed.git", recreated] });
    deps.github.scriptRepositoryIdAndParent("acme/renamed", "acme/lagoon", "8");
    before = calls().length;

    await declare(deps, "acme/renamed");

    expect(pushedRefs(calls, before)).toEqual([`${sha}:refs/heads/task/aaa`, `${sha}:refs/heads/task/bbb`, `${sha}:refs/heads/task/ccc`]);
    expect(git(recreated, "rev-parse", "task/bbb")).toBe(sha);
  });

  // ADR 0422 決定2: 覚えた id が無ければ push せず、行き先の検査が workspace を1回止める(ADR 0403 決定4)。出口は扉での宣言し直し
  it("覚えた id が無いと行き先の検査が止め、扉で同じ fork を宣言し直すと id を読み直して通り、送った記録はそのまま効く", async () => {
    const { deps, workspace, sha, fork, calls, set } = await headRepoBoard();
    await expect(set()).rejects.toBeInstanceOf(HeadRepoTaskBranchesNotSentError);
    git(fork, "update-ref", "-d", "refs/heads/task/bbb");
    deps.db.prepare("UPDATE workspace_state SET remembered_head_repo_id = NULL WHERE name = ?").run("lagoon");
    const check = () => workspaceHeadRepoDestination(withRememberedRepoCheck(deps.db, { ...workspace, head_repo: "acme/fork" }, () => new Date()));

    expect(check).toThrow(new WorkspaceRepoMismatchError(
      "workspace lagoon's head repo acme/fork has no repository id the board remembers, so the board does not push to it. Set the head repo again in the workspace settings, and answer.",
    ));
    const before = calls().length;

    await expect(set()).rejects.toThrow(/these task branches were not sent to it: task\/aaa \(.+\)\. Set/s);

    expect(check()?.source).toBe("acme/fork");
    expect(pushedRefs(calls, before)).toEqual([`${sha}:refs/heads/task/aaa`]);
    expect(git(fork, "for-each-ref", "refs/heads/task/bbb")).toBe("");
  });

  // ADR 0422 決定4: id は記録の ref の名前に入る —— GitHub の読みが使える id を返さなければ、扉は親の読めないときと同じく拒む
  it("GitHub の読みが使える repo id を返さなければ、扉は出元 repo を拒み、宣言も remote も変えず、何も送らない", async () => {
    const { deps, entry, workspace, calls, set } = await headRepoBoard();
    deps.github.scriptRepositoryIdAndParent("acme/fork", "acme/lagoon", new Error("`gh api repos/acme/fork` returned no repository id: ../x"));

    await expect(set()).rejects.toThrow(new HeadRepoRejectedError(
      "the parent of head repo acme/fork could not be read from GitHub, so it is refused (`gh api repos/acme/fork` returned no repository id: ../x). Install the App on its owner and try again.",
    ));

    expect(entry().head_repo).toBeUndefined();
    expect(git(workspace.path, "remote")).toBe("origin");
    expect(pushedRefs(calls, 0)).toEqual([]);
  });

  // ADR 0422(spec #3897): 記録は refs/remotes/ の外 —— checkout で人間が撃つ fetch の既定の refspec は記録を書き換えない
  it("checkout で `git fetch head-repo` を撃っても記録は動かず、収束は A の巻き戻しを text D2 で止める", async () => {
    const { deps, workspace, sha, fork } = await headRepoBoard();
    const { clock } = deps;
    const { work, branch } = doneRoot(deps, workspace, sha, clock);
    await declare(deps, "acme/fork");
    git(fork, "update-ref", branch, sha);
    // 人間の fetch は remote の URL を読む —— shim は引数の URL しか回さないので insteadOf で手元の bare へ向ける
    git(workspace.path, "-c", `url.${fork}.insteadOf=https://github.com/acme/fork.git`, "fetch", "--quiet", "head-repo");
    // 既定の refspec が git の remote-tracking ref を巻き戻した値へ書いた(盤面の記録ではない)
    expect(git(workspace.path, "rev-parse", `refs/remotes/head-repo/task/${work.id}`)).toBe(sha);
    const landing = createLanding({ ...deps, defaultAgentName: "tako", workspace: { ...workspace, head_repo: "acme/fork" } });

    await expect(convergeOn(landing, work.id)).resolves.toMatchObject({
      kind: "failed", reason: "promotion_failed", error: expect.stringContaining(`head repo acme/fork's task/${work.id} was rewound`),
    });

    expect(git(fork, "rev-parse", branch)).toBe(sha);
  });
});

// issue #3563 の撃ち直しの扉: 同じ出元 repo をもう一度通しても registry の書き込みは何も積まず、宣言と remote はそのまま
it("同じ出元 repo をもう一度通しても壊れない", async () => {
  const checkout = await makeWorkspace("lagoon");
  const registryDir = await makeMainRegistry({ "workspaces.yaml": `lagoon:\n  path: ${JSON.stringify(checkout.path)}\n  repo: https://github.com/acme/lagoon.git\n` });
  git(registryDir, "remote", "add", "origin", "https://github.com/acme/registry.git");
  const github = new FakeGitHubClient();
  github.scriptRepositoryIdAndParent("acme/fork", "acme/lagoon");
  const deps = { ...(await makeDeps(registryDir)), github };
  const set = () => updateWorkspace({ name: "lagoon", head_repo: "acme/fork", confirm: true }, deps);
  await set();
  const head = git(registryDir, "rev-parse", "HEAD");

  await set();

  expect(git(registryDir, "rev-parse", "HEAD")).toBe(head);
  expect(loadRegistry(registryDir, "purely-local").workspaces.lagoon?.head_repo).toBe("acme/fork");
  expect(git(checkout.path, "config", "remote.head-repo.url")).toBe("https://github.com/acme/fork.git");
});

// ADR 0436 決定3・4: 出元 repo の宣言は名前の場所に書く(remote・送った記録の ref)前に印を照らす —— 登録済みなので食い違いはその workspace の Quarantine
it("別の家の印を持つ名前の場所に出元 repo を宣言すると、その workspace の Quarantine を立てて BelongingMarkMismatchError で拒み、registry を変えない", async () => {
  const checkout = await makeWorkspace("lagoon");
  const registryDir = await makeMainRegistry({ "workspaces.yaml": `lagoon:\n  path: ${JSON.stringify(checkout.path)}\n  repo: https://github.com/acme/lagoon.git\n` });
  git(registryDir, "remote", "add", "origin", "https://github.com/acme/registry.git");
  const github = new FakeGitHubClient();
  github.scriptRepositoryIdAndParent("acme/fork", "acme/lagoon");
  const deps = { ...(await makeDeps(registryDir)), github, boardState: { homeId: "this-board-home" } };
  claimBelongingMark(checkout.path, "another-board-home");
  const head = git(registryDir, "rev-parse", "HEAD");

  await expect(updateWorkspace({ name: "lagoon", head_repo: "acme/fork", confirm: true }, deps)).rejects.toThrow(BelongingMarkMismatchError);

  expect(quarantineQuestion(deps.db, "workspace", "lagoon")).toBeDefined();
  expect(git(registryDir, "rev-parse", "HEAD")).toBe(head);
  expect(git(checkout.path, "remote")).toBe("");
});
