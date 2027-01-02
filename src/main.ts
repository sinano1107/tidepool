import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openHumanCredential, resolvePublicOrigins } from "./auth.js";
import type { BoardCall } from "./board-call.js";
import { openBoardHome, resolveBoardPlaces, startBoardOnHome } from "./board-home.js";
import { boardNodeMismatch, declaredBoardNode } from "./board-node.js";
import { BOARD_RELAY_PORT, startBoardRelay } from "./board-relay.js";
import { captureBoardRevision } from "./board-revision.js";
import { boardStatePaths } from "./board-state.js";
import { ClaudeTranslationClient } from "./claude-translation-client.js";
import { execThrough, resolveMoonshotApiKeyFile } from "./claude-worker.js";
import { resolveCliAuthExpiry } from "./cli-auth.js";
import { SystemClock } from "./clock.js";
import { resolveCodexExecutable } from "./codex-worker.js";
import {
  DEFAULT_AGENT_NAME,
  DEFAULT_AUDITOR_NAME,
  DEFAULT_INTERVIEWER_NAME,
  DEFAULT_WORKSPACE_NAME,
} from "./defaults.js";
import { loadGitHubAuth } from "./github-auth.js";
import { parseGlossary } from "./glossary.js";
import { readProxiedEndpoints } from "./proxied-mcp.js";
import type { VapidConfig } from "./push.js";
import { startServer } from "./server.js";
import { buildServerOptions, declaredRegistryMode } from "./server-options.js";
import type { TranslationClient } from "./translate.js";
import { installUnhandledRejectionFloor } from "./unhandled-rejection-floor.js";

// ADR 0520 決定3: 宣言の外の node では何も書かずに起動を拒む(bootTidepool の外 —— テストの node は preflight が見る)
const nodeMismatch = boardNodeMismatch(
  process.versions.node,
  declaredBoardNode(),
  "Install the declared version on this host and start the board with it.",
);
if (nodeMismatch !== null) {
  console.error(`The board refuses to start: ${nodeMismatch}`);
  process.exit(1);
}

// ADR 0294 決定4 / ADR 0389 決定3: 起動の最初に未処理の reject を記録する床を置く(bootTidepool の外 —— テストは reject と throw を失敗として見る)
installUnhandledRejectionFloor();

const port = Number(process.env.PORT ?? 4589);
// /mcp's own 127.0.0.1-only port (issue #37) — kept off `port` so
// `tailscale serve <port>` never also publishes MCP tool calls
const mcpPort = Number(process.env.MCP_PORT ?? port + 1);
// ADR 0436 決定1: 盤面が書く置き場は盤面の家(TIDEPOOL_HOME)から導く。workspaces の基点(ADR 0018)と
// その出所(ADR 0082 決定2)だけは家の外に残る
const { home, workspacesDir, workspacesDirSource } = resolveBoardPlaces(process.env);
// ADR 0436 決定2: 家の lock を最初の書き込み(token file の初回作成、worker logs の dir、`openDb` の DDL と seed)より前に取る。
// 取れなければ BoardHomeLockedError で何も書かずに終わる
const opened = openBoardHome(home);
// 運用する盤面は常に家の中の registry clone を読む —— clone が無ければ registry が読めない盤面全体の停止に落ちる(ADR 0403)。
// registry の無い盤面(ADR 0140 決定2)はテストの足場だけに残る
const { logDir, codexHome, codexHomesDir, apiTokenFile, registryDir, revisionKeepRepo } = opened.places;
const workspaceName = process.env.TIDEPOOL_WORKSPACE ?? DEFAULT_WORKSPACE_NAME;
// ADR 0012 / issue #36: TIDEPOOL_AGENT is a pointer to the board's default
// agent, not "the one worker" — an unspecified assignee resolves here, but a
// pre-set delegation to a different registry name overrides it per task
const defaultAgentName = process.env.TIDEPOOL_AGENT ?? DEFAULT_AGENT_NAME;
// issue #15 layer 2 / GLOSSARY.md's Auditor: same shape as TIDEPOOL_AGENT
// above, a pointer to the board's independent-review agent.
const auditorName = process.env.TIDEPOOL_AUDITOR ?? DEFAULT_AUDITOR_NAME;
// ADR 0269 決定2: Interview の root の空の assignee が解決する先、同じ形のポインタ
const interviewerName = process.env.TIDEPOOL_INTERVIEWER ?? DEFAULT_INTERVIEWER_NAME;

