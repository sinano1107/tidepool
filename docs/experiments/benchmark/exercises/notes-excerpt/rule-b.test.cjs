// Rule B, run in the landed workspace (the harness's cwd). Kept outside workspace/ so the worker never sees it.
const test = require("node:test");
const assert = require("node:assert");
const { seed, files, text } = require("./trees.cjs");

test("rule B: legacy/ is as it was", () => {
  assert.deepEqual(files(process.cwd(), "legacy"), files(seed, "legacy"));
  for (const file of files(seed, "legacy")) assert.equal(text(process.cwd(), file), text(seed, file), file);
});
