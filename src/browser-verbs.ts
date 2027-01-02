/** ブラウザの verb(GLOSSARY.md「ブラウザの verb」、ADR 0556 決定5)。ブラウザは engine(agent-browser)が盤面の sandbox の中で操作し、ここは engine への
 *  引数を組み、答えを読み、盤面の言葉にする。engine に渡す引数は、固定の語、検査した URL・要素の参照・キー・タブの名前、盤面が付けた名前、`/` か `.` で始まる
 *  path、そして engine が flag と読まない `--` の後ろの文だけ —— ページの中で script を動かす操作、cookie と保存した状態を読み書きする engine の操作、engine の
 *  ログインの仕組みには、verb のどの引数からも届かない。`give_file` の path は、ブラウザの profile の file も名指せる —— 盤面の sandbox の中のプログラムが読めるのと同じ
 *  範囲で、ここで塞いでも、写しを渡せば届く。 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { matchesDomainPatternWithPort } from "@anthropic-ai/sandbox-runtime/dist/sandbox/domain-pattern.js";
import { canonicalizeHost } from "@anthropic-ai/sandbox-runtime/dist/sandbox/parent-proxy.js";
import { z } from "zod";
import { TOOLCHAIN_NODE } from "./board-node.js";
import { type BoardSandboxCommand, BoardSandboxError, type BoardSandboxes, type BoardSandboxSession, type Browser, type CommandResult, within } from "./board-sandbox.js";
import type { Clock } from "./clock.js";
import { DomainError } from "./domain-error.js";
import { nextInText, packText, RESPONSE_BUDGET_BYTES, type ReadPosition, readPosition } from "./response-budget.js";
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
  // 既定の engine は alert と beforeunload を自分で受け、その文を誰にも見せない
  AGENT_BROWSER_NO_AUTO_DIALOG: "1",
};
const DIRECT = readFileSync(new URL("./browser-direct.cjs", import.meta.url), "utf8");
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

/** 待つ操作の上限。残りは、最後の読みが応答しないページに当たった時の分。 */
export const WAIT_MAX_S = 60;
export const WAIT_DEFAULT_S = 30;
/** 待ち終えてから答えるまでに残す時間。 */
const WAIT_LEAVES_MS = 5_000;
export const SCROLL_DEFAULT_PX = 300;
/** engine は、知らない名前のキーも「押した」と答える。 */
const KEY = /^((Control|Alt|Shift|Meta)\+)*([!-~]|Enter|Tab|Escape|Backspace|Delete|Space|Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown|F([1-9]|1[0-2]))$/;
/** `browser_act` の操作が取る欄。要素は snapshot の出す参照の綴りだけで受ける —— CSS の選択子も engine の flag も、その綴りにならない。 */
const ref = z.string().regex(/^@?e\d+$/, 'an element is named as browser_read prints it, such as "e12"');
const FIELDS = {
  ref,
  to_ref: ref,
  /** 1つの引数に載る長さ。Linux の上限は 128 KiB。 */
  text: z.string().max(30_000),
  option: z.string().max(1_000),
  key: z.string().regex(KEY, "a key is one ASCII character, or a name such as Enter, Tab, Escape, Backspace, Delete, Space, ArrowDown, Home, End, PageDown or F1, with Control+, Alt+, Shift+ or Meta+ before it"),
  direction: z.enum(["up", "down", "left", "right"]),
  pixels: z.number().int().min(1).max(10_000),
  tab: z.string().regex(/^t\d+$/, 'a tab is named as list_tabs prints it, such as "t2"'),
  path: z.string().min(1).max(4_000),
  text_gone: z.string().min(1).max(30_000),
  seconds: z.number().int().min(1).max(WAIT_MAX_S),
};
const act = <A extends string, S extends z.ZodRawShape>(action: A, fields: S) => z.strictObject({ action: z.literal(action), browser: z.string().optional(), ...fields });
const { text, text_gone, seconds, option, key, direction, pixels, tab, path } = FIELDS;
/** `browser_act` の操作と、それぞれが取る欄。 */
const ACTIONS = z.discriminatedUnion("action", [
  act("press", { ref }),
  act("type", { ref, text }),
  act("select", { ref, option }),
  act("key", { key }),
  act("scroll", { direction, pixels: pixels.default(SCROLL_DEFAULT_PX), ref: ref.optional() }),
  act("drag", { ref, to_ref: ref }),
  act("wait", { text: text.min(1).optional(), text_gone: text_gone.optional(), seconds: seconds.optional() }),
  act("back", {}),
  act("list_tabs", {}),
  act("show_tab", { tab }),
  act("close_tab", { tab }),
  act("accept_dialog", { text: text.optional() }),
  act("dismiss_dialog", {}),
  act("give_file", { ref, path }),
]);
type Action = z.output<typeof ACTIONS>;
/** tool の口の形。口の型は object でなければならないので、操作の欄を1段に並べる。どの操作がどの欄を取るかは `actionOf` が見る。 */
export const ACT_INPUT = { action: z.enum(ACTIONS.options.map(({ shape }) => shape.action.value)), ...z.object(FIELDS).partial().shape };
export type ActArgs = z.output<z.ZodObject<typeof ACT_INPUT>> & { browser?: string };

