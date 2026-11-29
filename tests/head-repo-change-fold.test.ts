// ADR 0422 決定5: 出元 repo の変更の畳みは行を書くだけで、行き先の検査が人間を待たずに畳む(ADR 0391 の形、#3851)。
// ADR 0422 決定2: 覚えた id の無い宣言中の fork へは push せず、行き先の検査が workspace を1回止める
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { createLanding } from "../src/landing.js";
import { openQuarantineValues } from "../src/quarantine.js";
import {
  announceHeadRepo,
  assertRememberedHeadRepo,
  type WorkspaceConfig,
  WorkspaceRepoMismatchError,
} from "../src/workspace.js";
import { FakeClock, FakeGitHubClient } from "./fakes.js";
import { announceAndFoldHeadRepo, checkoutTaskBranch, commitWork, fixtureHeadRepoId, GIT_FIXTURE_TEST_TIMEOUT, git, makeLandingWorkspace, makeRemoteBackedWorkspace, quarantineQuestion } from "./harness.js";
import { convergeOn, finish, landingWork, openBoard, promotionFailures } from "./landing-fixture.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

const NOW = new Date("2026-11-26T00:00:00.000Z");

async function doneRoot(db: Db, clock: FakeClock, workspace: WorkspaceConfig) {
  const github = new FakeGitHubClient();
  const landing = createLanding({ defaultAgentName: "tako", db, clock, workspace, github });
  const work = landingWork(db, clock, workspace.name);
  checkoutTaskBranch(db, workspace, work.id);
  commitWork(workspace.path, "board.txt", "board\n");
  git(workspace.path, "checkout", "--quiet", "main");
  finish(db, clock, work);
  return { workspace, db, clock, github, landing, work };
}

it("予告 [無し, fork] と registry の宣言・checkout の remote までを書いて死んだ扉の後、収束の行き先の検査が人間を待たずに畳み、予告の id で着地する", async () => {
  const { workspace: local } = await makeRemoteBackedWorkspace("dead-door-forward");
  const fork = await tempDir("tidepool-head-repo-");
  git(fork, "clone", "--quiet", "--bare", local.repo!, ".");
  git(local.path, "remote", "add", "head-repo", fork);
  const { db, clock } = await openBoard();
  announceHeadRepo(db, local, { repo: fork, id: fixtureHeadRepoId(fork) });
  const { workspace, landing, work } = await doneRoot(db, clock, { ...local, head_repo: fork });

  await expect(convergeOn(landing, work.id)).resolves.toMatchObject({ kind: "landed", form: "pull_request_opened" });

  expect(git(fork, "rev-parse", `task/${work.id}`)).toBe(git(workspace.path, "rev-parse", `task/${work.id}`));
});

