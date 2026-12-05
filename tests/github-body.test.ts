import { expect, it } from "vitest";
import { composeGitHubBody } from "../src/github-body.js";

const TRAILER = ["NOTICE", "Closes #49", "🦀 fake-worker · task t-1 · tidepool"];
const TAIL = "\n\nNOTICE\n\nCloses #49\n\n🦀 fake-worker · task t-1 · tidepool";

const compose = (content: string | null) => composeGitHubBody({ content, trailer: TRAILER, taskId: "t-1" });

// ADR 0453 決定7 / ADR 0445 テスト3: agent の書いた閉じるキーワードと @ は code span に包み、盤面の Closes と帰属は素のまま
it("agent の書いた閉じるキーワードの参照と @ は code span に包まれ、盤面の後置は素のまま残る", () => {
  expect(compose("Closes #12, fixes owner/repo#3 and @someone")).toBe(`\`Closes #12\`, \`fixes owner/repo#3\` and \`@someone\`${TAIL}`);
});

// 包みの backtick が中身の backtick と組むと span が割れて参照が素に出る —— 包みは中身に無い長さの連なりで、隣の ` や \ とは空白で離す。
// 既存の span の中の一致は字面に backtick が見えるが、span は割れず code のまま
it("中身に backtick があれば、包みはそのどれとも組まない長さの連なりになり、既存の span を割らない", () => {
  expect(compose("`foo Closes #12 bar`")).toBe(`\`foo \`\`Closes #12\`\` bar\`${TAIL}`);
  expect(compose("a ` stray. Closes #12")).toBe(`a \` stray. \`\`Closes #12\`\`${TAIL}`);
  expect(compose("`Closes #12")).toBe(`\` \`\`Closes #12\`\`${TAIL}`);
  expect(compose("\\@b")).toBe(`\\ \`@b\`${TAIL}`);
  expect(compose("``a ` @b``")).toBe(`\`\`a \` \`\`\`@b\`\`\` \`\`${TAIL}`);
});

// 3つ以上の backtick の包みが行頭に来て閉じが次の行にあると、その行は fence の開きになり後ろを呑む。続く名指しの包み同士が接すると連なりが伸び、
// 中身の同じ長さの連なりと組む
it("改行をまたぐ参照は1行に畳んで包み、接する名指しは包み同士が連ならない", () => {
  expect(compose("`a` ``b``\nCloses\n#12")).toBe(`\`a\` \`\`b\`\`\n\`\`\`Closes #12\`\`\`${TAIL}`);
  expect(compose("`` @a-@b")).toBe(`\`\` \`@a\`-\`@b\`${TAIL}`);
});

// 行末が CRLF でも fence を見分ける(完了報告は trim だけで改行を揃えない)
it("CRLF の fence の中は包まず、閉じない CRLF の fence も閉じる", () => {
  expect(compose("```\r\n@x")).toBe(`\`\`\`\r\n@x\n\`\`\`${TAIL}`);
});

// fenced code の中は inline の解釈が無く素の字面のまま表示される —— 包むと backtick が見えるだけなので触らない
it("fenced code の中の一致は包まず、閉じた後の地の文の一致は包む", () => {
  expect(compose("```java\n@Override Closes #12\n```\n~~~\n@x\n~~~~\n@after")).toBe(`\`\`\`java\n@Override Closes #12\n\`\`\`\n~~~\n@x\n~~~~\n\`@after\`${TAIL}`);
});

// 閉じない fence と行頭の `<!--` は文書の終わりまで呑む —— 盤面の後置が code や注釈に入らないよう、開きと同じ字と字下げで閉じる
// (list の項の中の fence を字下げ0の行で閉じると、項が終わって新しい fence が開く)
it("閉じない fence と HTML 注釈は、後置の前で開きと同じ字・長さ・字下げで閉じられる", () => {
  expect(compose("```\n@x")).toBe(`\`\`\`\n@x\n\`\`\`${TAIL}`);
  expect(compose("- item\n  ~~~~\n  code")).toBe(`- item\n  ~~~~\n  code\n  ~~~~${TAIL}`);
  expect(compose("<!-- note\nCloses #3")).toBe(`<!-- note\n\`Closes #3\`\n-->${TAIL}`);
  expect(compose("<!-- a --> @b")).toBe(`<!-- a --> \`@b\`${TAIL}`);
  expect(compose("<!--\n```\n-->\n@b")).toBe(`<!--\n\`\`\`\n-->\n\`@b\`${TAIL}`);
});

const MARKER = "[Cut at GitHub's limit of 65536 characters. The full text is in board task t-1.]";
const codePoints = (text: string) => [...text].length;

// ADR 0453 決定7: 上限は組むときに守る。中身を切って印を付け、後置(定型フッタ・Closes・帰属)は丸ごと残す。字数は code point
it("ちょうど 65,536 字の本文は切らず、1字超えると中身を切って印を付け、後置を丸ごと残して 65,536 字に収める", () => {
  const fits = "x".repeat(65536 - codePoints(TAIL));
  expect(compose(fits)).toBe(`${fits}${TAIL}`);

  const cut = compose(`${fits}y`);
  expect(codePoints(cut)).toBe(65536);
  expect(cut).toBe(`${"x".repeat(65536 - codePoints(TAIL) - codePoints(MARKER) - 2)}\n\n${MARKER}${TAIL}`);
});

/** 切った中身に使える字数 —— 上限から後置・印・その間の空行を引いた残り。 */
const ROOM = 65536 - codePoints(TAIL) - codePoints(MARKER) - 2;

// 切り口が agent の span と参照の途中に落ちても、`Closes #1` を素に出さない(包みの途中で切ると開いたままの span が後ろを素に戻す)
it("切り口が span の中の参照に落ちると、残った参照の切れ端が閉じた包みに入る", () => {
  const head = "x".repeat(ROOM - 19);
  expect(compose(`${head} \`foo Closes #123456789 bar\`${"z".repeat(1000)}`)).toBe(`${head} \`foo \`\`Closes #1\`\`\n\n${MARKER}${TAIL}`);
});

// 切り口が fence の中なら閉じる行を足してから印と後置を置く。閉じる行も上限に数える
it("切り口が fence の中に落ちると、閉じる行を含めて 65,536 字に収め、印と後置は fence の外に出る", () => {
  expect(compose(`\`\`\`\n${"x".repeat(70000)}`)).toBe(`\`\`\`\n${"x".repeat(ROOM - 8)}\n\`\`\`\n\n${MARKER}${TAIL}`);
});

it("切り口はサロゲートペアを割らない", () => {
  expect(compose("😀".repeat(70000))).toBe(`${"😀".repeat(ROOM)}\n\n${MARKER}${TAIL}`);
});

// GitHub の文書の形: 大文字・コロン・issue の URL・GH-N も閉じる。team の名指しも通知する。メールアドレスと語の途中は対象でない
it("大文字・コロン付き・URL・GH- の参照と team の名指しも包み、メールアドレスと語の途中の一致は包まない", () => {
  expect(compose("CLOSES: #10\nResolved https://github.com/o/r/issues/1, fix GH-7, cc @org/team. mail a@b.com, prefixes #3")).toBe(
    `\`CLOSES: #10\`\n\`Resolved https://github.com/o/r/issues/1\`, \`fix GH-7\`, cc \`@org/team\`. mail a@b.com, prefixes #3${TAIL}`,
  );
});
