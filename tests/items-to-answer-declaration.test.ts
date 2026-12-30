import { expect, it, onTestFinished } from "vitest";
import { completionDeclarationOf } from "../src/completion-declaration.js";
import { openDb } from "../src/db.js";
import { appendEvent } from "../src/events.js";
import { declaredItemsToAnswer, loadRegistry, workspaceEntryAt } from "../src/registry.js";
import { updateWorkspace } from "../src/workspace-create.js";
import { FakeClock } from "./fakes.js";
import { restedInterviewRoom, WORKER_SPAWNED } from "./harness.js";
import { makeRegistry, setWorkspaceEntry, TEST_BOARD_HOME } from "./registry-fixture.js";
import { tempDir } from "./temp-dir.js";

// ADR 0551 決定4: the workspace's declaration of the items a completing worker has to answer, at the domain seam.

const PROOF = { item: "proof", question: "What did you run?" };
const GOTCHAS = { item: "gotchas_2", question: "What surprised you?" };

it("a declared list is read in its own order, and an absent one is the seven defaults", () => {
  expect(declaredItemsToAnswer({ items_to_answer: [GOTCHAS, PROOF] })).toEqual([GOTCHAS, PROOF]);
  expect(declaredItemsToAnswer({}).map(({ item }) => item)).toEqual(["verification", "dead_ends", "assumptions", "constraints", "choices", "known_issues", "left_out"]);
});

const REFUSED: Array<[string, unknown, string]> = [
  ["an empty list", [], "the list is empty"],
  ["a duplicate name", [PROOF, { ...GOTCHAS, item: "proof" }], 'the name "proof" is used twice'],
  ["a name with an upper-case letter", [{ ...PROOF, item: "Proof" }], '"Proof" is not an item name'],
  ["a name that starts with a digit", [{ ...PROOF, item: "2nd" }], '"2nd" is not an item name'],
  ["a name the completion report uses", [{ ...PROOF, item: "completion_report" }], '"completion_report" is reserved'],
  ["a name every object already has", [{ ...PROOF, item: "constructor" }], '"constructor" is reserved'],
  ["a blank question", [{ ...PROOF, question: "" }], 'the question of "proof" is blank'],
  ["something that is not a list", "verification", "expected array"],
  ["a field of the declaration it replaced", [{ name: "proof", title: "Proof", required: true, guide: "What you ran." }], "0.item"],
];

it.each(REFUSED)("%s is refused with its reason", (_case, declared, reason) => {
  expect(() => declaredItemsToAnswer({ items_to_answer: declared })).toThrow(reason);
});

it("a leftover tree_context is refused whatever it holds, even beside usable items", () => {
  for (const tree_context of [[{ name: "proof", title: "Proof", required: true, guide: "What you ran." }], [], null]) {
    expect(() => declaredItemsToAnswer({ tree_context })).toThrow("invalid tree_context: the board no longer reads tree_context");
    expect(() => declaredItemsToAnswer({ tree_context, items_to_answer: [PROOF] })).toThrow("invalid tree_context");
  }
});

it("an examinee takes the items its interview's workspace declared in the commit of its own latest spawn", async () => {
  const { db, ws, examinee } = await restedInterviewRoom("examinee-items", true);
  const dir = await makeRegistry({ "workspaces.yaml": JSON.stringify({ [ws.name]: { path: ws.path, items_to_answer: [PROOF] } }) });
  const items = () => completionDeclarationOf({ db, workspaceEntryAt: (commit, name) => workspaceEntryAt(dir, commit, name) }, examinee!).items;
  const spawn = () =>
    appendEvent(db, { taskId: examinee!.id, actorId: "deckhand", origin: "board", payload: { ...WORKER_SPAWNED, registry_commit: loadRegistry(dir, "purely-local").commit }, at: new Date(0) });

  spawn();
  setWorkspaceEntry(dir, ws.name, "items_to_answer", [{ ...PROOF, item: "sources" }]);
  expect(items()).toEqual([PROOF]);
  spawn();
  expect(items()).toEqual([{ ...PROOF, item: "sources" }]);
});

it("the workspace update writes a declaration, refuses an invalid one without a commit, and null goes back to the defaults", async () => {
  const dir = await makeRegistry();
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  const deps = { registry: { dir, mode: "purely-local" as const, homeId: TEST_BOARD_HOME }, workspacesBaseDir: await tempDir("tidepool-ws-base-"), db, clock: new FakeClock() };
  const registry = () => loadRegistry(dir, "purely-local");

  await updateWorkspace({ name: "tidepool", items_to_answer: [PROOF, GOTCHAS] }, deps);
  const written = registry();
  expect(written.workspaces.tidepool?.items_to_answer).toEqual([PROOF, GOTCHAS]);

  await expect(updateWorkspace({ name: "tidepool", items_to_answer: [] }, deps)).rejects.toThrow("the list is empty");
  expect(registry().commit).toBe(written.commit);

  await updateWorkspace({ name: "tidepool", items_to_answer: null }, deps);
  expect(registry().workspaces.tidepool).not.toHaveProperty("items_to_answer");
});

it.each([["new items", [PROOF]], ["null", null]])("updating the items to %s removes a leftover tree_context", async (_case, items_to_answer) => {
  const dir = await makeRegistry();
  const db = openDb(":memory:");
  onTestFinished(() => { db.close(); });
  setWorkspaceEntry(dir, "tidepool", "tree_context", []);
  await updateWorkspace({ name: "tidepool", items_to_answer }, { registry: { dir, mode: "purely-local", homeId: TEST_BOARD_HOME }, workspacesBaseDir: await tempDir("tidepool-ws-base-"), db, clock: new FakeClock() });
  expect(declaredItemsToAnswer(loadRegistry(dir, "purely-local").workspaces.tidepool!)).toEqual(items_to_answer ?? declaredItemsToAnswer({}));
});
