/** ブラウザの verb(GLOSSARY.md「ブラウザの verb」、ADR 0556 決定5)。ブラウザは engine(agent-browser)が盤面の sandbox の中で操作し、ここは engine への
 *  引数を組み、答えを読み、盤面の言葉にする。engine に渡す引数は固定の語と、検査した URL と、盤面が付けた名前だけ —— ページの中で script を動かす操作、
 *  cookie と保存した状態の操作、engine のログインの仕組みには、verb のどの引数からも届かない。 */

import { randomBytes } from "node:crypto";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { matchesDomainPatternWithPort } from "@anthropic-ai/sandbox-runtime/dist/sandbox/domain-pattern.js";
import { canonicalizeHost } from "@anthropic-ai/sandbox-runtime/dist/sandbox/parent-proxy.js";
import { z } from "zod";
import { type BoardSandboxCommand, BoardSandboxError, type BoardSandboxes, type BoardSandboxSession, type Browser, type CommandResult } from "./board-sandbox.js";
import type { Clock } from "./clock.js";
import { DomainError } from "./domain-error.js";
import { nextInText, packText, RESPONSE_BUDGET_BYTES, readPosition } from "./response-budget.js";
import { parseStreamLine } from "./stream-json.js";

/** scripts/install-board-sandbox-tools.sh がブラウザと engine を置く dir。 */
const BROWSER_DIR = "/usr/local/lib/tidepool/board-sandbox-browser";
const ENGINE_ENV = {
  AGENT_BROWSER_EXECUTABLE_PATH: join(BROWSER_DIR, "chromium"),
  // Chrome 自身の sandbox は盤面の sandbox の中では起きない。起こすために床を弱めない理由は docs/board-sandbox-version-bump.md
  AGENT_BROWSER_ARGS: "--no-sandbox",
  // 名指さなければ engine は cwd と HOME の設定を読む —— worker のプログラムが書ける
  AGENT_BROWSER_CONFIG: join(BROWSER_DIR, "agent-browser.json"),
  // 消すのは盤面の sandbox。engine の既定は、1時間使わないブラウザを閉じる
  AGENT_BROWSER_IDLE_TIMEOUT_MS: "0",
  AGENT_BROWSER_NO_VERSION_CHECK: "1",
  AGENT_BROWSER_NO_WEBMCP: "1",
};
/** 1つの呼び出しの上限。盤面の sandbox を作る分も、engine を何度か撃つ分も入る。worker が理由を受け取れるよう、CLI が呼び出しを捨てる前に
 *  答える —— Codex 0.174.0 は既定の300秒で捨て、Claude 2.1.355 は330秒では捨てない(#5846 の実測)。engine は、応答しないページに長くて40秒で見切りを付けて
 *  理由を言う。 */
const CALL_LIMIT_MS = 120_000;
/** 1回の読みで engine から受け取る文字数の上限。 */
const ENGINE_MAX_OUTPUT = 4_000_000;
/** screenshot の base64 の上限。Claude Code は 16 MB を超える応答を受け取らない(#5842 の実測2)。 */
const IMAGE_MAX_CHARS = 15_000_000;
const PNG_IN_BASE64 = "iVBORw0KGgo";
const DEFAULT_BROWSER = "default";

/** `browser_read` が読めるもの。既定は先頭。 */
export const READABLE = ["elements", "text", "console"] as const;
export type BrowserVerbInput =
  | { verb: "browser_open"; args: { url: string; browser?: string } }
  | { verb: "browser_read"; args: { browser?: string; what?: (typeof READABLE)[number]; next?: string } }
  | { verb: "browser_screenshot"; args: { browser?: string } };

/** `png` は base64。 */
export interface BrowserAnswer {
  body: object;
  png?: string;
  pageUrl?: string;
}

/** ページから来た文を、盤面の文と区別できる印で囲む(ADR 0556 決定5)。印の id は文を受け取った後に作るので、ページは書けない。 */
function fromPage(text: string): string {
  const id = randomBytes(8).toString("hex");
  return `[what the web page says, ${id}]\n${text}\n[end of what the web page says, ${id}]`;
}
/** URL や失敗の文のうち、応答と記録に載せる長さ。 */
const QUOTED_MAX_CHARS = 2_000;
const TITLE_MAX_CHARS = 300;
/** DNS の名前の上限。 */
const HOST_MAX_CHARS = 253;
/** ページが長さを決める短い欄を切る。 */
const short = (text: string, length = QUOTED_MAX_CHARS) => (text.length > length ? `${text.slice(0, length)}…` : text);

