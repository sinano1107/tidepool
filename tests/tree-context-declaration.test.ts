import { expect, it, onTestFinished } from "vitest";
import { openDb } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import { declaredTreeContext, loadRegistry, workspaceEntryAt } from "../src/registry.js";
import { completionDeclarationOf } from "../src/tree-context-fields.js";
import { updateWorkspace } from "../src/workspace-create.js";
import { FakeClock } from "./fakes.js";
import { restedInterviewRoom, WORKER_SPAWNED } from "./harness.js";
import { makeRegistry, setWorkspaceEntry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0453 決定2・3・5: the workspace's declaration of its tree-context fields, at the domain seam.

const PROOF = { name: "proof", title: "Proof", required: true, guide: "What you ran." };
const GOTCHAS = { name: "gotchas_2", title: "Gotchas", required: false, guide: "What surprised you." };

it("a declared list is read in its own order, and an absent one is the seven defaults with only verification required", () => {
  expect(declaredTreeContext([GOTCHAS, PROOF])).toEqual([GOTCHAS, PROOF]);
  expect(declaredTreeContext(undefined).map(({ name, required }) => [name, required])).toEqual([
    ["verification", true],
    ["dead_ends", false],
    ["assumptions", false],
    ["constraints", false],
    ["implicit_decisions", false],
    ["known_issues", false],
    ["non_goals", false],
  ]);
});

const REFUSED: Array<[string, unknown, string]> = [
  ["an empty list", [], "the list is empty"],
  ["a list with no required field", [GOTCHAS], "no field is required"],
  ["a duplicate name", [PROOF, { ...GOTCHAS, name: "proof" }], 'the name "proof" is used twice'],
  ["a name with an upper-case letter", [{ ...PROOF, name: "Proof" }], '"Proof" is not a field name'],
  ["a name that starts with a digit", [{ ...PROOF, name: "2nd" }], '"2nd" is not a field name'],
  ["a name the completion report uses", [{ ...PROOF, name: "completion_report" }], '"completion_report" is reserved'],
  ["a name every object already has", [{ ...PROOF, name: "constructor" }], '"constructor" is reserved'],
  ["a blank title", [{ ...PROOF, title: " " }], 'the title of "proof" is blank'],
  ["a title of two lines", [{ ...PROOF, title: "Proof\n## Forged" }], 'the title of "proof" has more than one line'],
  ["a blank guide", [{ ...PROOF, guide: "" }], 'the guide of "proof" is blank'],
  ["something that is not a list", "verification", "expected array"],
  ["an entry without its required flag", [{ name: "proof", title: "Proof", guide: "What you ran." }], "0.required"],
  ["an entry with an unknown key", [{ ...PROOF, hint: "x" }], "hint"],
];

it.each(REFUSED)("%s is refused with its reason", (_case, declared, reason) => {
  expect(() => declaredTreeContext(declared)).toThrow(reason);
});

it("an examinee takes the fields its interview's workspace declared in the commit of its own latest spawn", async () => {
  const { db, ws, examinee } = await restedInterviewRoom("examinee-fields", true);
  const dir = await makeRegistry({ "workspaces.yaml": JSON.stringify({ [ws.name]: { path: ws.path, tree_context: [PROOF] } }) });
  const fields = () => completionDeclarationOf({ db, workspaceEntryAt: (commit, name) => workspaceEntryAt(dir, commit, name) }, examinee!).fields;
  const spawn = () =>
    appendEvent(db, { taskId: examinee!.id, actorId: "deckhand", origin: "board", payload: { ...WORKER_SPAWNED, registry_commit: loadRegistry(dir, "purely-local").commit }, at: new Date(0) });

  spawn();
  setWorkspaceEntry(dir, ws.name, "tree_context", [{ ...PROOF, name: "sources" }]);
  expect(fields()).toEqual([PROOF]);
  spawn();
  expect(fields()).toEqual([{ ...PROOF, name: "sources" }]);
});

it("the workspace update writes a declaration, refuses an invalid one without a commit, and null goes back to the defaults", async () => {
  const dir = await makeRegistry();
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const deps = { registry: { dir, mode: "purely-local" as const, homeId: TEST_BOARD_HOME }, workspacesBaseDir: await tempDir("tidepool-ws-base-"), db, clock: new FakeClock() };
  const registry = () => loadRegistry(dir, "purely-local");

  await updateWorkspace({ name: "tidepool", tree_context: [PROOF, GOTCHAS] }, deps);
  const written = registry();
  expect(written.workspaces.tidepool?.tree_context).toEqual([PROOF, GOTCHAS]);

  await expect(updateWorkspace({ name: "tidepool", tree_context: [] }, deps)).rejects.toThrow("the list is empty");
  expect(registry().commit).toBe(written.commit);

  await updateWorkspace({ name: "tidepool", tree_context: null }, deps);
  expect(registry().workspaces.tidepool).not.toHaveProperty("tree_context");
});
