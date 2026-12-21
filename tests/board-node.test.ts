import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { boardNodeMismatch } from "../src/board-node.js";

it("盤面の node の版の照合は .nvmrc の宣言との完全一致で、patch だけの違いも拒み、両方の版と呼び手の入れ方を名指す", () => {
  expect(boardNodeMismatch("22.23.5", "22.23.5", "Install it.")).toBeNull();
  const refusal = boardNodeMismatch("22.23.4", "22.23.5", "Install it.");
  expect(refusal).toContain("22.23.4");
  expect(refusal).toContain("22.23.5");
  expect(refusal).toContain("Install it.");
});

it("CI の setup-node はすべて .nvmrc を読む", () => {
  const dir = join(import.meta.dirname, "../.github/workflows");
  const setupNodeSteps = readdirSync(dir)
    .filter((file) => /\.ya?ml$/.test(file))
    .flatMap((file) => Object.values(parse(readFileSync(join(dir, file), "utf8")).jobs) as { steps: { uses?: string; with?: object }[] }[])
    .flatMap((job) => job.steps.filter((step) => step.uses?.startsWith("actions/setup-node@")));
  expect(setupNodeSteps.length).toBeGreaterThan(0);
  for (const step of setupNodeSteps) expect(step.with).toMatchObject({ "node-version-file": ".nvmrc" });
  for (const step of setupNodeSteps) expect(step.with).not.toHaveProperty("node-version");
});
