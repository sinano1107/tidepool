import { afterEach, expect, it, vi } from "vitest";
import { recordedForm } from "../src/github-auth.js";
import { listMemoryEntries } from "../src/memory.js";
import { api, bootTidepool, callAsTask, GIT_FIXTURE_TEST_TIMEOUT, HOUR, makeRemoteBackedWorkspace, registerWork, type Tidepool } from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** 記録の書き手のうち、今の宣言を handler が引くもの(worker の verb・人間の直書き)のサーバ境界(ADR 0435 決定1)。記録の付き方と視界は
 *  domain 層(tests/memory-declared-repo.test.ts)が言う。 */
let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

const records = () => listMemoryEntries(t.db, {}).map((e) => [e.scope, e.declared_repo]);

it("worker の record_knowledge は、task の workspace の今の宣言で記録を付ける", async () => {
  const { workspace } = await makeRemoteBackedWorkspace("charts");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "index the tide charts");
  await t.clock.advance(HOUR);

  const result = await callAsTask(t, task.id, "record_knowledge", { path: "tide", title: "Tide chart source", text: "The chart reads tides.csv.", source: { commit: "0a46a46" } });

  expect(result.isError).toBeFalsy();
  expect(records()).toEqual([["charts", recordedForm(workspace)]]);
});

it("人間の直書き(settings の記憶の書き込み)は、名指した workspace の今の宣言で記録を付ける", async () => {
  const { workspace } = await makeRemoteBackedWorkspace("charts");
  t = await bootTidepool({ workspace });

  const written = await api(t.baseUrl, "POST", "/api/settings/memory/knowledge", { workspace: "charts", path: "tide", title: "Tide chart source", text: "The chart reads tides.csv." });

  expect(written.status).toBe(200);
  expect(records()).toEqual([["charts", recordedForm(workspace)]]);
});
