import { afterEach, expect, it, vi } from "vitest";
import { loadRegistry, type RegistryMode } from "../src/registry.js";
import type { ServerOptions } from "../src/server.js";
import { buildServerOptions } from "../src/server-options.js";
import { composition } from "./board-composition.js";
import { api, bootTidepool, git, HOUR, registerWork, type Tidepool } from "./harness.js";
import { makeRegistry, makeRemoteBackedRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";

let t: Tidepool;
afterEach(() => t?.stop());

const STOP_TITLE = "registry is unavailable — pickup and landing are stopped";
const stopQuestion = async () => ((await api(t.baseUrl, "GET", "/api/tasks")).json as { id: string; title: string }[]).find((task) => task.title === STOP_TITLE);

/** 合成 root が組んだ読み口(判定と agent の作成)で起動した、家の識別子 `boardHomeId` の盤面。 */
async function bootComposed(registryDir: string, boardHomeId = TEST_BOARD_HOME, registryMode: RegistryMode = "purely-local"): Promise<void> {
  let composed: ServerOptions | undefined;
  t = await bootTidepool({
    registryAvailability: () => composed!.registryAvailability!(),
    agentAdmin: { create: (input) => composed!.agentAdmin!.create!(input) },
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  composed = await buildServerOptions({ ...composition(), clock: t.clock, registryDir, registryMode, boardHomeId, workspaceName: "tidepool", defaultAgentName: "deckhand" }, t.db);
}

// ADR 0436 決定3・4 / ADR 0403 決定5: registry の印が自分の家を指さなければ、registry の資源の軸で盤面全体が止まる
it.each([
  ["別の家を指す", () => makeRegistry({}, undefined, "another-board-home")],
  ["無い", () => makeRegistry({}, undefined, null)],
])("registry の印が%sと、registryUnreadable で盤面全体が止まり、文は印を置くコマンドを名指す", async (_case, registry) => {
  await bootComposed(await registry());

  const task = await registerWork(t, "work on a registry of another board");
  await t.clock.advance(HOUR);

  const question = (await stopQuestion())!;
  expect((await api(t.baseUrl, "GET", `/api/tasks/${question.id}`)).json.purpose).toContain("npm run mark-belonging -- --registry");
  expect(t.worker.started.map((started) => started.id)).not.toContain(task.id);
});

// 本番の盤面は remote-backed(push で着地)、purely-local は local の main へ着地する
it.each([
  ["purely-local", async () => makeRegistry()],
  ["remote-backed", async () => (await makeRemoteBackedRegistry()).registryDir],
] as const)("registry の印が自分の家を指せば、registry を読んで pickup し、registry への書き込みが着地する(%s)", async (registryMode, registry) => {
  const registryDir = await registry();
  await bootComposed(registryDir, TEST_BOARD_HOME, registryMode);

  const task = await registerWork(t, "work on this board's registry");
  await t.clock.advance(HOUR);
  const created = await api(t.baseUrl, "POST", "/api/agents", {
    name: "tako", authority: "standard", provider: "anthropic", description: "General work", skills: [], systemPrompt: "",
  });

  expect(t.worker.started.map((started) => started.id)).toEqual([task.id]);
  expect(created.status).toBe(201);
  if (registryMode === "remote-backed") git(registryDir, "fetch", "--quiet", "origin");
  expect(loadRegistry(registryDir, registryMode).agents.tako?.description).toBe("General work");
  expect(await stopQuestion()).toBeUndefined();
});
