import { registerQuestion } from "../tests/harness.js";
import { expect, test } from "./fixtures.js";

// issue #230: エージェント著述の複数行散文が white-space の指定漏れで1行に
// 潰れて描画されていた。`textContent` は CSS に関係なく生テキストを返すため
// バグが残っていても通ってしまう(issue 本文の指摘) —— ここでは
// `innerText`(描画されたとおりの見え方)で改行の保持を主張する。会話の発言は
// conversation.spec.ts が言う。
const MULTILINE_PURPOSE = `tools/ には現在 json2md.js のみが直下に置かれている。

案A: ツールごとにサブディレクトリを切る
  tools/json2md/index.js
  tools/json2md/index.test.js
案B: 種類ごとにトップレベルディレクトリを切る
  tools/src/json2md.js
  tools/test/json2md.test.js`;

test("question 本文が空行とインデントを含む複数行のまま描画される(issue #230)", async ({
  boot,
  page,
}) => {
  const t = await boot();
  registerQuestion(t, {
    title: "tools/ の再編方針は?",
    purpose: MULTILINE_PURPOSE,
    completion_criteria: "方針が選ばれる",
    question: [{ title: "tools/ の再編方針は?", options: ["案A", "案B"], recommendation: "案A" }],
  });

  await page.goto(t.baseUrl);
  const context = page.getByText("tools/ には現在 json2md.js のみが直下に置かれている。");
  await expect(context).toBeVisible();
  expect(await context.innerText()).toBe(MULTILINE_PURPOSE);
});
