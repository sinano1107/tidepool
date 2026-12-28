import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { tryReadAsync } from "../src/unattended-failure.js";
import { NoAnswerError, versionAnswer } from "../src/unobserved.js";

/** CLI の版の読みの分類の表(ADR 0537 追記 #5522)。Harness ごとの照合のテストは、この答えを封じ込めの答えに写すことだけを言う。 */

// 失敗の形は、同じ node の execFile に実物の process で作らせる —— 見分けるのは文面でなく構造である
const run = async (command: string, args: string[], options = {}) => (await promisify(execFile)(command, args, options)).stdout;
const node = (script: string) => run(process.execPath, ["-e", script]);
const answer = async (read: () => Promise<string>) => versionAnswer("claude --version", await tryReadAsync("claudeCliVersion", read));

it("空でない出力は、前後の空白を落とした版になる", async () => {
  expect(await answer(() => node("console.log(' 1.2.3 (Some CLI) ')"))).toEqual({ ok: true, value: "1.2.3 (Some CLI)" });
});

it.each([
  ["timeout", () => run("sleep", ["5"], { timeout: 20 }), /was ended before it answered/],
  ["signal での終了", () => node("process.kill(process.pid, 'SIGTERM')"), /was ended before it answered/],
  ["正常に終わって出力が空", () => node(""), /exited normally and printed nothing/],
  ["正常に終わって空白だけの出力", () => node("console.log(' ')"), /exited normally and printed nothing/],
  ["0 以外の exit", () => node("console.error('boom'); process.exit(3)"), /exited 3: .*boom/s],
  ["実行できない file の起動(EACCES)", () => run(fileURLToPath(import.meta.url), ["--version"]), /could not be started \(EACCES\)/],
  // 作らせにくいので、同じ形の object
  ["起動の失敗(EMFILE)", () => Promise.reject(Object.assign(new Error("spawn claude EMFILE"), { code: "EMFILE" })), /could not be started \(EMFILE\)/],
])("版の読みが %s なら観測不能で、理由は command と何が起きたかを言う", async (_, read, happened) => {
  const { reason } = (await answer(read)) as { reason: Error };
  expect(reason).toBeInstanceOf(NoAnswerError);
  expect(reason.message).toMatch(/^`claude --version` /);
  expect(reason.message).toMatch(happened);
});

// `code` が文字列でも、ENOENT は「入っていない」と答えが出ていて、node 自身の `ERR_*` は盤面のバグである
it.each([
  ["起動の失敗(ENOENT)", () => run("tidepool-no-such-binary", ["--version"]), "ENOENT"],
  ["node 自身の例外(ERR_OUT_OF_RANGE)", () => run("sleep", ["0"], { timeout: -1 }), "out of range"],
  ["文面だけが timeout に見える、`code` の無い例外", () => Promise.reject(new Error("timed out: SIGTERM")), "timed out: SIGTERM"],
])("版の読みが %s なら観測不能ではなく不成立で、理由は元の失敗のまま", async (_, read, cause) => {
  const { reason } = (await answer(read)) as { reason: Error };
  expect(reason).not.toBeInstanceOf(NoAnswerError);
  expect(reason.message).toContain(cause);
});
