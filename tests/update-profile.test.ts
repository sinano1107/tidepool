import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { updateProfile } from "../src/profile-create.js";
import { loadRegistry, UnknownAuthorityProfileError } from "../src/registry.js";
import { RegistryPushFailedError } from "../src/registry-write.js";
import { FakeClock } from "./fakes.js";
import { makeRegistry, makeRemoteBackedRegistry, rejectRegistryPushes, TEST_BOARD_HOME } from "./registry-fixture.js";

// 管理の扉は読めない registry の止まりを盤面の db に立てる(ADR 0403 決定5)—— ここの registry はどれも読めるので、何も書かれない
const db = openDb(":memory:");
const clock = new FakeClock();

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] })
    .toString()
    .trim();
}

/** fixture を main に正規化(create-profile.test.ts と同じ理由: ADR 0020)。 */
async function makeMainRegistry(files: Record<string, string> = {}): Promise<string> {
  const dir = await makeRegistry(files);
  git(dir, "branch", "-M", "main");
  return dir;
}

describe("updateProfile: 正常系(issue #76 — ファイル全体の書き直し)", () => {
  it("渡したフィールドで全書き換えされ、loadRegistry に反映される", async () => {
    const registryDir = await makeMainRegistry();

    await updateProfile(
      {
        name: "standard",
        guidance: "Rewritten guidance.",
        assignable_to: ["deckhand"],

        merge: "escalate",
      },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    const profile = loadRegistry(registryDir, "purely-local").authority.standard;
    expect(profile).toEqual({
      name: "standard",
      guidance: "Rewritten guidance.",
      assignable_to: ["deckhand"],

      merge: "escalate",
      outward_ceiling: "read",
    });
    // registryDir 自身の working tree は checkout ではなく着地先の ref だけを見る
    // (ADR 0052 決定6)
    expect(git(registryDir, "log", "-1", "--format=%s")).toBe(
      "update authority profile standard via WebUI",
    );
    expect(git(registryDir, "log", "-1", "--format=%an")).toBe("tidepool");
  });
});

describe("updateProfile: checkout の位置に依存しない書き込み(ADR 0052 決定6 / issue #210)", () => {
  it("registry クローンが registry-edit タスクのブランチに居ても、編集がリモート main へ着地する", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    git(registryDir, "checkout", "-b", "task/registry-edit-1");

    await updateProfile(
      {
        name: "standard",
        guidance: "Rewritten guidance.",
        assignable_to: ["deckhand"],

        merge: "escalate",
      },
      { db, clock, registry: { dir: registryDir, mode: "remote-backed", homeId: TEST_BOARD_HOME } },
    );

    expect(loadRegistry(registryDir, "remote-backed").authority.standard?.guidance).toBe(
      "Rewritten guidance.",
    );
    expect(git(registryDir, "log", "-1", "--format=%s", "refs/remotes/origin/main")).toBe(
      "update authority profile standard via WebUI",
    );
    expect(git(registryDir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("task/registry-edit-1");
  });

  it("push が失敗すると致命 — リモートに編集が残らない(ADR 0052 決定1)", async () => {
    const { registryDir } = await makeRemoteBackedRegistry();
    rejectRegistryPushes(registryDir);

    await expect(
      updateProfile(
        {
          name: "standard",
          guidance: "Rewritten guidance.",
          assignable_to: ["deckhand"],

          merge: "escalate",
        },
        { db, clock, registry: { dir: registryDir, mode: "remote-backed", homeId: TEST_BOARD_HOME } },
      ),
    ).rejects.toThrow(RegistryPushFailedError);

    expect(loadRegistry(registryDir, "remote-backed").authority.standard?.guidance).not.toBe(
      "Rewritten guidance.",
    );
  });
});

describe("updateProfile: no-change 編集(issue #76 — updateAgent の porcelain チェックと同型)", () => {
  it("実効フィールドが不変な再送はコミットなしの成功", async () => {
    const registryDir = await makeMainRegistry();
    // fixture の standard と同一内容(AUTHORITY_WILDCARD 参照は registry-fixture.ts 参照)
    const same = {
      name: "standard",
      guidance: "Prefer reversible actions. Anything irreversible is outside your authority.\n",
      assignable_to: ["*"],

      merge: "external" as const,
      // no-change でも確認は要る — 判定はペイロードだけを見るので、"*" を
      // 「書いた」ことに変わりはない(ADR 0061 決定2)
      confirmDangerous: true,
    };
    const before = git(registryDir, "rev-parse", "HEAD");

    await updateProfile(same, { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } });

    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });

  it("配列フィールドは中身の比較 — 同じ要素の再送はコミットなしの成功(参照比較のバグ回帰)", async () => {
    const registryDir = await makeMainRegistry({
      "authority/reviewer.yaml":
        "guidance: review only\nassignable_to:\n  - deckhand\n  - tako\nmerge: escalate\noutward_ceiling: read\n",
    });
    const before = git(registryDir, "rev-parse", "HEAD");

    await updateProfile(
      {
        name: "reviewer",
        guidance: "review only",
        assignable_to: ["deckhand", "tako"],

        merge: "escalate",
      },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });

  it("assignable_to の中身だけが変われば(要素数は同じ)コミットする — 長さだけの比較への後退を防ぐ", async () => {
    const registryDir = await makeMainRegistry({
      "authority/reviewer.yaml":
        "guidance: review only\nassignable_to:\n  - deckhand\nmerge: escalate\noutward_ceiling: read\n",
    });
    const before = git(registryDir, "rev-parse", "HEAD");

    await updateProfile(
      {
        name: "reviewer",
        guidance: "review only",
        assignable_to: ["tako"],

        merge: "escalate",
      },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    expect(git(registryDir, "rev-parse", "HEAD")).not.toBe(before);
    expect(loadRegistry(registryDir, "purely-local").authority.reviewer!.assignable_to).toEqual(["tako"]);
  });
});

describe("updateProfile: 部分パッチ(issue #266 / ADR 0086 — absent は触らない)", () => {
  const AUTO_MERGE_PROFILE = {
    "authority/roamer.yaml":
      "guidance: old guidance\nassignable_to:\n  - deckhand\nmerge: auto_if_ci_green\noutward_ceiling: read\n",
  };

  it("guidance だけのパッチは他の3フィールドを既存値のまま残す", async () => {
    const registryDir = await makeMainRegistry(AUTO_MERGE_PROFILE);

    await updateProfile(
      { name: "roamer", guidance: "new guidance" },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    // strict + 全フィールド必須の authorityProfileSchema を通って読み戻せること
    // 自体が「保存されたファイルは4キー揃っている」の証明(ADR 0079 決定1)
    expect(loadRegistry(registryDir, "purely-local").authority.roamer).toEqual({
      name: "roamer",
      guidance: "new guidance",
      assignable_to: ["deckhand"],

      merge: "auto_if_ci_green",
      outward_ceiling: "read",
    });
  });

  it("outward_ceiling だけのパッチはコミットされ、他のフィールドを既存値のまま読み戻せる(ADR 0450 決定4)", async () => {
    const registryDir = await makeMainRegistry(AUTO_MERGE_PROFILE);
    const before = git(registryDir, "rev-parse", "HEAD");

    await updateProfile(
      { name: "roamer", outward_ceiling: "external_append" },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    expect(git(registryDir, "rev-parse", "HEAD")).not.toBe(before);
    expect(loadRegistry(registryDir, "purely-local").authority.roamer).toEqual({
      name: "roamer",
      guidance: "old guidance",
      assignable_to: ["deckhand"],
      merge: "auto_if_ci_green",
      outward_ceiling: "external_append",
    });
  });

  it("空パッチ(全フィールド absent)はコミットなしの成功", async () => {
    const registryDir = await makeMainRegistry(AUTO_MERGE_PROFILE);
    const before = git(registryDir, "rev-parse", "HEAD");

    await updateProfile({ name: "roamer" }, { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } });

    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });

  it("空の値は値として保存される — guidance: \"\" は空文字、assignable_to: [] は「誰にも」", async () => {
    const registryDir = await makeMainRegistry(AUTO_MERGE_PROFILE);

    await updateProfile(
      { name: "roamer", guidance: "", assignable_to: [] },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    expect(loadRegistry(registryDir, "purely-local").authority.roamer).toEqual({
      name: "roamer",
      guidance: "",
      assignable_to: [],

      merge: "auto_if_ci_green",
      outward_ceiling: "read",
    });
  });

  it("既存値と同じ値を明示的に送ったパッチもコミットなしの成功", async () => {
    const registryDir = await makeMainRegistry(AUTO_MERGE_PROFILE);
    const before = git(registryDir, "rev-parse", "HEAD");

    await updateProfile(
      { name: "roamer", merge: "auto_if_ci_green", confirmDangerous: true },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
  });
});

describe("updateProfile: 存在しないプロファイル(issue #76 — 編集は既存名のみ)", () => {
  it("registry にない名前は UnknownAuthorityProfileError で拒否され、ファイルもコミットも増えない", async () => {
    const registryDir = await makeMainRegistry();
    const before = git(registryDir, "rev-parse", "HEAD");

    await expect(
      updateProfile(
        { name: "ghost", guidance: "g", assignable_to: ["*"], merge: "escalate" },
        { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
      ),
    ).rejects.toThrow(UnknownAuthorityProfileError);
    expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);
    expect(loadRegistry(registryDir, "purely-local").authority.ghost).toBeUndefined();
  });
});

describe("updateProfile: 危険な値の確認(ADR 0061 決定1 — 執行はドメイン側に1つ)", () => {
  const SAFE_PROFILE = {
    "authority/roamer.yaml":
      "guidance: old guidance\nassignable_to:\n  - deckhand\nmerge: escalate\noutward_ceiling: read\n",
  };
  // 受け入れ条件が名指しする2ペイロード × 両半分を、判定が住むこの層で揃える
  const DANGEROUS_PATCHES: [string, Record<string, unknown>][] = [
    ["merge_auto_if_ci_green", { merge: "auto_if_ci_green" }],
    ["assignable_to_wildcard", { assignable_to: ["*"] }],
  ];

  for (const [reason, patch] of DANGEROUS_PATCHES) {
    it(`${reason}: confirmDangerous なしは拒否してコミットを積まず、付ければ保存される`, async () => {
      const registryDir = await makeMainRegistry(SAFE_PROFILE);
      const before = git(registryDir, "rev-parse", "HEAD");

      await expect(
        updateProfile({ name: "roamer", ...patch }, { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } }),
      ).rejects.toMatchObject({ name: "ProfileConfirmationRequiredError", reasons: [reason] });
      expect(git(registryDir, "rev-parse", "HEAD")).toBe(before);

      await updateProfile(
        { name: "roamer", ...patch, confirmDangerous: true },
        { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
      );
      expect(loadRegistry(registryDir, "purely-local").authority.roamer).toMatchObject(patch);
    });
  }

  it("判定はパッチだけを見る — auto_if_ci_green の profile への guidance だけのパッチは確認を要求しない", async () => {
    const registryDir = await makeMainRegistry({
      "authority/roamer.yaml":
        "guidance: old guidance\nassignable_to:\n  - deckhand\nmerge: auto_if_ci_green\noutward_ceiling: read\n",
    });

    await updateProfile(
      { name: "roamer", guidance: "new guidance" },
      { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
    );

    expect(loadRegistry(registryDir, "purely-local").authority.roamer?.guidance).toBe("new guidance");
  });

  it("存在しない名前は confirm では買えない — 危険な値より先に名前で弾く", async () => {
    const registryDir = await makeMainRegistry(SAFE_PROFILE);

    await expect(
      updateProfile(
        { name: "ghost", assignable_to: ["*"] },
        { db, clock, registry: { dir: registryDir, mode: "purely-local", homeId: TEST_BOARD_HOME } },
      ),
    ).rejects.toThrow(UnknownAuthorityProfileError);
  });
});
