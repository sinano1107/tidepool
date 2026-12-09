import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkoutSkillInjection } from "../src/skill-injection.js";
import { tempDir } from "./temp-dir.js";

it("SKILL.md が閉じの --- で終わっても、注入する本文に frontmatter を入れない(CLI と同じ正規化)", async () => {
  const checkout = await tempDir("tidepool-injection-");
  mkdirSync(join(checkout, ".claude/skills/guide"), { recursive: true });
  writeFileSync(join(checkout, ".claude/skills/guide/SKILL.md"), "﻿---\r\nname: guide\r\n---");
  expect(checkoutSkillInjection(checkout, "claude-code", { injectSkills: ["guide"], systemPrompt: "" }).injected).toEqual([
    { name: "guide", path: ".claude/skills/guide/SKILL.md", body: "" },
  ]);
});
