import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BoardHomeMissingError, createBoardHome, openBoardHome, resolveBoardPlaces, startBoardOnHome } from "../src/board-home.js";
import { appendEvent, listEventsOfKinds } from "../src/events.js";
import type { TidepoolServer } from "../src/server.js";
import { resolveWorkspacesBaseDir } from "../src/workspace.js";
import { FakeClock } from "./fakes.js";
import { tempDir } from "./temp-dir.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const inside = (home: string, path: string) => !relative(home, path).startsWith("..") && relative(home, path) !== "";

// ADR 0436 決定1・5: 盤面が書く置き場は家から導く。家の既定は HOME の下の固定の場所、workspaces の基点だけは家の外(ADR 0082)
describe("resolveBoardPlaces: env から盤面の家を解決し、家から置き場を導く", () => {
  it("env を何も設定しなければ、家は HOME の下の ~/.tidepool/board で、workspaces の基点は既定の基点", () => {
    const places = resolveBoardPlaces({});

    expect(places.home).toBe(join(homedir(), ".tidepool", "board"));
    expect(places.workspacesDir).toBe(resolveWorkspacesBaseDir(undefined));
    expect(places.workspacesDirSource).toBe("default");
  });

  it("TIDEPOOL_HOME が指す家の中に、db・worker logs・Codex home・Codex の spawn ごとの HOME の置き場・人間面の token file・registry clone・盤面の版の keep repo・host relay の設定と secret がそれぞれ別の場所として導かれる", () => {
    const places = resolveBoardPlaces({ TIDEPOOL_HOME: "/srv/boards/scratch" });
    const derived = [places.dbPath, places.logDir, places.codexHome, places.codexHomesDir, places.apiTokenFile, places.registryDir, places.revisionKeepRepo, places.hostRelayConfig, places.hostRelaySecretFile];

    expect(places.home).toBe("/srv/boards/scratch");
    for (const path of derived) expect(inside(places.home, path), path).toBe(true);
    expect(new Set(derived).size).toBe(derived.length);
    // ADR 0512 決定1: codexHome の root は auth.json を持ち、CODEX_HOME/skills は skill の root —— spawn ごとの HOME はその下に作らない
    expect(inside(places.codexHome, places.codexHomesDir)).toBe(false);
  });

  it("TIDEPOOL_WORKSPACES_DIR は家と別に workspaces の基点を上書きする", () => {
    const places = resolveBoardPlaces({ TIDEPOOL_HOME: "/srv/boards/scratch", TIDEPOOL_WORKSPACES_DIR: "/mnt/ssd/workspaces" });

    expect(places.workspacesDir).toBe("/mnt/ssd/workspaces");
    expect(places.workspacesDirSource).toBe("configured");
  });

  it("空の TIDEPOOL_HOME は cwd にも既定の家にも倒さず、空であることを言って拒む", () => {
    expect(() => resolveBoardPlaces({ TIDEPOOL_HOME: "" })).toThrow(BoardHomeMissingError);
    expect(() => resolveBoardPlaces({ TIDEPOOL_HOME: "" })).toThrow("TIDEPOOL_HOME is empty");
  });
});

// ADR 0436 決定5: 家は起動前の人間のコマンドが作り、識別子は作るときに乱数で生まれて家の中に残る
describe("createBoardHome: 盤面の家を作る", () => {
  it("家の dir と識別子を作る", async () => {
    const home = join(await tempDir("tidepool-create-home-"), "board");

    const created = createBoardHome(home);

    expect(created).toEqual({ identifier: expect.any(String), created: true });
    expect(created.identifier).not.toBe("");
    expect(existsSync(home)).toBe(true);
  });

  it("既にある家は作り直さず、同じ識別子を返す", async () => {
    const home = join(await tempDir("tidepool-create-home-"), "board");
    const { identifier } = createBoardHome(home);
    writeFileSync(join(home, "kept.txt"), "the board's state\n");

    expect(createBoardHome(home)).toEqual({ identifier, created: false });
    expect(readFileSync(join(home, "kept.txt"), "utf8")).toBe("the board's state\n");
  });

  it("別の家は別の識別子を持つ", async () => {
    const a = createBoardHome(join(await tempDir("tidepool-create-home-"), "a"));
    const b = createBoardHome(join(await tempDir("tidepool-create-home-"), "b"));

    expect(a.identifier).not.toBe(b.identifier);
  });
});