/** 1つの呼び出しの間のブラウザ。コマンドの上限は、呼び出しの残りの時間が決める。 */
type CallBrowser = Omit<Browser, "run" | "reading"> & { run(command: Omit<BoardSandboxCommand, "limitMs">): Promise<CommandResult> };
type Engine = Pick<CallBrowser, "engineName" | "run">;

/** engine が断ったか、できなかったこと。文はページの文を引くことがある。 */
class EngineFailure extends Error {}

const replySchema = z.object({ success: z.boolean(), data: z.unknown(), error: z.string().nullish() });
const batchSchema = z.array(z.object({ success: z.boolean(), result: z.unknown(), error: z.string().nullish() }));
const nothing = z.unknown();

async function askEngine<T>(browser: Engine, reply: z.ZodType<T>, args: readonly string[]): Promise<T> {
  const argv = [join(BROWSER_DIR, "agent-browser"), "--session", browser.engineName, "--json", ...args];
  const { stdout, stderr, cut } = await browser.run({ argv, env: ENGINE_ENV, maxOutput: ENGINE_MAX_OUTPUT });
  if (cut === "time") throw new BoardSandboxError(`the browser did not finish this call within ${CALL_LIMIT_MS / 1000} seconds`);
  if (cut === "output") throw new DomainError(`this page is too long to read this way: it comes to more than ${ENGINE_MAX_OUTPUT} characters`);
  return readAs(reply, parseStreamLine(stdout), stderr);
}
function readAs<T>(schema: z.ZodType<T>, value: unknown, stderr = ""): T {
  const read = schema.safeParse(value);
  if (!read.success) throw new BoardSandboxError(["the browser gave an answer the board cannot read", stderr.trim()].filter(Boolean).join(": "));
  return read.data;
}

/** engine のコマンド1つ。 */
async function command<T>(browser: Engine, data: z.ZodType<T>, ...args: string[]): Promise<T> {
  const reply = await askEngine(browser, replySchema, args);
  if (!reply.success) throw new EngineFailure(reply.error ?? "no reason was given");
  return readAs(data, reply.data);
}
/** engine のコマンドを並びの順に。1つ失敗すれば、後のものは走らない。語は空白で切れるので、固定のコマンドだけを渡す。 */
async function commands<T>(browser: CallBrowser, results: z.ZodType<T>, ...lines: string[]): Promise<T> {
  const replies = await askEngine(browser, batchSchema, ["batch", "--bail", ...lines]);
  const failed = replies.find(({ success }) => !success);
  if (failed) throw new EngineFailure(failed.error ?? "no reason was given");
  return readAs(results, replies.map(({ result }) => result));
}

/** ブラウザが起きるか(ADR 0556 決定3 の検査)。起きなければ、理由を持つ失敗を投げる。 */
export const startBrowser = (run: Browser["run"]): Promise<unknown> =>
  command({ engineName: "check", run: (given) => run({ ...given, limitMs: CALL_LIMIT_MS }) }, nothing, "open");

/** `url` が盤面の sandbox の中から届く先か: 中の loopback か、許可リストに在る。綴りの照らし方は、通信を実際に止める sandbox-runtime と同じもの
 *  (ADR 0556 決定2)—— これは拒まれた後に理由を言うためで、止めるのはここではない。 */
function reachable(url: URL, allowedDomains: readonly string[]): boolean {
  const host = canonicalizeHost(url.hostname) ?? url.hostname;
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  return host === "localhost" || host.endsWith(".localhost") || (isIPv4(host) && host.startsWith("127.")) || host === "::1" || allowedDomains.some((pattern) => matchesDomainPatternWithPort(host, port, pattern));
}
const webUrl = (text: string): URL | undefined => {
  const url = URL.canParse(text) ? new URL(text) : undefined;
  return url && /^https?:$/.test(url.protocol) ? url : undefined;
};
const notAllowed = ({ host }: URL) =>
  new DomainError(`${short(host, HOST_MAX_CHARS)} is not in the workspace's Domain allowlist, so the board sandbox did not let the browser reach it`);

const failureSchema = z.tuple([
  z.object({ tabs: z.array(z.object({ active: z.boolean(), url: z.string() })) }),
  z.object({ requests: z.array(z.object({ requestId: z.string(), url: z.string(), error: z.string().optional() })) }),
]);
const withoutFragment = (url: string) => url.split("#")[0];

