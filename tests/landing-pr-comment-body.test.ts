import { expect, it } from "vitest";
import { GITHUB_BODY_MAX } from "../src/github-body.js";
import { composeLaterWorkComment } from "../src/landing.js";

const repair = {
  task: {
    id: "t-repair",
    title: "repair the login fix",
    completion_report: "fixed the null check; declined the rename, see #12",
    tree_context: [{ name: "verification", title: "Verification", text: "ran the login tests" }],
  },
  author: { name: "kani", icon: "🦀" },
};
const review = {
  task: { id: "t-review", title: "review: fix login", completion_report: "the repair addresses the finding", tree_context: null },
  author: { name: "same", icon: "🦈" },
};

// #4152 / ADR 0453 決定7: 根より後に完了した task ごとに見出し・完了報告・保存した欄名の木の文脈を並べ、帰属の段落は末尾に task の順で素のまま置く
it("PR へのコメントは task ごとに見出しと完了報告と木の文脈を完了の順に並べ、agent の書いた参照は包み、帰属の段落を末尾に並べる", () => {
  expect(composeLaterWorkComment("t-root", [repair, review])).toBe(
    "# repair the login fix (task t-repair)\n\n## Completion report\n\nfixed the null check; declined the rename, see <code>#12</code>\n\n" +
      "## Verification\n\nran the login tests\n\n" +
      "# review: fix login (task t-review)\n\n## Completion report\n\nthe repair addresses the finding\n\n" +
      "🦀 kani · task t-repair · tidepool\n\n🦈 same · task t-review · tidepool",
  );
});

// spec #4144: コメントも PR 本文と同じ上限の規則 —— 中身を切って根を名指す印を付け、帰属の段落はすべて残す
it("上限を超えるコメントは中身を切って根の task を名指す印を付け、帰属の段落はすべて残す", () => {
  const long = { ...repair, task: { ...repair.task, completion_report: "x".repeat(GITHUB_BODY_MAX) } };

  const body = composeLaterWorkComment("t-root", [long, review]);

  expect(body.length).toBeLessThanOrEqual(GITHUB_BODY_MAX);
  expect(body).toContain("The full text is in board task t-root.");
  expect(body.endsWith("🦀 kani · task t-repair · tidepool\n\n🦈 same · task t-review · tidepool")).toBe(true);
});
