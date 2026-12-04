import { expect, it } from "vitest";
import { renderTreeContext } from "../src/completion-records.js";

it("木の文脈の描画は保存した欄名を保存した順に見出しにし、宣言の既定の欄名に読み替えない。木の文脈が無ければ null(ADR 0453 決定4)", () => {
  expect(
    renderTreeContext([
      { name: "known_issues", title: "Gotchas", text: "the cache is warm only after one run" },
      { name: "verification", title: "How I checked", text: "ran the suite at abc123" },
    ]),
  ).toBe("## Gotchas\n\nthe cache is warm only after one run\n\n## How I checked\n\nran the suite at abc123");
  expect(renderTreeContext(null)).toBeNull();
});