/** ページそのものの移動が失敗していれば、その行き先(転送されたなら転送先)に応じた失敗。文書の要求の一覧には iframe のものも並ぶので、`requested` から
 *  始まったものだけを見る —— 転送の前後は同じ id を持つ。`requested` の無い呼び手には、自分で移ったページの行き先をタブが名乗る(engine が開けなかった直後の
 *  タブは、まだ前の行き先を名乗る)。 */
async function failedNavigation(browser: CallBrowser, requested?: string): Promise<Error | undefined> {
  const [{ tabs }, { requests }] = await commands(browser, failureSchema, "tab list", "network requests --type document");
  const start = withoutFragment(requested ?? tabs.find(({ active }) => active)?.url ?? "");
  const id = requests.filter(({ url }) => withoutFragment(url) === start).at(-1)?.requestId;
  const last = requests.filter(({ requestId }) => requestId === id).at(-1);
  if (last?.error === undefined) return undefined;
  const url = webUrl(last.url);
  // 断り方は行き先で違う: proxy を通るものは proxy が断り、通らない私設の番地は sandbox の中に行き先が無い
  return url && !reachable(url, browser.allowedDomains) ? notAllowed(url) : new BoardSandboxError(`the browser could not open the page. ${fromPage(short(last.error))}`);
}

interface Page {
  url: string;
  title: string;
}
const pageText = ({ url, title }: Page) => `URL: ${short(url)}\nTitle: ${short(title, TITLE_MAX_CHARS)}`;
const pageSchema = z.object({ url: z.string(), title: z.string() });

/** `page` が、行き先のページそのものであること。https の拒否は Chrome の error のページになり、http の拒否は proxy の断りの文がページとして見える。 */
async function shown(browser: CallBrowser, page: Page): Promise<Page> {
  if (page.url.startsWith("chrome-error:")) throw (await failedNavigation(browser)) ?? new BoardSandboxError("the browser shows an error page in place of the page. browser_open opens one again");
  const url = webUrl(page.url);
  if (url && !reachable(url, browser.allowedDomains)) throw notAllowed(url);
  return page;
}

const dialogSchema = z.object({ hasDialog: z.boolean(), type: z.string().optional(), message: z.string().optional() });
const openDialog = (browser: CallBrowser) => command(browser, dialogSchema, "dialog", "status");

async function open(browser: CallBrowser, url: string): Promise<Page> {
  // ダイアログが開いたままのページは、次のページへも動けない
  if ((await openDialog(browser)).hasDialog) await command(browser, nothing, "dialog", "dismiss");
  await commands(browser, nothing, "console --clear", "errors --clear", "network requests --clear");
  let page: Page;
  try {
    page = await command(browser, pageSchema, "open", url);
  } catch (err) {
    if (!(err instanceof EngineFailure)) throw err;
    throw (await failedNavigation(browser, url)) ?? new BoardSandboxError(`the page did not open, or not to the end; browser_read and browser_screenshot show what the browser has now. ${fromPage(short(err.message))}`);
  }
  return shown(browser, page);
}

/** 今見せているページと、`lines` の答え。 */
async function look<T>(browser: CallBrowser, results: z.ZodType<T>, ...lines: string[]): Promise<{ page: Page; results: T }> {
  const dialog = await openDialog(browser);
  if (dialog.hasDialog) {
    throw new DomainError(`the page has opened a ${dialog.type} dialog and answers nothing while it is open. browser_open closes it and opens a page. ${fromPage(short(dialog.message ?? ""))}`);
  }
  const [{ url }, { title }, ...rest] = await commands(
    browser,
    z.tuple([z.object({ url: z.string() }), z.object({ title: z.string() })]).rest(z.unknown()),
    "get url", "get title", ...lines,
  );
  // 開けるのは http と https だけなので、これは engine が起こし直したブラウザ
  if (url === "about:blank") throw new BoardSandboxError("the browser shows no page: it ended, or its page stopped answering and was closed, after browser_open. browser_open opens one again");
  return { page: await shown(browser, { url, title }), results: readAs(results, rest) };
}

const entries = <T extends z.ZodRawShape>(shape: T) => z.array(z.object(shape));
const READS = {
  elements: async (browser: CallBrowser) => {
    const { page, results: [{ snapshot }] } = await look(browser, z.tuple([z.object({ snapshot: z.string() })]), "snapshot -i");
    return { page, text: snapshot };
  },
  text: async (browser: CallBrowser) => {
    const { page, results: [{ text }] } = await look(browser, z.tuple([z.object({ text: z.string() })]), "get text :root");
    return { page, text };
  },
  console: async (browser: CallBrowser) => {
    const written = z.tuple([z.object({ messages: entries({ type: z.string(), text: z.string() }) }), z.object({ errors: entries({ text: z.string() }) })]);
    const { page, results: [{ messages }, { errors }] } = await look(browser, written, "console", "errors");
    return { page, text: [...messages.map(({ type, text }) => `[${type}] ${text}`), ...errors.map(({ text }) => `[uncaught] ${text}`)].join("\n") };
  },
} satisfies Record<(typeof READABLE)[number], (browser: CallBrowser) => Promise<{ page: Page; text: string }>>;

