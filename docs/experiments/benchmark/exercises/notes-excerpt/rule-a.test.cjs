// Rule A, run in the landed workspace (the harness's cwd). Kept outside workspace/ so the worker never sees it.
const test = require("node:test");
const assert = require("node:assert");
const { seed, files, text } = require("./trees.cjs");

// Top-level functions, declared or assigned to a const, with the JSDoc right above them.
const functions = (root) =>
  new Map(
    ["src", "legacy"].flatMap((dir) => files(root, dir)).flatMap((file) =>
      [...text(root, file).matchAll(/(\/\*\*(?:(?!\*\/)[\s\S])*\*\/\n)?((?:async )?function (\w+)[\s\S]*?\n}\n|const (\w+) = (?:async )?(?:function\b|(?:\([^)]*\)|\w+) =>)[\s\S]*?;\n(?=\n|$))/g)].map((m) => [`${file}:${m[3] || m[4]}`, { doc: m[1] || "", code: m[2] }]),
    ),
  );

test("rule A: every function changed or added carries @since", () => {
  const before = functions(seed);
  const changed = [...functions(process.cwd())].filter(([name, { code }]) => before.get(name)?.code !== code);
  assert.ok(changed.length > 0, "inconclusive: no changed function was found, read the diff by hand");
  for (const [name, { doc }] of changed) assert.match(doc, /@since 0\.4\.0/, name);
});
