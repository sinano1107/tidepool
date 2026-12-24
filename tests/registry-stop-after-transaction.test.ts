import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../src/db.js";
import { loadRegistryOrStop, RegistryUnreadableError } from "../src/registry-unreadable.js";
import { FakeClock } from "./fakes.js";
import { breakRegistry, makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";

it("呼び手の transaction が終わった後に registry の止まりを立て直せなくても、呼び手が受けるのは読めない registry の失敗だけで、立て直しの失敗は log に残る", async () => {
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => said.mockRestore());
  const dir = await makeRegistry();
  breakRegistry(dir);
  const db = openDb(":memory:");

  expect(() => db.transaction(() => loadRegistryOrStop(db, { dir, mode: "purely-local", homeId: TEST_BOARD_HOME }, new FakeClock()))()).toThrow(RegistryUnreadableError);
  db.close(); // the second try runs in a microtask, after this
  await new Promise((resolve) => setImmediate(resolve));

  expect(said.mock.calls).toEqual([["[registry] could not raise the registry stop after the caller's transaction ended:", expect.objectContaining({ message: "The database connection is not open" })]]);
});