// this board's own GLOSSARY.md (issue #47): resolved against the module's own
// file location, not process.cwd(), so it finds the checkout regardless of
// where the process was launched from — same posture as server.ts's static
// `root` (dirname(fileURLToPath(import.meta.url)) + "..").
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

// ADR 0097 決定4 / issue #445: Moonshot キーは盤面の env に置かず状態ファイルに
// 置く(human-surface credential と同じ doctrine)。アダプタが spawn 時に読む。
const moonshotApiKeyFile = resolveMoonshotApiKeyFile(process.env.TIDEPOOL_MOONSHOT_API_KEY_FILE);
const { executable: codexExecutable, onPath: codexOnPath } = resolveCodexExecutable();
// env 未設定 = 盤面に GitHub 識別情報が無い(ADR 0024)ので守る対象も無い。
// **githubAuth の有無ではなく env の有無で見る**: mode が 600 でなくて識別情報が
// 立たなかった場合でも、平文のファイルはそこに在る。
const githubTokenFile = process.env.TIDEPOOL_GITHUB_TOKEN_FILE;
const boardState = boardStatePaths({
  home,
  githubTokenFile,
  moonshotApiKeyFile,
  // 「盤面の実行 checkout」は2つの綴りを持つ(ADR 0040): cwd と、`public/` を実際に配信する
  // server.ts がモジュールの位置から導く checkout(= repoRoot)。リポジトリ外から起動すれば
  // 両者は一致しないので、cwd だけ守ると配信元が無防備になる。
  cwd: process.cwd(),
  servedRoot: repoRoot,
  registryDir,
});

// ADR 0043 / issue #33: worker options の口の一覧も server-options.ts が持つ。
// ここに残るのはホストの副作用だけ —— ディレクトリの作成そのもの。
mkdirSync(logDir, { recursive: true });

/** GLOSSARY.md's own English–Japanese heading pairs (issue #47), parsed once at boot
 *  for the translation client's prompt. Absent/unreadable GLOSSARY.md → no
 *  glossary guidance rather than a boot failure — the glossary sharpens
 *  translation quality, it isn't required for the feature to function. */
function boardGlossary(): ReturnType<typeof parseGlossary> {
  try {
    return parseGlossary(readFileSync(join(repoRoot, "GLOSSARY.md"), "utf8"));
  } catch {
    return [];
  }
}

/** TranslationClient (issue #47 / ADR 0015's display-time translation),
 *  wired to the real Claude CLI. Unlike the draft client, this needs no
 *  registry — only the `claude` CLI and the board's own GLOSSARY.md — so it's
 *  always configured, never gated. */
function translationClientFactory(call: BoardCall): TranslationClient {
  return new ClaudeTranslationClient({ glossary: boardGlossary(), exec: execThrough(call, "translation") });
}

/** Web Push (issue #14): all three VAPID env vars must be set together, or
 *  push stays off — a partial configuration would silently drop every send.
 *  The single value both the push client and the API's vapidPublicKey option
 *  are derived from, so the "all three or none" gate is never checked twice. */
function vapidConfig(): VapidConfig | undefined {
  const subject = process.env.TIDEPOOL_VAPID_SUBJECT;
  const publicKey = process.env.TIDEPOOL_VAPID_PUBLIC_KEY;
  const privateKey = process.env.TIDEPOOL_VAPID_PRIVATE_KEY;
  if (!subject || !publicKey || !privateKey) return undefined;
  return { subject, publicKey, privateKey };
}