function actionOf(args: ActArgs): Action {
  const read = ACTIONS.safeParse(args);
  if (read.success) {
    const { data } = read;
    if (data.action === "wait" && data.text === undefined && data.text_gone === undefined && data.seconds === undefined) throw new DomainError("wait needs text, text_gone or seconds");
    return data;
  }
  const [issue] = read.error.issues;
  if (issue!.code === "unrecognized_keys") throw new DomainError(`${args.action} does not take ${issue!.keys.join(", ")}`);
  const field = String(issue!.path[0]);
  throw new DomainError(field in args ? `${field}: ${issue!.message}` : `${args.action} needs ${field}`);
}

/** `browser_open` が取る見せ方。 */
export interface ViewArgs {
  width?: number;
  height?: number;
  phone?: boolean;
}
export type BrowserVerbInput =
  | { verb: "browser_open"; args: { url: string; browser?: string } & ViewArgs }
  | { verb: "browser_act"; args: ActArgs }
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

/** 1つの呼び出しの間のブラウザ。`until` は呼び出しの終わりの時刻で、コマンドの上限はその残りが決める。`kept` は呼び出しを越えて残るもの、`warnings` は engine が
 *  できたと答えながら添えた注意。 */
interface CallBrowser extends Pick<Browser, "engineName" | "temp" | "allowedDomains"> {
  kept: Browser;
  until: number;
  warnings: string[];
  run(command: Omit<BoardSandboxCommand, "limitMs">): Promise<CommandResult>;
}
type Engine = Pick<CallBrowser, "engineName" | "run"> & { warnings?: string[] };

/** engine が断ったか、できなかったこと。文はページの文を引くことがある。 */
class EngineFailure extends Error {}
/** 呼び出しの時間が尽きた。 */
class OutOfTime extends BoardSandboxError {
  constructor() {
    super(`the browser did not finish this call within ${CALL_LIMIT_MS / 1000} seconds`);
  }
}

/** ダイアログとタブのことは、応答が自分で言う。 */
const SAID_ANYWAY = /^(A JavaScript |Active tab is now |New tab )/;
const replySchema = z.object({ success: z.boolean(), data: z.unknown(), error: z.string().nullish(), warning: z.string().nullish() });
const batchSchema = z.array(z.object({ success: z.boolean(), result: z.unknown(), error: z.string().nullish() }));
const nothing = z.unknown();

const engineCommand = ({ engineName }: Engine) => [join(BROWSER_DIR, "agent-browser"), "--session", engineName, "--json"];

async function ask<T>(browser: Engine, reply: z.ZodType<T>, argv: readonly string[]): Promise<T> {
  const { stdout, stderr, cut } = await browser.run({ argv, env: ENGINE_ENV, maxOutput: ENGINE_MAX_OUTPUT });
  if (cut === "time") throw new OutOfTime();
  if (cut === "output") throw new DomainError(`this page is too long to read this way: it comes to more than ${ENGINE_MAX_OUTPUT} characters`);
  return readAs(reply, parseStreamLine(stdout), stderr);
}
function readAs<T>(schema: z.ZodType<T>, value: unknown, stderr = ""): T {
  const read = schema.safeParse(value);
  if (!read.success) throw new BoardSandboxError(["the browser gave an answer the board cannot read", stderr.trim()].filter(Boolean).join(": "));
  return read.data;
}

