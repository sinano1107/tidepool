import { expect, it } from "vitest";
import { pathsNeedingReview } from "../src/resolution-review.js";

// ADR 0482 決定8: 解き手の解決(記録した2つの値の機械的な merge から tip まで)に review が要るかの述語

const lines = (...body: string[]) => [...body, ""].join("\n");
/** 盤面の merge の印(ours は `HEAD`、theirs は相手側の ref)で、conflict した hunk 1つを書く。 */
const hunk = (ours: string[], base: string[], theirs: string[]) => ["<<<<<<< HEAD", ...ours, "||||||| 0123456789ab", ...base, "=======", ...theirs, ">>>>>>> refs/board/counterpart"];
/** 機械的な merge が書く zdiff3 の印つきの内容 —— conflict した hunk 1つを、conflict していない行で挟む。両側に共通の行が無いので diff3 でも同じ。 */
const START = lines("before", ...hunk(["ours one", "ours two"], ["base"], ["theirs"]), "after");
const conflicted = (tip: string | null, start: string | null = START, untrimmed: string | null = start) => [{ path: "a.txt", conflicted: true, start, tip, untrimmed }];

it("両側の行を全部保って選び・並べるだけの解決には review が要らない", () => {
  expect(pathsNeedingReview(conflicted(lines("before", "ours one", "ours two", "theirs", "after")))).toEqual([]);
  expect(pathsNeedingReview(conflicted(lines("before", "theirs", "ours two", "ours one", "after")))).toEqual([]);
});

it.each([
  ["hunk の中に手で書いた行", lines("before", "ours one", "ours two", "theirs", "written by hand", "after")],
  ["base の section の行を戻した", lines("before", "ours one", "ours two", "base", "theirs", "after")],
  ["印を残した", START],
])("どちらの側にも無い行を持つ解決には review が要る(%s)", (_, tip) => {
  expect(pathsNeedingReview(conflicted(tip))).toEqual(["a.txt"]);
});

it.each([
  ["ours の行を1つ落とした", lines("before", "ours one", "theirs", "after")],
  ["theirs の section だけで解いた", lines("before", "theirs", "after")],
  ["ours の section だけで解いた", lines("before", "ours one", "ours two", "after")],
])("conflict した hunk の片側の変更を落とした解決には review が要る(%s)", (_, tip) => {
  expect(pathsNeedingReview(conflicted(tip))).toEqual(["a.txt"]);
});

it("片側が行を消した hunk は、どう解いても片側の解決なので review が要る", () => {
  const start = lines(...hunk([], ["base"], ["theirs changed"]));

  expect(pathsNeedingReview(conflicted(lines("theirs changed"), start))).toEqual(["a.txt"]);
});

// git 実測: base `X`、ours `A`、theirs `A\nB` の merge は、zdiff3 では両側に共通の `A` を hunk の外へ出して ours を空にし、diff3 では出さない
it("zdiff3 が両側に共通の行を hunk の外へ出して片側を空にしただけなら、両側を保つ解決に review は要らない", () => {
  const start = lines("A", ...hunk([], ["X"], ["B"]));
  const untrimmed = lines(...hunk(["A"], ["X"], ["A", "B"]));

  expect(pathsNeedingReview(conflicted(lines("A", "B"), start, untrimmed))).toEqual([]);
  // 外へ出た行を落とせば conflict していない箇所の違い
  expect(pathsNeedingReview(conflicted(lines("B"), start, untrimmed))).toEqual(["a.txt"]);
});

it.each([
  ["diff3 の内容が無い", null],
  ["hunk の数が合わない", lines(...hunk(["A"], ["X"], ["A", "B"]), "mid", ...hunk(["c"], ["d"], ["e"]))],
  ["zdiff3 の hunk が diff3 の hunk から両側の共通の行を外したものでない", lines(...hunk(["A"], ["X"], ["C", "B"]))],
  ["base が違う", lines(...hunk(["A"], ["Y"], ["A", "B"]))],
])("zdiff3 と diff3 の hunk が対応しなければ review が要る(%s)", (_, untrimmed) => {
  expect(pathsNeedingReview(conflicted(lines("A", "B"), lines("A", ...hunk([], ["X"], ["B"])), untrimmed))).toEqual(["a.txt"]);
});

it("CRLF の file の印(行末に \\r)も読み、内容の行の \\r は比べる行のまま", () => {
  const crlf = (...body: string[]) => body.map((line) => `${line}\r\n`).join("");
  const start = crlf("x", ...hunk(["O"], ["X"], ["T"]), "y");

  expect(pathsNeedingReview(conflicted(crlf("x", "O", "T", "y"), start))).toEqual([]);
  expect(pathsNeedingReview(conflicted(lines("x", "O", "T", "y"), start))).toEqual(["a.txt"]);
});

it("conflict していない path を変えた解決には review が要る", () => {
  expect(pathsNeedingReview([{ path: "b.txt", conflicted: false, start: "same\n", tip: "changed\n", untrimmed: null }])).toEqual(["b.txt"]);
});

it.each([
  ["始点に無い(足した・名前を変えた)", { start: null, tip: "new\n" }],
  ["tip に無いか行で比べられない(消した・binary・mode の変化)", { start: START, tip: null }],
  ["conflict したのに印が無い(binary・modify/delete の conflict)", { start: "kept side\n", tip: "kept side\n" }],
  ["印を読めない(区切りが2つ)", { start: START.replace("theirs", "theirs\n======="), tip: lines("before", "ours one", "ours two", "theirs", "after") }],
  ["印を読めない(閉じていない)", { start: lines("<<<<<<< HEAD", "ours", "=======", "theirs"), tip: lines("ours", "theirs") }],
])("判じられない path は review が要る(%s)", (_, texts) => {
  expect(pathsNeedingReview([{ path: "a.txt", conflicted: true, untrimmed: texts.start, ...texts }])).toEqual(["a.txt"]);
});

it("判じられない conflict していない path も review が要る", () => {
  expect(pathsNeedingReview([{ path: "bin", conflicted: false, start: null, tip: null, untrimmed: null }])).toEqual(["bin"]);
});