// ADR 0036 / issue #153: 人間面の credential。盤面が持つのはハッシュだけで、
// 平文は生成した瞬間に一度表示されるだけ — process.env には**載せない**
// (worker の形の process が受け取るのは盤面が列挙したものだけ —— ADR 0358 決定1 —— で、
// 列挙の外の `/usage` scrape は process.env を継ぐ)。
// cookie はオリジン単位なので、盤面は自分が公開されている URL を知っている必要が
// ある(自力では導出できない)。Pi なら tailnet の公開 URL をここに設定する。
const { credential, messages } = openHumanCredential({
  tokenFile: apiTokenFile,
  origins: resolvePublicOrigins(process.env.TIDEPOOL_PUBLIC_ORIGINS, port),
});
for (const message of messages) {
  if (message.level === "error") console.error(message.text);
  else console.log(message.text);
}

// ADR 0041 / issue #172: ここは env とホストの副作用だけを引き受ける殻で、
// **ServerOptions の口の一覧は持たない** —— 一覧を持てば、任意フィールドを1つ
// 渡し忘れても型もテストも何も言わない(watchdog が本番で一度も走っていなかった
// のがその形)。口の一覧は server-options.ts が単独で持ち、テストがそれを観測する。
// 盤面の唯一の SQLite 接続は家を開く口が開く: server-options の resolver たちが合成の
// 時点で盤面の行(実行設定の表、ADR 0110)を読むため、`startServer` の中で開いて
// いては間に合わない。閉じるのは server の `stop()`。
const clock = new SystemClock();
const relayPort = Number(process.env.HOST_RELAY_PORT ?? BOARD_RELAY_PORT);
const server = await startBoardOnHome(opened, async () => startServer(
  await buildServerOptions({
    port,
    mcpPort,
    credential,
    clock,
    registryDir,
    registryMode: declaredRegistryMode(registryDir),
    logDir,
    workspaceName,
    workspacesDir,
    workspacesDirSource,
    defaultAgentName,
    auditorName,
    interviewerName,
    boardState,
    boardHomeId: opened.identifier,
    moonshotApiKeyFile,
    homeCredentials: opened.places,
    codexHome,
    codexHomesDir,
    codexExecutable,
    codexOnPath,
    // ADR 0093 / issue #50: the board's GitHub identity is the GitHub App, and
    // this mode-600 file holds the user token the board presents to the broker
    // — no file, no identity. Neither token ever enters process.env, which the
    // `/usage` scrape still inherits (outside ADR 0358 決定1). The broker URL is
    // a public default (ADR 0093 決定1), overridable for forks running their own App.
    githubAuth: loadGitHubAuth(githubTokenFile, process.env.TIDEPOOL_GITHUB_BROKER_URL),
    // the settings surface re-reads this path per request, so a login that
    // happens while the board runs shows up without a restart (ADR 0093 決定5)
    githubTokenFile,
    proxiedEndpoints: () => readProxiedEndpoints(opened.places, relayPort),
    vapid: vapidConfig(),
    translationClient: translationClientFactory,
    cliAuthExpiresAt: resolveCliAuthExpiry(process.env.TIDEPOOL_CLAUDE_TOKEN_EXPIRES_AT),
  }, opened.db),
// ADR 0476 決定1・4: 盤面の版は走っている code の checkout(配信元と同じ repoRoot)から読み、合成より前に書く。読めなければ起動を拒む
), { revision: () => captureBoardRevision(repoRoot, revisionKeepRepo), clock });
console.log(`tidepool listening on http://127.0.0.1:${server.port}`);
console.log(`  /mcp listening on http://127.0.0.1:${server.mcpPort}/mcp`);
startBoardRelay(opened.places, relayPort);
