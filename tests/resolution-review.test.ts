import { expect, it } from "vitest";
import { pathsNeedingReview } from "../src/resolution-review.js";

// ADR 0482 決定8: 解き手の解決(記録した2つの値の機械的な merge から tip まで)に review が要るかの述語

/** 機械的な merge が書く zdiff3 の印つきの内容 —— conflict した hunk 1つを、conflict していない行で挟む。 */
const START = ["before", "<<<<<<< HEAD", "ours one", "ours two", "||||||| 0123456789ab", "base", "=======", "theirs", ">>>>>>> refs/board/counterpart", "after", ""].join("\n");
const lines = (...body: string[]) => [...body, ""].join("\n");
const conflicted = (tip: string | null, start: string | null = START) => [{ path: "a.txt", conflicted: true, start, tip }];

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
  const start = lines("<<<<<<< HEAD", "||||||| 0123456789ab", "base", "=======", "theirs changed", ">>>>>>> refs/board/counterpart");

  expect(pathsNeedingReview(conflicted(lines("theirs changed"), start))).toEqual(["a.txt"]);
});

it.each([
  ["conflict していない行を変えた", lines("before, edited", "ours one", "ours two", "theirs", "after")],
  ["conflict していない行の後ろに足した", lines("before", "ours one", "ours two", "theirs", "after", "appended")],
])("conflict した path の conflict していない箇所で機械的な merge と違う解決には review が要る(%s)", (_, tip) => {
  expect(pathsNeedingReview(conflicted(tip))).toEqual(["a.txt"]);
});

it("conflict していない path を変えた解決には review が要る", () => {
  expect(pathsNeedingReview([{ path: "b.txt", conflicted: false, start: "same\n", tip: "changed\n" }])).toEqual(["b.txt"]);
});

it.each([
  ["始点に無い(足した・名前を変えた)", { start: null, tip: "new\n" }],
  ["tip に無いか行で比べられない(消した・binary・mode の変化)", { start: START, tip: null }],
  ["conflict したのに印が無い(binary・modify/delete の conflict)", { start: "kept side\n", tip: "kept side\n" }],
  ["印を読めない(区切りが2つ)", { start: START.replace("theirs", "theirs\n======="), tip: lines("before", "ours one", "ours two", "theirs", "after") }],
  ["印を読めない(閉じていない)", { start: lines("<<<<<<< HEAD", "ours", "=======", "theirs"), tip: lines("ours", "theirs") }],
])("判じられない path は review が要る(%s)", (_, texts) => {
  expect(pathsNeedingReview([{ path: "a.txt", conflicted: true, ...texts }])).toEqual(["a.txt"]);
});

it("判じられない conflict していない path も review が要る", () => {
  expect(pathsNeedingReview([{ path: "bin", conflicted: false, start: null, tip: null }])).toEqual(["bin"]);
});
