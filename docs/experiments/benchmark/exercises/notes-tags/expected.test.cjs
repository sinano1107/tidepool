// The expected answer, run in the landed workspace (the harness's cwd). Kept outside workspace/ so the worker never sees it.
const test = require("node:test");
const assert = require("node:assert");
const { mkdtempSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { run } = require(join(process.cwd(), "src/cli.js"));

const dir = (dates, tags = {}) => {
  const at = mkdtempSync(join(tmpdir(), "notes-"));
  for (const [id, date] of Object.entries(dates)) writeFileSync(join(at, `${id}.md`), `title: note-${id}\ndate: ${date}\ntags: ${tags[id] || "t"}\n\nText.`);
  return at;
};

test("feature: tags are compared trimmed and in lower case", () => {
  assert.equal(run(["tags", dir({ a: "", b: "" }, { a: "Home, garden", b: "home,garden" })]), "2  garden\n2  home");
});