describe("行を書くだけの畳み", () => {
  const FORK = "https://github.com/acme/fork.git";

  /** 出元 repo `acme/fork` を覚えた workspace(remote も acme/fork)。 */
  async function rememberedFork(name: string) {
    const { workspace } = await makeRemoteBackedWorkspace(name);
    git(workspace.path, "remote", "add", "head-repo", FORK);
    const db = openDb(":memory:");
    onTestFinished(() => { db.close(); });
    const declared = { ...workspace, head_repo: "acme/fork" };
    announceAndFoldHeadRepo(db, workspace, declared.head_repo);
    return { db, declared };
  }
  const other = { repo: "acme/other", id: "2" };

  it.each([
    ["remote が前の fork のまま", FORK],
    ["remote だけ次の fork を指す", "https://github.com/acme/other.git"],
  ])("registry の commit の前に死んだ扉の予告は、宣言が前の値なら止まらない(%s)", async (_, remote) => {
    const { db, declared } = await rememberedFork("backward-head-repo");
    announceHeadRepo(db, declared, other);
    git(declared.path, "remote", "set-url", "head-repo", remote);

    expect(() => assertRememberedHeadRepo(db, declared, NOW)).not.toThrow();

    expect(quarantineQuestion(db, "workspace", declared.name)).toBeUndefined();
  });

  it("後ろ方向の予告は、remote が前の値と揃えば検査が前の値へ畳む", async () => {
    const { db, declared } = await rememberedFork("backward-head-repo-folds");
    announceHeadRepo(db, declared, other);
    assertRememberedHeadRepo(db, declared, NOW);

    // 畳まれた行は次の値を覚えていない —— 次の値の宣言は扉の外の書き換え
    expect(() => assertRememberedHeadRepo(db, { ...declared, head_repo: "acme/other" }, NOW)).toThrow(
      new WorkspaceRepoMismatchError(`workspace ${declared.name} was given head repo acme/fork, but its registry entry now says acme/other. Put \`head_repo:\` back by hand, or clear the head repo in the workspace settings, and answer; then set it there to change it.`),
    );
  });

  // ADR 0391 決定3: 畳むのは宣言と remote が揃ったときだけ —— 揃わない間は2値のまま
  it("後ろ方向の予告は、remote が前の値と揃わなければ畳まず、次の値も覚えたまま", async () => {
    const { db, declared } = await rememberedFork("backward-head-repo-unfolded");
    announceHeadRepo(db, declared, other);
    git(declared.path, "remote", "set-url", "head-repo", "https://github.com/acme/other.git");
    assertRememberedHeadRepo(db, declared, NOW);

    expect(() => assertRememberedHeadRepo(db, { ...declared, head_repo: "acme/other" }, NOW)).not.toThrow();
  });

  it("前方向の予告は、宣言と remote が次の値で揃えば、検査が人間を待たずに次の値へ畳み、Quarantine を立てない", async () => {
    const { db, declared } = await rememberedFork("forward-head-repo-folds");
    announceHeadRepo(db, declared, other);
    git(declared.path, "remote", "set-url", "head-repo", "https://github.com/acme/other.git");

    expect(() => assertRememberedHeadRepo(db, { ...declared, head_repo: "acme/other" }, NOW)).not.toThrow();

    expect(quarantineQuestion(db, "workspace", declared.name)).toBeUndefined();
    // 畳まれた行は前の値を覚えていない —— 前の値の宣言は扉の外の書き換え
    expect(() => assertRememberedHeadRepo(db, declared, NOW)).toThrow(WorkspaceRepoMismatchError);
  });

  it("同じ repo への予告は、検査が止まらずに通す", async () => {
    const { db, declared } = await rememberedFork("same-head-repo");
    announceHeadRepo(db, declared, { repo: FORK, id: "3" });

    expect(() => assertRememberedHeadRepo(db, { ...declared, head_repo: FORK }, NOW)).not.toThrow();

    expect(quarantineQuestion(db, "workspace", declared.name)).toBeUndefined();
  });
});

// ADR 0422 決定2 / ADR 0403 決定4: 覚えた id が無いことを「送ったことが無い」と読まない —— 止まりは workspace の軸で1回
it("宣言中の出元 repo の id を盤面が覚えていなければ、収束は push せず、workspace の Quarantine 1つで止まり、昇格失敗 question を立てない", async () => {
  const { workspace } = await makeLandingWorkspace("head-repo-id-forgotten");
  const { db, clock } = await openBoard();
  const { landing, work, github } = await doneRoot(db, clock, workspace);
  const before = git(workspace.head_repo!, "for-each-ref", "refs/heads/");
  db.prepare("UPDATE workspace_state SET remembered_head_repo_id = NULL WHERE name = ?").run(workspace.name);

  await expect(convergeOn(landing, work.id)).resolves.toMatchObject({ kind: "quarantined" });
  await expect(convergeOn(landing, work.id)).resolves.toMatchObject({ kind: "quarantined" });

  expect(openQuarantineValues(db, "workspace")).toEqual([workspace.name]);
  expect(promotionFailures(db, work.id)).toEqual([]);
  expect(github.pushes).toEqual([]);
  expect(git(workspace.head_repo!, "for-each-ref", "refs/heads/")).toBe(before);
});
