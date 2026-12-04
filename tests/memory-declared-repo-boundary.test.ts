import { afterEach, expect, it, vi } from "vitest";
import { api, bootTidepool, callAsTask, GIT_FIXTURE_TEST_TIMEOUT, git, HOUR, makeRemoteBackedWorkspace, registerWork, type Tidepool } from "./harness.js";

vi.setConfig({ testTimeout: GIT_FIXTURE_TEST_TIMEOUT });

/** 記録の書き手のうち、今の宣言を handler が引くもの(worker の verb・人間の直書き)のサーバ境界(ADR 0435 決定1): 書いた記録を、同じ
 *  workspace の worker が search_memory で読める —— 記録が今の宣言で付いたときだけ視界に入る。記録の付き方と視界は domain 層
 *  (tests/memory-declared-repo.test.ts)が言う。 */
let t: Tidepool;
afterEach(async () => {
  await t?.stop();
});

const body = (result: any) => JSON.parse(result.content[0].text);
const NOTE = { path: "tide", title: "Tide chart source", text: "The chart reads tides.csv." };

/** repo を宣言する workspace `charts` の盤面と、そこで走る worker の task。 */
async function chartsWorker() {
  const { workspace } = await makeRemoteBackedWorkspace("charts");
  t = await bootTidepool({ workspace });
  const task = await registerWork(t, "index the tide charts");
  await t.clock.advance(HOUR);
  const found = async () => body(await callAsTask(t, task.id, "search_memory", { query: "tide" })).results.map((r: any) => r.title);
  return { task, found, workspace };
}

it("worker の record_knowledge は task の workspace の今の宣言で記録を付ける —— 同じ workspace の worker の search_memory に出る", async () => {
  const { task, found, workspace } = await chartsWorker();

  expect((await callAsTask(t, task.id, "record_knowledge", { ...NOTE, source: { commit: git(workspace.path, "rev-parse", "refs/remotes/origin/main") } })).isError).toBeFalsy();

  expect(await found()).toEqual([NOTE.title]);
});

it("人間の直書き(settings の記憶の書き込み)は名指した workspace の今の宣言で記録を付ける —— その workspace の worker の search_memory に出る", async () => {
  const { found } = await chartsWorker();

  expect((await api(t.baseUrl, "POST", "/api/settings/memory/knowledge", { workspace: "charts", ...NOTE })).status).toBe(200);

  expect(await found()).toEqual([NOTE.title]);
});
