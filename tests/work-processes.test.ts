import { describe, expect, it } from "vitest";
import type { ContainerProcess } from "../src/process-container.js";
import { workProcesses } from "../src/work-processes.js";

/** 容器の一覧の1行。fixture は #4119 の実測(VM `tidepool`、2026-12-03)を最小の行に縮めたもの —— pid・親 pid・短い argv・
 *  environ の2つの鍵だけを残し、path は匿名にした。 */
const row = (pid: number, ppid: number, argv: string[], env: ContainerProcess["env"] = {}): ContainerProcess => ({ pid, ppid, argv, env });

const SESSION = "01a23968-a4aa-78f2-8f17-677b242fc840";
const CHILD_THREAD = "01a23968-ea05-76c2-90dc-be0b152e9f59";

/** Codex 0.173.0 の verb の時点の基線(snap4119-C): CLI 本体と内部の process だけ。 */
const CODEX_BASELINE = [
  row(100, 1, ["/opt/codex/bin/codex", "--ask-for-approval", "never", "exec", "--json"]),
  row(101, 100, ["/opt/codex/bin/codex-code-mode-host", "--listen", "grpc+stdio://"]),
];

/** Codex の yield したコマンドの連なり(snap4119-B / B2 / G): codex root → codex-linux-sandbox ×2 → bwrap →
 *  codex-linux-sandbox(comm は `codex`)→ コマンド。環境変数は bwrap から下にだけ載る。 */
const codexCommand = (base: number, command: string[], thread: string, commandEnv?: ContainerProcess["env"]) => {
  const env = { CODEX_SESSION_ID: SESSION, CODEX_THREAD_ID: thread };
  return [
    row(base, 100, ["/board/codex/tmp/arg0-linux/codex-arg0X/codex-linux-sandbox", "--sandbox-policy-cwd", "/work/31"]),
    row(base + 1, base, ["/board/codex/tmp/arg0-linux/codex-arg0X/codex-linux-sandbox", "--sandbox-policy-cwd", "/work/31"]),
    row(base + 2, base + 1, ["bwrap", "--as-pid-1", "--new-session", "--die-with-parent", "--tmpfs", "/"], env),
    row(base + 3, base + 2, ["codex-linux-sandbox", "--sandbox-policy-cwd", "/work/31"], env),
    row(base + 4, base + 3, command, commandEnv ?? env),
  ];
};

/** Claude 2.1.335 の verb の時点の基線(snap4119-EF): `claude` と、その子の proxy の橋 `socat`。 */
const CLAUDE_BASELINE = [
  row(200, 1, ["claude", "-p", "--output-format", "stream-json"]),
  row(201, 200, ["socat", "UNIX-LISTEN:/tmp/task/claude-http.sock,fork,reuseaddr", "TCP:localhost:44957"]),
];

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

  it("コマンドが自分の環境変数を消しても、いちばん近い祖先の bwrap の環境変数で子が起こしたと分かる", () => {
    const listing = [...CODEX_BASELINE, ...codexCommand(110, ["env", "-i", "sleep", "90"], CHILD_THREAD, {})];

    expect(workProcesses("codex", listing)).toEqual([{ pid: 114, command: "env -i sleep 90", startedByChild: true }]);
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
});

describe("Claude の作業の process(ADR 0452 決定2)", () => {
  it("verb の時点の基線(claude と socat)には作業の process が無い", () => {
    expect(workProcesses("claude-code", CLAUDE_BASELINE)).toEqual([]);
  });

  /** コマンドが走っている最中の形は生ログに残っていない(task A の記録は上書きされた)。#4118 の実測コメントの木
   *  (`claude` → `sh`(wrapper)→ `bwrap` → `bwrap` → `bash`(srt)→ … → コマンド)から組み直したもの。木は comm の粒度で、
   *  argv は測っていない —— 判定は bwrap の子孫であることにだけ依り、srt の配管の名前は名指しの除外(`socat`)にだけ使う。 */
  it("sandbox の下のコマンドを名指し、srt の配管の socat は名指さない。起点は盤面から分からない", () => {
    const listing = [
      ...CLAUDE_BASELINE,
      row(202, 200, ["/bin/sh", "-c", "srt wrapper"]),
      row(203, 202, ["/bin/sh"]),
      row(204, 202, ["bwrap", "--new-session", "--die-with-parent"]),
      row(205, 204, ["bwrap", "--new-session", "--die-with-parent"]),
      row(206, 205, ["bash", "-c", "srt init"]),
      row(207, 206, ["bash"]),
      row(208, 207, ["socat", "TCP-LISTEN:3128,fork", "UNIX-CONNECT:/tmp/task/claude-http.sock"]),
      row(209, 206, ["bash"]),
      row(210, 209, ["socat", "TCP-LISTEN:1080,fork", "UNIX-CONNECT:/tmp/task/claude-socks.sock"]),
      row(211, 206, ["3"]),
      row(212, 211, ["3"]),
      row(213, 212, ["bash", "-c", "sleep 20"]),
      row(214, 213, ["sleep", "20"]),
    ];

    expect(workProcesses("claude-code", listing)).toEqual([{ pid: 214, command: "sleep 20", startedByChild: undefined }]);
  });

  it("claude の子の hook の process(bwrap の外)は作業の process に数えない", () => {
    const listing = [...CLAUDE_BASELINE, row(220, 200, ["/bin/sh", "-c", "node /board/hooks/deny-subagent.mjs"]), row(221, 220, ["node", "/board/hooks/deny-subagent.mjs"])];

    expect(workProcesses("claude-code", listing)).toEqual([]);
  });
});
