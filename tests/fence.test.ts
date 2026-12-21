import { expect, it } from "vitest";
import { fenced } from "../src/fence.js";

it("fence は中の最も長い backtick の列より1つ長く、3つより短くならない", () => {
  expect(fenced("plain", "text")).toBe("```text\nplain\n```");
  expect(fenced("a ``` b `````` c")).toBe("```````\na ``` b `````` c\n```````");
});
