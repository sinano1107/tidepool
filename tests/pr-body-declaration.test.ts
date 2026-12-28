import { expect, it, onTestFinished } from "vitest";
import { openDb } from "../src/db.js";
import { declaredTreeContext, loadRegistry, whyInvalidPrBody } from "../src/registry.js";
import { updateWorkspace } from "../src/workspace-create.js";
import { FakeClock } from "./fakes.js";
import { makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0453 決定5: the workspace's declaration of the form of its PR bodies, at the domain seam.

it.each([
  ["a skill", { skill: "pr" }],
  ["text", { text: "Summary, then evidence." }],
  ["nothing at all", undefined],
])("%s is a usable declaration", (_case, declared) => {
  expect(whyInvalidPrBody(declared)).toBeUndefined();
});

it.each<[string, unknown, string]>([
  ["both a skill and text", { skill: "pr", text: "Summary." }, "names both skill and text"],
  ["neither", {}, "names neither skill nor text"],
  ["a blank skill", { skill: " " }, "is not a skill name"],
  ["a skill that is a path", { skill: "../pr" }, "is not a skill name"],
  ["blank text", { text: "\n" }, "the text is blank"],
  ["an unknown key", { text: "Summary.", template: "x" }, "template"],
  ["something that is not a mapping", "pr", "expected object"],
])("%s is refused with its reason", (_case, declared, reason) => {
  expect(whyInvalidPrBody(declared)).toContain(reason);
});

it("a tree-context field cannot take the PR body's name, which the list of missing records uses", () => {
  expect(() => declaredTreeContext([{ name: "pr_body", title: "PR", required: true, guide: "g" }])).toThrow('"pr_body" is reserved');
});

it("the workspace update writes a declaration, refuses an invalid one without a commit, and null removes it", async () => {
  const dir = await makeRegistry();
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const deps = { registry: { dir, mode: "purely-local" as const, homeId: TEST_BOARD_HOME }, workspacesBaseDir: await tempDir("tidepool-ws-base-"), db, clock: new FakeClock() };
  const registry = () => loadRegistry(dir, "purely-local");

  await updateWorkspace({ name: "tidepool", pr_body: { skill: "pr" } }, deps);
  const written = registry();
  expect(written.workspaces.tidepool?.pr_body).toEqual({ skill: "pr" });

  await expect(updateWorkspace({ name: "tidepool", pr_body: { skill: "pr", text: "Summary." } }, deps)).rejects.toThrow("invalid pr_body: it names both skill and text");
  expect(registry().commit).toBe(written.commit);

  await updateWorkspace({ name: "tidepool", pr_body: null }, deps);
  expect(registry().workspaces.tidepool).not.toHaveProperty("pr_body");
});