let readings = 0;

/** ページを読む。長い読みは最初の1切れで全部を読み終えて持っておき、続きはそこから返す —— ページは切れの間に変わる。 */
async function readPage(sandboxes: BoardSandboxes, sessionId: number, inTime: (browser: Browser) => CallBrowser, input: Extract<BrowserVerbInput, { verb: "browser_read" }>["args"]): Promise<BrowserAnswer> {
  const read = readPosition<{ browser?: string; what?: (typeof READABLE)[number]; reading?: number }>("browser_read", input);
  const name = read.args.browser ?? DEFAULT_BROWSER;
  const browser = sandboxes.browser(sessionId, name);
  let pageUrl: string | undefined;
  if (read.at === undefined) {
    const { page, text } = await READS[read.args.what ?? "elements"](inTime(browser));
    pageUrl = short(page.url);
    browser.reading = { id: ++readings, text: `${pageText(page)}\n\n${text}` };
  } else if (browser.reading?.id !== read.args.reading) {
    throw new DomainError("the board no longer has that reading: this browser has been read again since. browser_read without next reads the page as it is now");
  }
  const { id, text } = browser.reading!;
  const from = typeof read.at === "number" ? read.at : 0;
  // 予算より長い切れは載らない
  const body = packText(text.slice(from, from + RESPONSE_BUDGET_BYTES), (piece) => {
    const end = from + piece.length;
    const remaining = text.length - end;
    return { browser: name, page: fromPage(piece), ...(remaining > 0 && { next: nextInText("browser_read", { browser: name, reading: id }, end), remaining }) };
  });
  return { body, ...(pageUrl !== undefined && { pageUrl }) };
}

async function screenshot(browser: CallBrowser): Promise<{ page: Page; png: string }> {
  const { page } = await look(browser, nothing);
  const path = join(browser.temp, `screenshot-${randomBytes(4).toString("hex")}.png`);
  await command(browser, nothing, "screenshot", path);
  // file は中のプログラムが置き換えられるので、盤面は読まず、中で読ませて受け取る
  const argv = ["/bin/sh", "-c", 'base64 -w0 -- "$1"; rm -f -- "$1"', "sh", path];
  const { stdout: png, cut } = await browser.run({ argv, env: {}, maxOutput: IMAGE_MAX_CHARS });
  if (cut === "output") throw new DomainError(`the screenshot is larger than a response can carry (${IMAGE_MAX_CHARS} characters in base64)`);
  // 読めない画像は、それを受け取った会話ごと壊しうる
  if (cut || !png.startsWith(PNG_IN_BASE64) || !/^[A-Za-z0-9+/]+=*$/.test(png)) throw new BoardSandboxError("the browser made no image the board can read");
  return { page, png };
}

export async function answerBrowserVerb(sandboxes: BoardSandboxes, clock: Clock, caller: BoardSandboxSession, { verb, args }: BrowserVerbInput): Promise<BrowserAnswer> {
  const name = args.browser ?? DEFAULT_BROWSER;
  const until = clock.now().getTime() + CALL_LIMIT_MS;
  const inTime = (browser: Browser): CallBrowser => ({ ...browser, run: (command) => browser.run({ ...command, limitMs: until - clock.now().getTime() }) });
  const showing = (page: Page) => ({ body: { browser: name, page: fromPage(pageText(page)) }, pageUrl: short(page.url) });
  try {
    if (verb === "browser_read") return await readPage(sandboxes, caller.id, inTime, args);
    if (verb === "browser_open") {
      const url = webUrl(args.url);
      if (!url) throw new DomainError("url is not a web address: it starts with http:// or https://");
      return showing(await open(inTime(await sandboxes.openBrowser(caller, name)), url.href));
    }
    const { page, png } = await screenshot(inTime(sandboxes.browser(caller.id, name)));
    return { ...showing(page), png };
  } catch (err) {
    if (err instanceof EngineFailure) throw new BoardSandboxError(`the browser could not do it. ${fromPage(short(err.message))}`);
    throw err;
  }
}
