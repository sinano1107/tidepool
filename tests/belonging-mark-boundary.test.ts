import { afterEach, expect, it, vi } from "vitest";
import { claimBelongingMark, MARK_COMMAND, readBelongingMark } from "../src/belonging-mark.js";
import { requireBoardHome } from "../src/board-home.js";
import { createWorkspace } from "../src/workspace-create.js";
import { api, bootTidepool, GIT_FIXTURE_TEST_TIMEOUT, makeWorkspace, registerWork, type Tidepool } from "./harness.js";
import { makeRegistry } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());

// ADR 0436 決定3: 登録の扉は、印の無い名前の場所に自分の家の印を置く
it("印の無い名前の場所を workspace として登録すると、その場所に盤面の家の印が付く", async () => {
  const registry = { dir: await makeRegistry(), mode: "purely-local" as const };
  const workspacesBaseDir = await tempDir("tidepool-workspaces-");
  const { path } = await makeWorkspace("lagoon");
  t = await bootTidepool({
    workspaceAdmin: { create: (input) => createWorkspace(input, { registry, workspacesBaseDir, db: t.db, boardState: { homeId: requireBoardHome(t.dir) } }) },
  });

  expect((await api(t.baseUrl, "POST", "/api/workspaces", { mode: "register", name: "lagoon", path, confirm: true })).status).toBe(201);

  expect(readBelongingMark(path)).toBe(requireBoardHome(t.dir));
});

// ADR 0436 決定4: 別の家の印は壊れた資源の軸で1回止まる —— その workspace の Quarantine で、ほかの workspace は止めない
it("名前の場所の印が別の家を指せば、その workspace の Quarantine になり、ほかの workspace の task は pickup される", async () => {
  const marked = await makeWorkspace("marked");
  const clean = await makeWorkspace("clean");
  claimBelongingMark(marked.path, "another-board-home");
  t = await bootTidepool({ workspace: clean, resolveWorkspace: (name) => (name === marked.name ? marked : clean) });

  const quarantine = async () => (await api(t.baseUrl, "GET", "/api/tasks")).json.find((task: { title: string }) => task.title === `workspace ${marked.name} needs human attention`);

  const stopped = await registerWork(t, "on the marked place", marked.name);
  await vi.waitFor(async () => expect(await quarantine()).toBeDefined());
  const picked = await registerWork(t, "on the clean place", clean.name);

  await vi.waitFor(() => expect(t.worker.started.map((task) => task.id)).toEqual([picked.id]));
  const { purpose } = await quarantine();
  expect(purpose).toContain("another-board-home");
  expect(purpose).toContain(requireBoardHome(t.dir));
  expect(purpose).toContain(MARK_COMMAND);
  expect((await api(t.baseUrl, "GET", `/api/tasks/${stopped.id}`)).json.status).toBe("todo");
  expect(readBelongingMark(marked.path)).toBe("another-board-home");
});
