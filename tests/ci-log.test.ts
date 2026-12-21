import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { checkoutMergeBase, ciFailureExcerpts } from "../src/ci-log.js";

// ADR 0516 決定7: 盤面が失敗したジョブのログ(`gh run view --log-failed`)から、ジョブごとのエラー箇所を切り出す。例は実際の CI のログを
// 縮めたもの(shard の test は run 50713129320、lint は run 48988757762、typecheck は run 47507717349、20 分の上限で止まった shard は
// run 50463316008、Playwright の e2e は run 48707565337)。1つのログは1つの run の `--log-failed`
const fixture = (name: string) => [readFileSync(new URL(`fixtures/gh-run-log-failed-${name}.txt`, import.meta.url), "utf8")];
/** 落ちた step だけの合成ログ —— `##[endgroup]` から runner の終了の行まで。 */
const stepLog = (job: string, lines: string[]) =>
  [`##[group]Run npm run typecheck`, "##[endgroup]", ...lines, "##[error]Process completed with exit code 2."]
    .map((text) => `${job}\tRun npm run typecheck\t2026-12-05T10:08:04.8076958Z ${text}`)
    .join("\n");
const tscErrors = (count: number) => Array.from({ length: count }, (_, i) => `src/a.ts(${i},1): error TS2322: Type 'string' is not assignable to type 'number'.`);

it("test のジョブは shard ごとに、失敗したテストのエラーの塊(FAIL の行から assertion・Expected/Received・stack の先頭まで)を色の符号を外して切り出す", () => {
  const [macos, ubuntu, ...rest] = ciFailureExcerpts(fixture("test-shards"));

  expect(rest).toEqual([]);
  expect(macos).toEqual({
    job: "test (macos-latest, 5/5)",
    truncated: false,
    text: [
      "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯",
      "",
      " FAIL  tests/codex-worker.test.ts > Codex の受験者は再実行でも出題の head の AGENTS.md から節を落とした版と注入する skill を受け取る(ADR 0493 決定5)",
      "AssertionError: expected [ { …(5) }, { …(5) }, { …(5) } ] to have a length of 4 but got 3",
      "",
      "- Expected",
      "+ Received",
      "",
      "- 4",
      "+ 3",
      "",
      " ❯ tests/codex-worker.test.ts:331:45",
      "    329|   expect((await api(t.baseUrl, \"POST\", `/api/tasks/${question.id}/answ…",
      "    330|   await runNow(t, examinee!);",
      "    331|   await vi.waitFor(() => expect(proc.calls).toHaveLength(4));",
      "       |                                             ^",
      "",
      "    332|",
      "    333|   const userTurn = proc.processes[3]!.stdin.read()?.toString();",
      "",
      "⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯",
    ].join("\n"),
  });
  // 1つの塊を分け合う2つの失敗と、その下に混ざった要約の行
  expect(ubuntu!.job).toBe("test (ubuntu-latest, 1/2)");
  expect(ubuntu!.text.match(/^ FAIL {2}tests\/instruction-spawn-line\.test\.ts > /gm)).toHaveLength(2);
  expect(ubuntu!.text).toContain("AssertionError: expected true to be falsy");
  expect(ubuntu!.text).toMatch(/\[1\/2\]⎯$/);
  expect(ubuntu!.text).not.toContain("✓");
});

it("check のジョブは、落ちた step の出力 —— lint の診断 —— を切り出す", () => {
  const [lint, ...rest] = ciFailureExcerpts(fixture("check-lint"));

  expect(rest).toEqual([]);
  expect(lint!.job).toBe("check");
  expect(lint!.text).toMatch(/^> lint\n> biome check --error-on-warnings\n\nsrc\/landing\.ts:1934:65 lint\/correctness\/noVoidTypeReturn ━+\n/);
  expect(lint!.text).toContain("  × The function should not return a value because its return type is void.");
  expect(lint!.text).toMatch(/Found 1 error\.\n[\s\S]*× Some errors were emitted while running checks\.$/);
});

it("typecheck の失敗は、通った lint の step を飛ばし、problem matcher が ##[error] を付けた tsc のエラーを運ぶ", () => {
  const excerpts = ciFailureExcerpts(fixture("check-typecheck"));
  expect(excerpts).toEqual([{ job: "check", truncated: false, text: expect.any(String) }]);
  const text = excerpts[0]!.text;

  expect(text).toMatch(/^> typecheck\n> tsc --noEmit && tsc -p webui\n\n##\[error\]tests\/board-term-prose\.test\.ts\(114,30\): error TS2345: /);
  expect(text).toMatch(/\n {2}Property 'githubVerbs' is missing in type /);
  expect(text).not.toContain("biome");
  expect(text).not.toContain("Process completed");
});

it("Playwright のジョブは、番号の付いた失敗の塊を先頭から運び、通ったテストや ✘ の一覧は運ばない", () => {
  const [e2e, ...rest] = ciFailureExcerpts(fixture("e2e"));

  expect(rest).toEqual([]);
  expect(e2e!.job).toBe("e2e");
  expect(e2e!.text).toMatch(/^1\) e2e\/agent-form-tier\.spec\.ts:53:1 › /);
  expect(e2e!.text).toContain("Error: Vitest failed to access its internal state.");
  expect(e2e!.text).not.toContain("✘");
});

