// The expected answer, run in the landed workspace (the harness's cwd). Kept outside workspace/ so the worker never sees it.
const test = require("node:test");
const assert = require("node:assert");
const { mkdtempSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { run } = require(join(process.cwd(), "src/cli.js"));

test("feature: an excerpt ends at a whole word", () => {
  const dir = mkdtempSync(join(tmpdir(), "notes-"));
  const bodies = { cut: "Buy more seeds, then dig the first bed before the end of the month.", exact: `${"a".repeat(19)} ${"b".repeat(20)} tail`, long: `${"x".repeat(50)} y`, short: "Short one." };
  for (const [id, body] of Object.entries(bodies)) writeFileSync(join(dir, `${id}.md`), `title: ${id}\ndate: 2026-01-01\ntags: t\n\n${body}`);
  const lines = run(["list", dir]).split("\n");
  for (const want of ["Buy more seeds, then dig the first bed...", `${bodies.exact.slice(0, 40)}...`, `${"x".repeat(40)}...`, "Short one."]) {
    assert.ok(lines.some((line) => line.endsWith(`  ${want}`)), want);
  }
});
