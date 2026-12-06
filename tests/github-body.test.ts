import { expect, it } from "vitest";
import { composeGitHubBody, unwrappedReferences, wrapReferencesInBackticks } from "../src/github-body.js";

const TRAILER = ["NOTICE", "Closes #49", "🦀 fake-worker · task t-1 · tidepool"];
const TAIL = "\n\nNOTICE\n\nCloses #49\n\n🦀 fake-worker · task t-1 · tidepool";

const compose = (content: string | null) => composeGitHubBody({ content, trailer: TRAILER, taskId: "t-1" });

// #4149 / spec #4144: agent の書いた issue の参照と @ は <code> に包み、盤面の Closes と帰属の段落は素のまま
it("agent の書いた参照と @ は <code> に包まれ、定型フッタ・Closes・帰属の段落は素のまま残る", () => {
  expect(compose("Closes #12, fixes owner/repo#3 and @someone")).toBe("Closes <code>#12</code>, fixes <code>owner/repo#3</code> and <code>@someone</code>" + TAIL);
});

// spec #4144 user story 28: 閉じるキーワードの有無を問わず参照の形を全部包む。メールアドレスは名指しでない。
// GitHub の描画: `<code>` の中でも `https://` と `www.` は自動リンクになり、scheme と host の無い o/r/issues/N も参照になる
it("URL(scheme と host の無い形も)・GH-・team の名指しも包み、URL の : と . は文字参照にし、メールアドレスは包まない", () => {
  expect(compose("see https://www.github.com/o/r/issues/1, o/r/pull/2, GH-7 and @org/team. mail a@b.com")).toBe(
    `see <code>https&#58;//www&#46;github&#46;com/o/r/issues/1</code>, <code>o/r/pull/2</code>, <code>GH-7</code> and <code>@org/team</code>. mail a@b.com${TAIL}`,
  );
});

// GitHub の描画で効いた形: 強調の `_`・`*`・`**` の中、`\` の後、文字参照で書いた `#` と `@`
it("強調の中・\\ の後の参照も包み、文字参照の & は &amp; にして # や @ に戻らないようにする", () => {
  expect(compose("_@octocat_ and _Closes #12_")).toBe(`_<code>@octocat</code>_ and _Closes <code>#12</code>_${TAIL}`);
  expect(compose("*Closes* #12 and Closes **#13**")).toBe(`*Closes* <code>#12</code> and Closes **<code>#13</code>**${TAIL}`);
  expect(compose("Closes \\#12")).toBe(`Closes \\ <code>#12</code>${TAIL}`);
  expect(compose("&#64;octocat and &commat;x and Closes &#x23;12")).toBe(`&amp;<code>#64</code>;octocat and &amp;commat;x and Closes &amp;#x23;12${TAIL}`);
});

// <code> の包みは中身の構文に依らず code になる —— fence・既存の span・HTML block・対の無い backtick の後のどこでも同じに包む
it("fence・既存の span・<details>・対の無い backtick の後の参照も同じく <code> に包む", () => {
  expect(compose("```\n@x #1\n```")).toBe(`\`\`\`\n<code>@x</code> <code>#1</code>\n\`\`\`${TAIL}`);
  expect(compose("`foo Closes #12 bar`")).toBe(`\`foo Closes <code>#12</code> bar\`${TAIL}`);
  expect(compose("<details>\ncc @octocat, Closes #12\n</details>")).toBe(`<details>\ncc <code>@octocat</code>, Closes <code>#12</code>\n</details>${TAIL}`);
  expect(compose("a ` stray. Closes #12 and Closes #13")).toBe(`a \` stray. Closes <code>#12</code> and Closes <code>#13</code>${TAIL}`);
});

const MARKER = "[Cut at GitHub's limit of 65536 characters. The full text is in board task t-1.]";

// spec #4144: 上限は組むときに守る。字数は UTF-16 の単位(code point 以上なので GitHub がどちらで数えても超えない)
it("ちょうど 65,536 字の本文は切らない", () => {
  const fits = "x".repeat(65536 - TAIL.length);
  expect(compose(fits)).toBe(`${fits}${TAIL}`);
});

// 切った中身は、中身のどの backtick の連なりより長い fence に入る —— 参照は効かず、中身の構文が印と後ろの段落を呑まない。残すのは収まる最大
it("1字超えると、中身の頭を fence に入れて印を付け、定型フッタ・Closes・帰属の段落を丸ごと残して 65,536 字ちょうどに収める", () => {
  const head = "x".repeat(65536 - TAIL.length);
  const cut = compose(`\`\`\`\` <!-- Closes #12\n${head}y`);
  const room = 65536 - TAIL.length - MARKER.length - "`````\n\n`````\n\n".length;
  expect(cut).toBe(`\`\`\`\`\`\n${`\`\`\`\` <!-- Closes #12\n${head}`.slice(0, room)}\n\`\`\`\`\`\n\n${MARKER}${TAIL}`);
  expect(cut.length).toBe(65536);
});

it("切り口はサロゲートペアを割らない", () => {
  const cut = compose("😀".repeat(40000));
  expect(cut).toBe(`\`\`\`\n${"😀".repeat((65536 - TAIL.length - MARKER.length - "```\n\n```\n\n".length) >> 1)}\n\`\`\`\n\n${MARKER}${TAIL}`);
});

// ADR 0462 決定1: commit message と PR title は、PR 本文と同じ参照の定義を backtick で包む
it("commit message の参照は形を問わず backtick で包み、メールアドレスは包まない", () => {
  expect(wrapReferencesInBackticks("Fixes #12, GH-7, o/r#3, https://github.com/o/r/issues/1, github.com/o/r/pull/2, o/r/issues/4, @someone and @org/team. mail a@b.com")).toBe(
    "Fixes `#12`, `GH-7`, `o/r#3`, `https://github.com/o/r/issues/1`, `github.com/o/r/pull/2`, `o/r/issues/4`, `@someone` and `@org/team`. mail a@b.com",
  );
});

// ADR 0462 決定3: 包まれているかは参照の直前と直後の字だけで決める —— backtick の対は数えない
const TRICKY: [string, string][] = [
  ["already `#12` and `@x`", "already `#12` and `@x`"],
  ["`Fixes #13`", "`Fixes `#13``"],
  ["a ` stray. Fixes #12", "a ` stray. Fixes `#12`"],
  ["```\nFixes #1\n```", "```\nFixes `#1`\n```"],
  ["#1@x and GH-1GH-2", "`#1``@x` and `GH-1``GH-2`"],
];

it.each(TRICKY)("包まれた参照は包み直さず、閉じていない backtick の後・fence の中・隣り合う参照も包む: %j", (message, wrapped) => {
  expect(wrapReferencesInBackticks(message)).toBe(wrapped);
});

it.each(TRICKY)("包んだ出力は必ず包まれていると判定される: %j", (message) => {
  expect(unwrappedReferences(wrapReferencesInBackticks(message))).toEqual([]);
});

it("包まれていない参照だけを挙げる", () => {
  expect(unwrappedReferences("Fixes #12, keeps `#13`, cc @x")).toEqual(["#12", "@x"]);
});
