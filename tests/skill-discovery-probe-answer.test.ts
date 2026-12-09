import { afterEach, expect, it, vi } from "vitest";
import type { SkillDiscoveryProbeResult } from "../src/claude-skill-discovery-probe.js";
import type { ContainmentCapability } from "../src/containment.js";
import { registerQuarantine } from "../src/quarantine.js";
import { api, bootTidepool, HOUR, registerWork, servedQuarantineQuestion, type Tidepool } from "./harness.js";

/** 入れ子の探索の probe は Claude の Harness の封じ込めの回答の受理時にだけ撃つ(ADR 0473 決定3)。probe の行は quarantine-release.test.ts。 */

let t: Tidepool;
afterEach(() => t?.stop());

const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_tokens: 1, cache_creation_tokens: 2, estimated_cost_usd: 0.02 };
const boardCall = { setting: { provider: "anthropic" as const, model: "haiku", effort: "low" }, usage: USAGE };
const GATE_OFF: SkillDiscoveryProbeResult = { available: false, reason: "the Claude CLI's suppression of nested skill discovery is off", boardCall };
const PASSES: SkillDiscoveryProbeResult = { available: true, boardCall };

function countingProbe(result: SkillDiscoveryProbeResult) {
  const probe = Object.assign(async () => {
    probe.calls++;
    return probe.result;
  }, { calls: 0, result });
  return probe;
}

/** 起動時に通る検査が、quarantine の後は不成立のまま(`broken`)にも、直った(`repaired`)にもなる。 */
const harnessCheck = (state: { broken: boolean }) => async (): Promise<ContainmentCapability> =>
  state.broken ? { available: false, reason: "sandbox broke" } : { available: true };

async function quarantinedBoard(probe: ReturnType<typeof countingProbe>) {
  t = await bootTidepool({ harnessContainment: async () => ({ available: true }), skillDiscoveryProbe: probe });
  registerQuarantine(t.db, "harnessContainment", "claude-code", "this Claude worker session discovered skills mid-session", t.clock.now());
  return (await servedQuarantineQuestion(t, "harnessContainment", "claude-code"))!;
}

const answer = (questionId: string) => api(t.baseUrl, "POST", `/api/tasks/${questionId}/answer`, { answers: ["repaired by hand"] });

it("probe が不成立なら回答は拒まれ、quarantine は開いたまま", async () => {
  const probe = countingProbe(GATE_OFF);
  const question = await quarantinedBoard(probe);

  const res = await answer(question.id);

  expect(res.status).toBe(409);
  expect(res.json.error).toContain("claude-code Harness containment is still not established");
  expect(res.json.error).toContain("suppression of nested skill discovery is off");
  expect((await servedQuarantineQuestion(t, "harnessContainment", "claude-code"))?.status).toBe("todo");
  expect(probe.calls).toBe(1);
});

it("probe が成立すれば回答が受理されて pickup が再開する", async () => {
  const probe = countingProbe(PASSES);
  const question = await quarantinedBoard(probe);
  const task = await registerWork(t, "work after the probe");

  const res = await answer(question.id);

  expect(res.status).toBe(200);
  await vi.waitFor(() => expect(t.worker.started.map((x) => x.id)).toEqual([task.id]));
  expect(probe.calls).toBe(1);
});

it("Harness の検査がまだ不成立なら probe を撃たずに拒む", async () => {
  const state = { broken: true };
  const probe = countingProbe(PASSES);
  t = await bootTidepool({ harnessContainment: harnessCheck(state), skillDiscoveryProbe: probe });
  await registerWork(t, "blocked work");
  await t.clock.advance(HOUR);
  const question = (await servedQuarantineQuestion(t, "harnessContainment", "claude-code"))!;

  expect((await answer(question.id)).status).toBe(409);
  expect(probe.calls).toBe(0);
});

it("起動時と pickup ごとの封じ込めの検査は probe を撃たない", async () => {
  const probe = countingProbe(PASSES);
  t = await bootTidepool({ harnessContainment: async () => ({ available: true }), skillDiscoveryProbe: probe });
  const first = await registerWork(t, "work picked up under a passing check");
  await t.clock.advance(HOUR);
  expect(t.worker.started.map((x) => x.id)).toEqual([first.id]);
  await t.stop();

  t = await bootTidepool({ harnessContainment: harnessCheck({ broken: true }), skillDiscoveryProbe: probe });
  await registerWork(t, "work stopped by a failing check");
  await t.clock.advance(HOUR);
  await t.clock.advance(HOUR);

  expect(await servedQuarantineQuestion(t, "harnessContainment", "claude-code")).toBeDefined();
  expect(probe.calls).toBe(0);
});

it("Codex の Harness の回答は probe を撃たない", async () => {
  const probe = countingProbe(GATE_OFF);
  t = await bootTidepool({ harnessContainment: async () => ({ available: true }), skillDiscoveryProbe: probe });
  registerQuarantine(t.db, "harnessContainment", "codex", "codex broke", t.clock.now());
  const question = (await servedQuarantineQuestion(t, "harnessContainment", "codex"))!;

  expect((await answer(question.id)).status).toBe(200);
  expect(probe.calls).toBe(0);
});
