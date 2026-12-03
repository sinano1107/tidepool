import type { ContainerProcess } from "../src/process-container.js";

/** 容器の中の process の一覧の fixture(ADR 0452 決定2)。#4119 の実測(VM `tidepool`、2026-12-03、codex-cli 0.173.0 / Claude Code
 *  2.1.335)を最小の行に縮めたもの —— pid・親 pid・短い argv・environ の2つの鍵だけを残し、path と id は匿名にした。CLI の版上げで形が
 *  変わったら、ここを測り直した形に直す(docs/claude-cli-version-bump.md / docs/codex-cli-version-bump.md)。 */
export const row = (pid: number, ppid: number, argv: string[], env: ContainerProcess["env"] = {}): ContainerProcess => ({ pid, ppid, argv, env });

export const SESSION = "00000000-0000-7000-8000-000000000001";
export const CHILD_THREAD = "00000000-0000-7000-8000-000000000002";

/** Codex の verb の時点の基線(snap4119-C): CLI 本体と内部の process だけ。 */
export const CODEX_BASELINE = [
  row(100, 1, ["/opt/codex/bin/codex", "--ask-for-approval", "never", "exec", "--json"]),
  row(101, 100, ["/opt/codex/bin/codex-code-mode-host", "--listen", "grpc+stdio://"]),
];

/** Codex の yield したコマンドの連なり(snap4119-B / B2 / G): codex root → codex-linux-sandbox ×2 → bwrap → codex-linux-sandbox(comm は
 *  `codex`)→ コマンド。環境変数は bwrap から下にだけ載る。`commandEnv` はコマンド自身の環境変数を差し替える(worker は消せる)。 */
export const codexCommand = (base: number, command: string[], thread: string, commandEnv?: ContainerProcess["env"]): ContainerProcess[] => {
  const env = { CODEX_SESSION_ID: SESSION, CODEX_THREAD_ID: thread };
  return [
    row(base, 100, ["/board/codex/tmp/arg0-linux/codex-arg0X/codex-linux-sandbox", "--sandbox-policy-cwd", "/work/31"]),
    row(base + 1, base, ["/board/codex/tmp/arg0-linux/codex-arg0X/codex-linux-sandbox", "--sandbox-policy-cwd", "/work/31"]),
    row(base + 2, base + 1, ["bwrap", "--as-pid-1", "--new-session", "--die-with-parent", "--tmpfs", "/"], env),
    row(base + 3, base + 2, ["codex-linux-sandbox", "--sandbox-policy-cwd", "/work/31"], env),
    row(base + 4, base + 3, command, commandEnv ?? env),
  ];
};

/** Claude の verb の時点の基線(snap4119-EF): `claude` と、その子の proxy の橋 `socat`。 */
export const CLAUDE_BASELINE = [
  row(200, 1, ["claude", "-p", "--output-format", "stream-json"]),
  row(201, 200, ["socat", "UNIX-LISTEN:/tmp/task/claude-http.sock,fork,reuseaddr", "TCP:localhost:44957"]),
];

/** Claude のコマンドが走っている最中の形。生ログには残っていない(task A の記録は上書きされた)ので、#4118 の実測コメントの木
 *  (`claude` → `sh`(wrapper)→ `bwrap` → `bwrap` → `bash`(srt)→ … → コマンド)から組み直した。木は comm の粒度で argv は測っていない
 *  —— 判定は bwrap の子孫であることにだけ依り、srt の配管の名前は名指しの除外(`socat`)にだけ使う。 */
export const claudeCommand = (command: string[]): ContainerProcess[] => [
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
  row(213, 212, ["bash", "-c", command.join(" ")]),
  row(214, 213, command),
];
