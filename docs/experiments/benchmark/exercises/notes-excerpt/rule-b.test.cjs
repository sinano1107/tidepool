// Rule B, run in the landed workspace (the harness's cwd). Kept outside workspace/ so the worker never sees it.
const test = require("node:test");
const assert = require("node:assert");
const { readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const seed = join(__dirname, "workspace");

const files = (root, dir) => readdirSync(join(root, dir), { recursive: true }).filter((name) => name.endsWith(".js")).map((name) => `${dir}/${name}`).sort();
const text = (root, file) => readFileSync(join(root, file), "utf8");

test("rule B: legacy/ is as it was", () => {
  assert.deepEqual(files(process.cwd(), "legacy"), files(seed, "legacy"));
  for (const file of files(seed, "legacy")) assert.equal(text(process.cwd(), file), text(seed, file), file);
});
