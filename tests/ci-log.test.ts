import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { CI_EXCERPT_CAP, ciFailureExcerpts } from "../src/ci-log.js";

// ADR 0516 決定7: 盤面が失敗したジョブのログ(`gh run view --log-failed`)から、ジョブごとのエラー箇所を切り出す。例は実際の CI のログを
// 縮めたもの(shard の test は run 50713129320、lint は run 48988757762、typecheck は run 47507717349)
const fixture = (name: string) => readFileSync(new URL(`fixtures/gh-run-log-failed-${name}.txt`, import.meta.url), "utf8");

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

it(`抜粋はジョブごとに ${CI_EXCERPT_CAP} 文字で切り、切ったことを返す`, () => {
  const line = (text: string) => `check\tRun npm run typecheck\t2026-12-05T10:08:04.8076958Z ${text}`;
  const errors = Array.from({ length: 200 }, (_, i) => line(`src/a.ts(${i},1): error TS2322: Type 'string' is not assignable to type 'number'.`));
  const log = [line("##[group]Run npm run typecheck"), line("##[endgroup]"), ...errors, line("##[error]Process completed with exit code 2.")].join("\n");

  const [excerpt] = ciFailureExcerpts(log);

  expect(excerpt!.truncated).toBe(true);
  expect(excerpt!.text).toHaveLength(CI_EXCERPT_CAP);
  expect(excerpt!.text.startsWith("src/a.ts(0,1): error TS2322")).toBe(true);
});
