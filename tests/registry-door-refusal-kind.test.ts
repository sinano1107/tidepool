import { expect, it } from "vitest";
import { type AgentAdminDeps, createAgent, updateAgent } from "../src/agent-create.js";
import { openDb } from "../src/db.js";
import { deleteProfile, updateProfile } from "../src/profile-create.js";
import { registryDoorRefusalOf } from "../src/registry-door-refusal.js";
import { FakeClock } from "./fakes.js";
import { makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";

const agent = { authority: "ghost", provider: "anthropic", description: "d", skills: ["*"], systemPrompt: "p" };

// ADR 0538 決定4: 同じ「知らない authority profile」でも、agent の扉では入力の誤り、profile の扉では名指した対象が無い
it.each<[string, (deps: AgentAdminDeps) => Promise<void>, string]>([
  ["agent の作成", (deps) => createAgent({ ...agent, name: "tako" }, deps), "correctable"],
  ["agent の編集", (deps) => updateAgent({ ...agent, name: "deckhand" }, deps), "correctable"],
  ["profile の編集", (deps) => updateProfile({ name: "ghost" }, deps), "notFound"],
  ["profile の削除", (deps) => deleteProfile({ name: "ghost" }, deps), "notFound"],
])("%s が知らない authority profile を拒む種類", async (_door, call, kind) => {
  const deps = { db: openDb(":memory:"), clock: new FakeClock(), registry: { dir: await makeRegistry(), mode: "purely-local" as const, homeId: TEST_BOARD_HOME } };

  const err = await call(deps).catch((e: unknown) => e);

  expect(registryDoorRefusalOf(err)).toMatchObject({ kind, message: "unknown authority profile: ghost" });
});
