import { afterEach, expect, it, vi } from "vitest";
import { claimBelongingMark } from "../src/belonging-mark.js";
import { api, bootTidepool, GIT_FIXTURE_TEST_TIMEOUT, makeWorkspace, registerWork, type Tidepool } from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

let t: Tidepool;
afterEach(() => t?.stop());

// ADR 0436 決定4: 別の家の印は壊れた資源の軸で1回止まる —— その workspace の Quarantine で、ほかの workspace は止めない。
// 文の中身(両方の家の識別子と出口のコマンド)は domain 層(tests/belonging-mark.test.ts)が言う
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
  expect((await api(t.baseUrl, "GET", `/api/tasks/${stopped.id}`)).json.status).toBe("todo");
});
