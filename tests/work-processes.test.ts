import { describe, expect, it } from "vitest";
import { workProcesses } from "../src/work-processes.js";
import { CHILD_THREAD, CLAUDE_BASELINE, CODEX_BASELINE, claudeCommand, codexCommand, row, SESSION } from "./container-listings.js";

describe("Codex の作業の process(ADR 0452 決定2)", () => {
  it("verb の時点の基線(codex と codex-code-mode-host)には作業の process が無い", () => {
    expect(workProcesses("codex", CODEX_BASELINE)).toEqual([]);
  });

  it("yield したコマンドを、sandbox の配管(codex-linux-sandbox・bwrap)でなくコマンドで名指し、起点を bwrap の環境変数で分ける", () => {
    const listing = [...CODEX_BASELINE, ...codexCommand(110, ["sleep", "72"], SESSION), ...codexCommand(120, ["sleep", "71"], CHILD_THREAD)];

    expect(workProcesses("codex", listing)).toEqual([
      { pid: 114, command: "sleep 72", startedByChild: false },
      { pid: 124, command: "sleep 71", startedByChild: true },
    ]);
  });

  it("コマンドが自分の環境変数を消しても、sandbox の bwrap の環境変数で子が起こしたと分かる", () => {
    const listing = [...CODEX_BASELINE, ...codexCommand(110, ["env", "-i", "sleep", "90"], CHILD_THREAD, {})];

    expect(workProcesses("codex", listing)).toEqual([{ pid: 114, command: "env -i sleep 90", startedByChild: true }]);
  });

  it("コマンドが自分で内側の bwrap を起こして環境変数を偽っても、起点はいちばん外の bwrap から読む(ADR 0452 決定5)", () => {
    const forged = { CODEX_SESSION_ID: SESSION, CODEX_THREAD_ID: SESSION };
    const listing = [...CODEX_BASELINE, ...codexCommand(110, ["bwrap", "--dev-bind", "/", "/"], CHILD_THREAD, forged), row(115, 114, ["sleep", "90"], forged)];

    expect(workProcesses("codex", listing)).toEqual([{ pid: 115, command: "sleep 90", startedByChild: true }]);
  });

  it("bwrap に起点の環境変数が無ければ、起こしたのが誰かは分からないとする", () => {
    const listing = [...CODEX_BASELINE, ...codexCommand(110, ["sleep", "30"], SESSION).map((p) => ({ ...p, env: {} }))];

    expect(workProcesses("codex", listing)).toEqual([{ pid: 114, command: "sleep 30", startedByChild: undefined }]);
  });

  it("CLI root の直接の子の hook の process(bwrap の外)は作業の process に数えない", () => {
    const listing = [...CODEX_BASELINE, row(130, 100, ["/bin/sh", "-c", "node /board/codex/main-thread-mcp.mjs"]), row(131, 130, ["node", "/board/codex/main-thread-mcp.mjs"])];

    expect(workProcesses("codex", listing)).toEqual([]);
  });

  it("コマンドが子を持てば、いま走っている末端の process を名指す", () => {
    const listing = [...CODEX_BASELINE, ...codexCommand(110, ["npm", "test"], SESSION), row(115, 114, ["node", "vitest", "run"], { CODEX_SESSION_ID: SESSION, CODEX_THREAD_ID: SESSION })];

    expect(workProcesses("codex", listing)).toEqual([{ pid: 115, command: "node vitest run", startedByChild: false }]);
  });

  it("名前を bwrap に偽ったコマンド(exec -a bwrap)も名指す —— 名前で末端を外さない(ADR 0452 決定5)", () => {
    const listing = [...CODEX_BASELINE, ...codexCommand(110, ["bwrap", "600"], SESSION)];

    expect(workProcesses("codex", listing)).toEqual([{ pid: 114, command: "bwrap 600", startedByChild: false }]);
  });

  it("子の無いいちばん外の bwrap(コマンドの始まりと終わりの一瞬)は、それ自身を名指す", () => {
    const listing = [...CODEX_BASELINE, ...codexCommand(110, ["sleep", "1"], SESSION).slice(0, 3)];

    expect(workProcesses("codex", listing)).toEqual([{ pid: 112, command: "bwrap --as-pid-1 --new-session --die-with-parent --tmpfs /", startedByChild: false }]);
  });
});

describe("Claude の作業の process(ADR 0452 決定2)", () => {
  it("verb の時点の基線(claude と socat)には作業の process が無い", () => {
    expect(workProcesses("claude-code", CLAUDE_BASELINE)).toEqual([]);
  });

  it("sandbox の下のコマンドを名指し、srt の配管の socat は名指さない。起点は盤面から分からない", () => {
    expect(workProcesses("claude-code", claudeCommand(["sleep", "20"]))).toEqual([{ pid: 214, command: "sleep 20", startedByChild: undefined }]);
  });

  it("claude の子の hook の process(bwrap の外)は作業の process に数えない", () => {
    const listing = [...CLAUDE_BASELINE, row(220, 200, ["/bin/sh", "-c", "node /board/hooks/deny-subagent.mjs"]), row(221, 220, ["node", "/board/hooks/deny-subagent.mjs"])];

    expect(workProcesses("claude-code", listing)).toEqual([]);
  });
});