it("npm run create-home は家のパスと識別子を表示する", async () => {
  const home = join(await tempDir("tidepool-create-home-"), "board");

  // 実 HOME の家には触れない —— TIDEPOOL_HOME は必ず使い捨ての場所を指す
  const result = spawnSync("npm", ["run", "-s", "create-home"], { cwd: ROOT, env: { ...process.env, TIDEPOOL_HOME: home }, encoding: "utf8" });

  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(home);
  expect(result.stdout).toContain(createBoardHome(home).identifier);
});

// ADR 0436 決定5: 盤面は家を自分で作らない
describe("openBoardHome: 家を開く口は家を作らない", () => {
  it("盤面の家が無ければ BoardHomeMissingError で拒み、家を作らない", async () => {
    const home = join(await tempDir("tidepool-no-home-"), "board");

    expect(() => openBoardHome(home)).toThrow(BoardHomeMissingError);
    expect(existsSync(home)).toBe(false);
  });

  it("識別子の無い dir は盤面の家ではなく、BoardHomeMissingError で拒む", async () => {
    const notAHome = await tempDir("tidepool-not-a-home-");

    expect(() => openBoardHome(notAHome)).toThrow(BoardHomeMissingError);
    expect(readdirSync(notAHome)).toEqual([]);
  });
});

describe("startBoardOnHome: 盤面の版を起動の最初に書く(ADR 0476 決定1・4)", () => {
  const REVISION = { commit: "a".repeat(40), snapshot: "b".repeat(40), untracked: ["notes.txt"] };
  const openedHome = async () => {
    const home = await tempDir("tidepool-board-start-");
    createBoardHome(home);
    return { home, opened: openBoardHome(home) };
  };
  const server = (stop: () => void): TidepoolServer => ({ port: 0, mcpPort: 0, stop: async () => stop() });

  it("渡された盤面の版を board_started の1行に盤面スコープで書き、起動(合成を含む)が書く行より前に置く", async () => {
    const { opened } = await openedHome();
    const clock = new FakeClock();
    let startedRow = 0;
    const started = await startBoardOnHome(
      opened,
      async () => {
        startedRow = appendEvent(opened.db, { taskId: null, actorId: "tidepool", origin: "board", at: clock.now(), payload: { kind: "memory_settings_changed", injection_token_cap: 1 } });
        return server(() => opened.db.close());
      },
      { revision: () => REVISION, clock },
    );
    const rows = listEventsOfKinds(opened.db, ["board_started"]);
    expect(rows.map(({ task_id, actor_id, origin, payload }) => ({ task_id, actor_id, origin, payload }))).toEqual([
      { task_id: null, actor_id: "tidepool", origin: "board", payload: { kind: "board_started", ...REVISION, node: process.version } },
    ]);
    expect(rows[0]!.id).toBeLessThan(startedRow);
    await started.stop();
  });

  it("盤面の版が読めなければ起動せずに拒み、db を閉じて家の lock を外す", async () => {
    const { home, opened } = await openedHome();
    let ran = false;
    const refused = startBoardOnHome(
      opened,
      async () => {
        ran = true;
        return server(() => {});
      },
      { revision: () => { throw new Error("the board refuses to start: it cannot read the commit of its checkout"); }, clock: new FakeClock() },
    );
    await expect(refused).rejects.toThrow(/cannot read the commit of its checkout/);
    expect(ran).toBe(false);
    expect(opened.db.open).toBe(false);
    const reopened = openBoardHome(home);
    reopened.db.close();
    reopened.release();
  });
});