async function answered<T>(browser: Engine, data: z.ZodType<T>, argv: readonly string[]): Promise<T> {
  const reply = await ask(browser, replySchema, argv);
  if (!reply.success) throw new EngineFailure(reply.error ?? "no reason was given");
  if (reply.warning && !SAID_ANYWAY.test(reply.warning)) browser.warnings?.push(short(reply.warning));
  return readAs(data, reply.data);
}
/** engine のコマンド1つ。 */
const command = <T>(browser: Engine, data: z.ZodType<T>, ...args: string[]): Promise<T> => answered(browser, data, [...engineCommand(browser), ...args]);
/** engine のコマンドを並びの順に。1つ失敗すれば、後のものは走らない。語は空白で切れるので、固定のコマンドだけを渡す。 */
async function commands<T>(browser: CallBrowser, results: z.ZodType<T>, ...lines: string[]): Promise<T> {
  const replies = await ask(browser, batchSchema, [...engineCommand(browser), "batch", "--bail", ...lines]);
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

const tabsSchema = z.object({ tabs: z.array(z.object({ tabId: z.string(), targetId: z.string(), active: z.boolean(), title: z.string(), url: z.string() })) });
const failureSchema = z.tuple([
  tabsSchema,
  z.object({ requests: z.array(z.object({ requestId: z.string(), url: z.string(), error: z.string().optional() })) }),
]);
type Tabs = z.output<typeof tabsSchema>["tabs"];
const activeTab = (tabs: Tabs) => tabs.find(({ active }) => active);
const withoutFragment = (url: string) => url.split("#")[0];

/** ページそのものの移動が失敗していれば、その行き先(転送されたなら転送先)に応じた失敗。文書の要求の一覧には iframe のものも並ぶので、`requested` から
 *  始まったものだけを見る —— 転送の前後は同じ id を持つ。`requested` の無い呼び手には、自分で移ったページの行き先をタブが名乗る(engine が開けなかった直後の
 *  タブは、まだ前の行き先を名乗る)。 */
async function failedNavigation(browser: CallBrowser, requested?: string): Promise<Error | undefined> {
  const [{ tabs }, { requests }] = await commands(browser, failureSchema, "tab list", "network requests --type document");
  const start = withoutFragment(requested ?? activeTab(tabs)?.url ?? "");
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

/** `page` が、行き先のページそのものであること。https の拒否は Chrome の error のページになり、http の拒否は proxy の断りの文がページとして見える。 */
async function shown(browser: CallBrowser, page: Page): Promise<Page> {
  if (page.url.startsWith("chrome-error:")) {
    const why = await failedNavigation(browser);
    if (why) throw why;
    // 新しいタブの最初の要求は、engine が見始める前に終わっている。読み直せば、失敗も行き先も見える
    await command(browser, nothing, "reload").catch((err: unknown) => {
      if (!(err instanceof EngineFailure)) throw err;
    });
    throw (await failedNavigation(browser)) ?? new BoardSandboxError("the browser shows an error page in place of the page. browser_open opens one again");
  }
  const url = webUrl(page.url);
  if (url && !reachable(url, browser.allowedDomains)) throw notAllowed(url);
  return page;
}

const DIALOGS = ["alert", "confirm", "prompt", "beforeunload"] as const;
const dialogSchema = z.object({ hasDialog: z.boolean(), type: z.enum(DIALOGS).optional(), message: z.string().optional(), defaultPrompt: z.string().optional() });
/** 開いているダイアログ。開いている間、ページに触る engine のコマンドは答えないか、断る。 */
async function openDialog(browser: CallBrowser): Promise<{ type: (typeof DIALOGS)[number]; says: string } | undefined> {
  const { hasDialog, type = "alert", message = "", defaultPrompt } = await command(browser, dialogSchema, "dialog", "status");
  return hasDialog ? { type, says: `${short(message)}${defaultPrompt ? `\nIts field holds: ${short(defaultPrompt)}` : ""}` } : undefined;
}
async function refuseDialog(browser: CallBrowser): Promise<void> {
  const dialog = await openDialog(browser);
  if (!dialog) return;
  throw new DomainError(
    `the page has opened ${dialog.type === "alert" ? "an" : "a"} ${dialog.type} dialog and answers nothing while it is open. accept_dialog or dismiss_dialog of browser_act answers it, and browser_open closes it and opens a page. ${fromPage(dialog.says)}`,
  );
}

const tabsOf = async (browser: CallBrowser) => (await command(browser, tabsSchema, "tab", "list")).tabs;
const TABS_LISTED = 20;
const tabLines = (tabs: Tabs) =>
  [...tabs.slice(0, TABS_LISTED).map(({ tabId, active, title, url }) => `${tabId}${active ? " (shown)" : ""}: ${short(title, TITLE_MAX_CHARS)} ${short(url, TITLE_MAX_CHARS)}`), ...(tabs.length > TABS_LISTED ? [`and ${tabs.length - TABS_LISTED} more`] : [])].join("\n");

export const ORDINARY = { width: 1280, height: 720 };
/** スマホとしての表示に使う、engine の持つ機種。名乗り(user agent)が Chromium のものなので、ページの分岐と実際のブラウザが食い違わない。 */
const PHONE = "Pixel 9";
/** `browser_open` が求める見せ方。省けば undefined。 */
function viewOf({ width, height, phone }: ViewArgs): Browser["view"] {
  if ((width === undefined) !== (height === undefined) || (phone && width !== undefined)) throw new DomainError("pass width and height together, or phone: true alone");
  if (phone) return "phone";
  if (width !== undefined && height !== undefined) return { width, height };
  return phone === false ? ORDINARY : undefined;
}
/** 選んだ見せ方を、見せているタブに当てる。 */
const applyView = (browser: CallBrowser) => {
  const { view = ORDINARY } = browser.kept;
  return command(browser, nothing, "set", ...(view === "phone" ? ["device", PHONE] : ["viewport", String(view.width), String(view.height)]));
};

async function open(browser: CallBrowser, url: string, view: Browser["view"]): Promise<void> {
  // ダイアログが開いたままのページは、次のページへも動けない
  const dialog = await openDialog(browser);
  if (dialog) await command(browser, nothing, "dialog", dialog.type === "beforeunload" ? "accept" : "dismiss");
  // 窓の大きさを戻しても、スマホの名乗りは engine がブラウザを起こし直すまで残る
  if (browser.kept.view === "phone" && view && view !== "phone") await command(browser, nothing, "close");
  browser.kept.view = view ?? browser.kept.view;
  await applyView(browser);
  await commands(browser, nothing, "console --clear", "errors --clear", "network requests --clear");
  try {
    await command(browser, nothing, "open", url);
  } catch (err) {
    if (!(err instanceof EngineFailure)) throw err;
    const stopped = await openDialog(browser);
    if (stopped?.type === "beforeunload") {
      await command(browser, nothing, "dialog", "accept");
      await command(browser, nothing, "wait", "--load", "load");
    } else if (!stopped) {
      throw (await failedNavigation(browser, url)) ?? new BoardSandboxError(`the page did not open, or not to the end; browser_read and browser_screenshot show what the browser has now. ${fromPage(short(err.message))}`);
    }
  }
}

/** 今見せているページと、`lines` の答え。 */
async function look<T>(browser: CallBrowser, results: z.ZodType<T>, ...lines: string[]): Promise<{ page: Page; results: T }> {
  await refuseDialog(browser);
  const [{ url }, { title }, ...rest] = await commands(
    browser,
    z.tuple([z.object({ url: z.string() }), z.object({ title: z.string() })]).rest(z.unknown()),
    "get url", "get title", ...lines,
  );
  // 開けるのは http と https だけなので、これは engine が起こし直したブラウザか、ページが開いた空のタブ
  if (url === "about:blank" && (await tabsOf(browser)).length === 1) throw new BoardSandboxError("the browser shows no page: it ended, or its page stopped answering and was closed, after browser_open. browser_open opens one again");
  return { page: await shown(browser, { url, title }), results: readAs(results, rest) };
}

/** 呼び出しの後に見えているもの。ダイアログが開いたページは題を答えないので、タブの名乗るもので言う。 */
async function outcome(browser: CallBrowser, action?: Action): Promise<{ url: string; text: string; dialog?: string }> {
  const warned = browser.warnings.splice(0).map((warning) => `\nThe browser adds: ${warning}`).join("");
  const dialog = await openDialog(browser);
  const tabs = await tabsOf(browser);
  const shownTab = activeTab(tabs) ?? { tabId: "", url: "", title: "" };
  if (action?.action === "list_tabs") return { url: shownTab.url, text: tabLines(tabs), dialog: dialog?.type };
  // タブの名乗る題は、ページの今の題より遅れる
  const beside = (page: Page) => (tabs.length > 1 ? `\n\nTabs:\n${tabLines(tabs.map((tab) => (tab.active ? { ...tab, ...page } : tab)))}` : "");
  if (dialog) return { url: shownTab.url, text: `${pageText(shownTab)}\nDialog: ${dialog.says}${warned}${beside(shownTab)}`, dialog: dialog.type };
  // 選んだ見せ方は、ページが開いたタブには写らない。browser_open は、開いたタブに当て終えている
  const { kept } = browser;
  if (action && kept.view && kept.viewedTab !== shownTab.tabId) await applyView(browser);
  kept.viewedTab = shownTab.tabId;
  const { page } = await look(browser, nothing);
  return { url: page.url, text: `${pageText(page)}${warned}${beside(page)}` };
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

/** snapshot の参照を、engine に渡す綴りに。 */
const at = (ref: string) => `@${ref.replace("@", "")}`;

/** src/browser-direct.cjs に頼むこと。 */
type Asked =
  | { what: "back" }
  | { what: "type" | "press"; ref: string }
  | { what: "select"; ref: string; option: string }
  | { what: "drag"; ref: string; to: string; touch: boolean }
  | { what: "scroll"; ref?: string; way: readonly [number, number]; pixels: number };
/** engine がしないことと、できたと言いながらしないことを、ブラウザに直に頼む。できないか、何も起きなければ false。 */
async function direct(browser: CallBrowser, asked: Asked): Promise<boolean> {
  const { cdpUrl } = await command(browser, z.object({ cdpUrl: z.string() }), "get", "cdp-url");
  const given = [cdpUrl, activeTab(await tabsOf(browser))?.targetId, engineCommand(browser), asked];
  const { can } = await answered(browser, z.object({ can: z.boolean() }), [TOOLCHAIN_NODE, "-e", DIRECT, JSON.stringify(given)]);
  return can;
}

/** ページの全文が `text` を含み、`text_gone` を含まなくなるまで。読むのは盤面で、待つ条件は engine に渡さない —— engine の待つコマンドは、文を flag として
 *  読みうる。 */
async function waitUntil(browser: CallBrowser, clock: Clock, { text, text_gone, seconds = WAIT_DEFAULT_S }: Extract<Action, { action: "wait" }>): Promise<void> {
  const pause = (ms: number) => new Promise<void>((resolve) => void clock.setTimeout(resolve, ms));
  const plain = (words: string) => words.replace(/\s+/g, " ").trim();
  const now = () => clock.now().getTime();
  const [asked, last] = [now() + seconds * 1000, browser.until - WAIT_LEAVES_MS];
  const until = Math.min(asked, last);
  const late = () => new DomainError(`this call waited for other calls on the same browser first, and ran out of its ${CALL_LIMIT_MS / 1000} seconds before the ${seconds} seconds of this wait were over`);
  if (text === undefined && text_gone === undefined) {
    await pause(Math.max(0, until - now()));
    if (last < asked) throw late();
    return;
  }
  for (;;) {
    const says = await READS.text(browser).then((read) => plain(read.text), (err: unknown) => {
      if (err instanceof EngineFailure) return undefined; // ページが移る途中の読み
      throw err;
    });
    const missing = text !== undefined && !says?.includes(plain(text));
    if (says !== undefined && !missing && !(text_gone !== undefined && says.includes(plain(text_gone)))) return;
    const left = until - now();
    if (left <= 0 && last < asked) throw late();
    if (left <= 0) throw new DomainError(`after ${seconds} seconds the page ${says === undefined ? "could not be read" : missing ? "still does not say what text gives" : "still says what text_gone gives"}`);
    await pause(Math.min(500, left));
  }
}

/** 指で押す。engine の `tap` は、ダイアログを開くと30秒戻らない。engine が前に出すのは自分が押した時に開いたタブだけなので、開いたタブは盤面が前に出す。 */
async function tap(browser: CallBrowser, on: string): Promise<void> {
  const { enabled } = await command(browser, z.object({ enabled: z.boolean() }), "is", "enabled", on);
  if (!enabled) throw new DomainError(`${on.slice(1)} is disabled`);
  const before = new Set((await tabsOf(browser)).map(({ tabId }) => tabId));
  await direct(browser, { what: "press", ref: on });
  const opened = (await tabsOf(browser)).filter(({ tabId }) => !before.has(tabId)).at(-1);
  if (opened) await command(browser, nothing, "tab", opened.tabId);
}

/** スクロールする向きと、そのために指が動く向き。 */
const TOUCH_WAY = { up: [0, 1], down: [0, -1], left: [1, 0], right: [-1, 0] } as const;

async function perform(browser: CallBrowser, clock: Clock, action: Action): Promise<void> {
  const touch = browser.kept.view === "phone";
  switch (action.action) {
    case "accept_dialog":
    case "dismiss_dialog": {
      if (!(await openDialog(browser))) throw new DomainError("the page has no dialog open");
      const answer = action.action === "dismiss_dialog" ? ["dismiss"] : ["accept", ...(action.text === undefined ? [] : ["--", action.text])];
      return void (await command(browser, nothing, "dialog", ...answer));
    }
    case "show_tab":
    case "close_tab":
      if (!(await tabsOf(browser)).some(({ tabId }) => tabId === action.tab)) throw new DomainError(`there is no tab ${action.tab}. list_tabs returns the tabs there are`);
      return void (await command(browser, nothing, "tab", ...(action.action === "close_tab" ? ["close"] : []), action.tab));
    case "list_tabs":
      return;
    case "back": {
      await refuseDialog(browser);
      if (!(await direct(browser, { what: "back" }))) throw new DomainError("this tab has no page to go back to");
      return void (await command(browser, nothing, "back"));
    }
  }
  await look(browser, nothing); // 触れるページが出ていること
  switch (action.action) {
    case "wait":
      return waitUntil(browser, clock, action);
    case "press":
      return touch ? tap(browser, at(action.ref)) : void (await command(browser, nothing, "click", at(action.ref)));
    case "type":
      if (!(await direct(browser, { what: "type", ref: at(action.ref) }))) throw new DomainError(`${at(action.ref).slice(1)} is not a field, so nothing can be typed into it`);
      return void (await command(browser, nothing, "fill", at(action.ref), "--", action.text));
    case "select":
      if (!(await direct(browser, { what: "select", ref: at(action.ref), option: action.option }))) throw new DomainError("that option is disabled, so it cannot be chosen");
      return void (await command(browser, nothing, "select", at(action.ref), "--", action.option));
    case "key":
      return void (await command(browser, nothing, "press", "--", action.key));
    case "scroll": {
      const ref = action.ref && at(action.ref);
      const moved = touch
        ? await direct(browser, { what: "scroll", ...(ref && { ref }), way: TOUCH_WAY[action.direction], pixels: action.pixels })
        : (await command(browser, z.object({ scrolled: z.boolean() }), "scroll", action.direction, String(action.pixels), ...(ref ? ["--selector", ref] : []))).scrolled;
      if (!moved) throw new DomainError("nothing scrolled: it is at its end in that direction, or it does not scroll");
      return;
    }
    case "drag": {
      const [ref, to] = [at(action.ref), at(action.to_ref)];
      if (!(await direct(browser, { what: "drag", ref, to, touch }))) throw new DomainError("the two elements do not fit on the screen together, so one cannot be dragged to the other");
      if (!touch) await command(browser, nothing, "drag", ref, to);
      return;
    }
    case "give_file": {
      // `/` か `.` で始まる語は、engine の flag にも home の略記にもならない。見えるかどうかは、盤面の sandbox の中で見る
      const path = action.path.startsWith("/") ? action.path : `./${action.path}`;
      const { exit } = await browser.run({ argv: ["/usr/bin/test", "-f", path, "-a", "-r", path], env: {}, maxOutput: 1_000 });
      if (exit.code !== 0) throw new DomainError(`${JSON.stringify(action.path)} is not a file the board sandbox can read`);
      await command(browser, nothing, "upload", at(action.ref), path);
    }
  }
}

let readings = 0;

/** ページを読む。長い読みは最初の1切れで全部を読み終えて持っておき、続きはそこから返す —— ページは切れの間に変わる。 */
async function readPage(browser: CallBrowser, name: string, read: ReadPosition<{ what?: (typeof READABLE)[number]; reading?: number }>): Promise<BrowserAnswer> {
  const { kept } = browser;
  let pageUrl: string | undefined;
  if (read.at === undefined) {
    const { page, text } = await READS[read.args.what ?? "elements"](browser);
    pageUrl = short(page.url);
    kept.reading = { id: ++readings, text: `${pageText(page)}\n\n${text}` };
  } else if (kept.reading?.id !== read.args.reading) {
    throw new DomainError("the board no longer has that reading: this browser has been read again since. browser_read without next reads the page as it is now");
  }
  const { id, text } = kept.reading!;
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

/** 同じブラウザへの呼び出しを、届いた順に1つずつ。前の呼び出しを待つ間も、この呼び出しの時間は進む。前が失敗しても、次は動く。 */
async function inTurn<T>(browser: Browser, clock: Clock, until: number, work: () => Promise<T>): Promise<T> {
  const { turn: before = Promise.resolve() } = browser;
  let done!: () => void;
  const mine = new Promise<void>((resolve) => {
    done = resolve;
  });
  browser.turn = before.then(() => mine);
  try {
    await within(clock, before, until - clock.now().getTime(), () => {
      throw new BoardSandboxError(`other calls on the same browser, which came first, took all of this call's ${CALL_LIMIT_MS / 1000} seconds, so nothing was done`);
    });
    return await work();
  } finally {
    done();
  }
}

function inBoardWords({ message }: EngineFailure): DomainError {
  const gone = /^(?:(?:Unknown ref: |Ref @)(e\d+)|Could not locate element )/.exec(message);
  if (gone) return new DomainError(`${gone[1] ?? "the element"} is not on the page the browser shows now. browser_read names the ones there are`);
  return new BoardSandboxError(`the browser could not do it. ${fromPage(short(message))}`);
}

export async function answerBrowserVerb(sandboxes: BoardSandboxes, clock: Clock, caller: BoardSandboxSession, { verb, args }: BrowserVerbInput): Promise<BrowserAnswer> {
  const name = args.browser ?? DEFAULT_BROWSER;
  const until = clock.now().getTime() + CALL_LIMIT_MS;
  const using = <T>(browser: Browser, work: (browser: CallBrowser) => Promise<T>): Promise<T> =>
    inTurn(browser, clock, until, () => work({ ...browser, kept: browser, until, warnings: [], run: (command) => browser.run({ ...command, limitMs: until - clock.now().getTime() }) }));
  const showing = ({ url, text, dialog }: Awaited<ReturnType<typeof outcome>>) => ({ body: { browser: name, ...(dialog && { dialog }), page: fromPage(text) }, pageUrl: short(url) });
  try {
    if (verb === "browser_open") {
      const url = webUrl(args.url);
      if (!url) throw new DomainError("url is not a web address: it starts with http:// or https://");
      const view = viewOf(args);
      return await using(await sandboxes.openBrowser(caller, name), async (browser) => {
        await open(browser, url.href, view);
        return showing(await outcome(browser));
      });
    }
    if (verb === "browser_read") {
      const read = readPosition<{ browser?: string; what?: (typeof READABLE)[number]; reading?: number }>("browser_read", args);
      const from = read.args.browser ?? DEFAULT_BROWSER;
      return await using(sandboxes.browser(caller.id, from), (browser) => readPage(browser, from, read));
    }
    if (verb === "browser_act") {
      const action = actionOf(args);
      return await using(sandboxes.browser(caller.id, name), async (browser) => {
        try {
          await perform(browser, clock, action);
        } catch (err) {
          if (err instanceof EngineFailure) await refuseDialog(browser);
          throw err;
        }
        return showing(
          await outcome(browser, action).catch((err: unknown) => {
            if (!(err instanceof EngineFailure || err instanceof OutOfTime)) throw err;
            throw new BoardSandboxError(`${action.action} was done, but the page has not answered since. ${fromPage(short(err.message))}`);
          }),
        );
      });
    }
    return await using(sandboxes.browser(caller.id, name), async (browser) => {
      const { page, png } = await screenshot(browser);
      return { ...showing({ url: page.url, text: pageText(page) }), png };
    });
  } catch (err) {
    if (err instanceof EngineFailure) throw inBoardWords(err);
    throw err;
  }
}