it("上限で止まった step は終わりから運ぶ —— 止まった理由が残り、step の始まりは切れる", () => {
  const [timeout] = ciFailureExcerpts(fixture("test-timeout"));

  expect(timeout).toMatchObject({ job: "test (macos-latest, 4/5)", truncated: true });
  expect(timeout!.text).toMatch(/The test run exceeded 20 minutes and was stopped\. .*$/);
  expect(timeout!.text).not.toContain("> pretest");
});

it("長い step の出力は切ったことを返し、終わりのエラーを残す", () => {
  const [excerpt] = ciFailureExcerpts([stepLog("check", tscErrors(200))]);
  const whole = tscErrors(200).join("\n");

  expect(excerpt!.truncated).toBe(true);
  expect(excerpt!.text.length).toBeLessThan(whole.length);
  expect(whole.endsWith(excerpt!.text)).toBe(true);
});

it("長い vitest の要約は先頭から切る —— 最初の失敗の塊が残る", () => {
  const block = (i: number) => [` FAIL  tests/a.test.ts > case ${i}`, `AssertionError: expected ${i} to be 0`, "", ` ❯ tests/a.test.ts:${i}:1`, `⎯⎯⎯⎯⎯⎯⎯[${i}/300]⎯`];
  const summary = ["⎯⎯⎯⎯⎯⎯⎯ Failed Tests 300 ⎯⎯⎯⎯⎯⎯⎯", ...Array.from({ length: 300 }, (_, i) => block(i + 1)).flat()];
  const log = summary.map((text) => `test (ubuntu-latest, 1/2)\tUNKNOWN STEP\t2026-12-21T07:29:47.6426882Z ${text}`).join("\n");

  const [excerpt] = ciFailureExcerpts([log]);

  expect(excerpt!.truncated).toBe(true);
  expect(excerpt!.text.startsWith("⎯⎯⎯⎯⎯⎯⎯ Failed Tests 300 ⎯⎯⎯⎯⎯⎯⎯\n FAIL  tests/a.test.ts > case 1\n")).toBe(true);
  expect(excerpt!.text).not.toContain("case 300");
});

it("抜粋の合計にも上限があり、使い切った後のジョブは名前だけを残して抜粋を外す —— 複数の run にまたがっても", () => {
  const jobs = Array.from({ length: 12 }, (_, i) => `test (ubuntu-latest, ${i + 1}/12)`);
  const logs = [jobs.slice(0, 6), jobs.slice(6)].map((run) => run.map((job) => stepLog(job, tscErrors(200))).join("\n"));

  const excerpts = ciFailureExcerpts(logs);

  expect(excerpts.map(({ job }) => job)).toEqual(jobs);
  expect(excerpts[0]!.text).not.toBe("");
  expect(excerpts.at(-1)).toEqual({ job: jobs.at(-1), text: "", truncated: true });
  expect(excerpts.reduce((sum, { text }) => sum + text.length, 0)).toBeLessThan(excerpts[0]!.text.length * jobs.length / 2);
});

// ADR 0516 決定3: 落ちた run が試した merge ref の base は、ジョブのログの `actions/checkout` の行から読む。例は run 50713129320 の check ジョブの
// `gh run view --job <id> --log` を縮めたもの(#4917 の実測のコメント)
const CHECKOUT_LOG = [
  "check\tSet up job\t\uFEFF2026-12-21T02:16:58.1234567Z Current runner version: '2.330.0'",
  "check\tRun actions/checkout@v7\t2026-12-21T02:17:00.5372130Z [command]/usr/bin/git -c protocol.version=2 fetch --no-tags --prune --no-recurse-submodules --depth=1 origin +0ecf3fee744d2bdf98f364b394b3bc4e3f05bcc0:refs/remotes/pull/4907/merge",
  "check\tRun actions/checkout@v7\t2026-12-21T02:17:01.3019058Z Note: switching to 'refs/remotes/pull/4907/merge'.",
  "check\tRun actions/checkout@v7\t2026-12-21T02:17:01.3023041Z HEAD is now at 0ecf3fe Merge 58fc30a2b8f1ac3de48aa39ac3b7950eff98a67b into fdf38edf4e1ca7310c3fe9e7a27e26911c2adecb",
  "check\tRun npm run lint\t2026-12-21T02:17:20.0000000Z Checked 412 files.",
].join("\n");

it("checkout が PR の head を merge した行から、その base を読む", () => {
  expect(checkoutMergeBase(CHECKOUT_LOG, "58fc30a2b8f1ac3de48aa39ac3b7950eff98a67b")).toBe("fdf38edf4e1ca7310c3fe9e7a27e26911c2adecb");
});

it("別の head を merge した checkout と、merge ref を checkout しないログからは base を読まない", () => {
  expect(checkoutMergeBase(CHECKOUT_LOG, "1111111111111111111111111111111111111111")).toBeUndefined();
  expect(checkoutMergeBase("check\tRun actions/checkout@v7\t2026-12-21T02:17:01.3023041Z HEAD is now at 58fc30a Fix the lint", "58fc30a2b8f1ac3de48aa39ac3b7950eff98a67b"))
    .toBeUndefined();
});
