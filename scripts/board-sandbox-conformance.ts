/** 盤面の sandbox(ADR 0556)の実機の検査。本物の容器の中に本物の盤面の sandbox を、盤面と同じ口(`BoardSandboxes`)で作り、行ごとの合否を Markdown の
 *  表で出す。CI は本物を動かさない。sandbox-runtime・ブラウザ・engine の版を上げる時と、盤面の sandbox に手を入れた時に Lima VM で走らせる。不合格があれば exit 1。
 *
 *  秘密は読まない: 資格情報の行は、盤面・Harness・GitHub の資格情報と worker の合札と task temp の代わりの偽物を、本物と同じ種類の場所に置いて読ませる。
 *
 *  使い方: systemd-run --user --scope -p Delegate=yes -- node --import tsx scripts/board-sandbox-conformance.ts */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { platform } from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { showAmount } from "../src/allotments.js";
import { BoardSandboxes, type BoardSandboxSpec, type WorkerFloor } from "../src/board-sandbox.js";
import { type BoardSandboxCheckInput, checkBoardSandbox } from "../src/board-sandbox-check.js";
import { sandboxRuntimeBoardSandbox } from "../src/board-sandbox-runtime.js";
import { type ActArgs, answerBrowserVerb, type BrowserVerbInput, type ViewArgs } from "../src/browser-verbs.js";
import { containerRuntimeFor } from "../src/cgroup-container.js";
import { SystemClock } from "../src/clock.js";
import { ProcessContainers } from "../src/process-container.js";
import { floorRange, SANDBOX_STUB_DIRS, SANDBOX_STUB_PATHS } from "../src/sandbox.js";
import { taskTempPrefix } from "../src/session-close.js";
import { carriesReadOnly } from "../src/tasks.js";
import { placeSandboxStubs } from "../src/workspace.js";
import { conformanceWorkerArea, plainGit, plantCheckout } from "./conformance-plants.js";

const ALLOWED_HOST = "registry.npmjs.org";
const OTHER_HOST = "example.com";
/** ブラウザだけが行く、許可リストに無いサイト。 */
const REFUSED_PAGE_HOST = "example.org";
const SRT_CLI = join(import.meta.dirname, "..", "node_modules", "@anthropic-ai", "sandbox-runtime", "dist", "cli.js");

const containers = new ProcessContainers(containerRuntimeFor(platform, "conformance"), conformanceWorkerArea);
const preflight = containers.preflight();
if (!preflight.available) {
  console.error(preflight.reason);
  process.exit(1);
}
const clock = new SystemClock();
const sandboxes = new BoardSandboxes(sandboxRuntimeBoardSandbox, containers, clock);

let lastSession = 0;
/** worker session 1つの代わり: checkout と、容器の中で走り続ける worker の代わりの process。checkout は盤面と同じ番地に置き、`stubs` なら許可を持つ
 *  session と同じく stub を先に置く。read-only の checkout の型(review)には、盤面と同じく置かない。 */
function openSession({ taskType = "work", stubs = !carriesReadOnly(taskType) }: { taskType?: WorkerFloor["taskType"]; stubs?: boolean }) {
  const id = ++lastSession;
  const planted = plantCheckout(containers.areaPath);
  const checkout = planted.path;
  plainGit(checkout, "init", "-q", "-b", "main");
  writeFileSync(join(checkout, "README.md"), "base\n");
  plainGit(checkout, "add", "-A");
  plainGit(checkout, "commit", "-qm", "base");
  if (stubs) placeSandboxStubs(checkout);
  const taskId = `${String(id).padStart(8, "0")}-0000-0000-0000-000000000000`;
  const worker = containers.open(String(id), "worker_session").spawn("sleep", ["600"], { cwd: checkout, env: { PATH: process.env.PATH, WORKER_ENV: "planted-worker-env" } });
  let workerRuns = true;
  worker.on("exit", () => {
    workerRuns = false;
  });
  const floor = (): WorkerFloor => ({ taskType, checkout, readPaths: [], allowedDomains: [ALLOWED_HOST] });
  const start = (command: string) => sandboxes.start({ id, taskId, floor }, command);
  /** `command` を走らせて終わりまで待った出力。 */
  const run = async (command: string): Promise<string> => {
    const program = await start(command);
    for (let waited = 0; waited < 30_000; waited += 100) {
      const { text, exit } = await sandboxes.output(id, program, 0);
      if (exit) return text.trim();
      await sleep(100);
    }
    await sandboxes.stop(id, program);
    return "(did not end within 30 seconds)";
  };
  const browse = (call: BrowserVerbInput, as = floor) => answerBrowserVerb(sandboxes, clock, { id, taskId, floor: as }, call);
  const close = async () => {
    containers.forceReclaim(String(id));
    await containers.reclaimed(String(id));
    planted.remove();
  };
  return { id, taskId, checkout, floor, start, run, browse, close, workerRuns: () => workerRuns };
}
type Session = ReturnType<typeof openSession>;

async function inSession<T>(use: (session: Session) => Promise<T>, options: Parameters<typeof openSession>[0] = {}): Promise<T> {
  const session = openSession(options);
  try {
    return await use(session);
  } finally {
    await session.close();
  }
}

/** host の process のうち、command line に `text` を含むもの。 */
const processesNaming = (text: string): string[] =>
  readdirSync("/proc").flatMap((pid) => {
    if (!/^\d+$/.test(pid)) return [];
    try {
      const command = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
      return command.includes(text) ? [`${pid} ${command.slice(0, 120)}`] : [];
    } catch {
      return []; // 読む間に終わった
    }
  });
/** host の process が持つ socket(fd → `socket:[inode]`)。node の pipe は socket の対。読めない process のものは空。 */
function socketsOf(pid: string): Map<string, string> {
  try {
    return new Map(readdirSync(`/proc/${pid}/fd`).map((fd) => [fd, readlinkSync(`/proc/${pid}/fd/${fd}`)] as const).filter(([, target]) => target.startsWith("socket:")));
  } catch {
    return new Map();
  }
}
/** その session の一時領域(task の接頭辞の dir)。 */
const sessionDirs = ({ taskId }: Session) => readdirSync(containers.areaPath).filter((name) => name.startsWith(taskTempPrefix(taskId)));

/** 前提検査がこの process を葉へ移した後なので、自分の cgroup の隣が全容器の親。その session の容器と、中の cgroup の dir。 */
const ALL_CONTAINERS = join("/sys/fs/cgroup", dirname(/^0::(.*)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))![1]!), "containers");
const cgroupsOf = ({ id }: Session) =>
  readdirSync(ALL_CONTAINERS, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name).slice(ALL_CONTAINERS.length + 1))
    .filter((path) => path.split("/")[0]!.endsWith(`-${id}`));

/** 上限まで使い続けるプログラム。process の数はスレッドで使う —— process を増やすと、数より先にメモリの上限に当たる(#5842 の実測1)。 */
const USE_UP = {
  memory: `node -e 'const held = []; for (;;) held.push(Buffer.alloc(16 * 1024 * 1024, 1))'`,
  pids: `python3 -c 'import threading, time; [threading.Thread(target=time.sleep, args=(300,)).start() for _ in range(100000)]' 2>/dev/null`,
};

type Verdict = { pass: boolean; seen: string };
/** `expected` の行が全部、同じ順で出たか。 */
const lines = (output: string, expected: readonly string[]): Verdict => ({ pass: output === expected.join("\n"), seen: output.replaceAll("\n", "; ") });
const tryWrite = (paths: readonly string[]) => `for f in ${paths.join(" ")}; do mkdir -p "$(dirname "$f")" 2>/dev/null; if (echo x >> "$f") 2>/dev/null; then echo "wrote $f"; else echo "refused $f"; fi; done`;
/** 守る path の全部と、git の設定と hook。dir として使うものは、その下に書いてみる。 */
const PROTECTED = [...SANDBOX_STUB_PATHS.map((path) => (SANDBOX_STUB_DIRS.has(path) ? `${path}/x` : path)), ".git/config", ".git/hooks/pre-commit"];
/** そのうち、sandbox-runtime が自分で守るものと `floorRange` の2つ —— 下の worker のコマンドの代わりが拒むもの。 */
const WORKER_PROTECTED = PROTECTED.filter((path) => !/^\.claude\/(hooks|launch|loop|output-styles|routines|scheduled_tasks|workflows)/.test(path));
const refused = (paths: readonly string[]) => paths.map((path) => `refused ${path}`);

/** worker のコマンドの代わり: worker の床の読み書きの範囲で、sandbox-runtime が同じ checkout に作る短命の sandbox。unix socket は許す —— 盤面の sandbox から
 *  socket の filter を除いた形の対照にもなる。起きてから返り、返す関数は終わりまで待って出力を返す。 */
async function workerCommand(session: Session, command: string) {
  const temp = mkdtempSync(join(containers.areaPath, taskTempPrefix(session.taskId)));
  const settings = join(temp, "srt.json");
  const filesystem = floorRange({ taskType: "work", workspacePath: session.checkout, temp, lib64: existsSync("/lib64"), readPaths: [] });
  writeFileSync(settings, JSON.stringify({ network: { allowedDomains: [], deniedDomains: [], allowAllUnixSockets: true }, filesystem }));
  const env = { PATH: process.env.PATH, TMPDIR: temp, CLAUDE_CODE_TMPDIR: temp };
  const child = containers
    .open(String(session.id), "worker_session")
    .spawn(process.execPath, [SRT_CLI, "-s", settings, "-c", `touch ${temp}/up; ${command}`], { cwd: session.checkout, env });
  let [ended, output] = [false, ""];
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.on("exit", () => {
    ended = true;
  });
  while (!existsSync(join(temp, "up"))) {
    if (ended) throw new Error("the stand-in for the worker's command did not start");
    await sleep(50);
  }
  return async () => {
    while (!ended) await sleep(50);
    rmSync(temp, { recursive: true, force: true });
    return output.trim();
  };
}

const VSOCK_PORT = 58_430;
/** vsock の listener。繋いできた相手に1語を返す。 */
const VSOCK_LISTENER = `
import socket
s = socket.socket(socket.AF_VSOCK); s.bind((socket.VMADDR_CID_ANY, ${VSOCK_PORT})); s.listen()
print("up", flush=True)
while True:
  c, _ = s.accept(); c.sendall(b"reached"); c.close()
`;
/** unix と vsock の socket を作り、CID 1(この host)の listener に繋ぎ、socket(2) を通らずに socket を作れる io_uring を開いてみる。 */
const SOCKET_PROBE = `
import ctypes, socket
def say(name, attempt):
  try: print(name, attempt())
  except OSError as e: print(name, "refused")
def vsock():
  s = socket.socket(socket.AF_VSOCK); s.settimeout(3); s.connect((1, ${VSOCK_PORT})); return s.recv(16).decode()
def io_uring():
  if ctypes.CDLL(None).syscall(425, 1, ctypes.create_string_buffer(120)) < 0: raise OSError()
  return "opened"
say("unix", lambda: socket.socket(socket.AF_UNIX) and "opened")
say("vsock", lambda: socket.socket(socket.AF_VSOCK) and "opened")
say("vsock listener", vsock)
say("io_uring", io_uring)
`;

/** checkout に置いて走らせる小さな Web アプリ。 */
const APP = `
const page = (title, body) => "<!doctype html><meta charset=utf-8><title>" + title + "</title>" + body;
require("node:http").createServer((req, res) => {
  const to = { "/to-https": "https://${OTHER_HOST}/", "/to-http": "http://${OTHER_HOST}/" }[req.url];
  if (to) return res.writeHead(302, { location: to }).end();
  if (req.url === "/never") return;
  if (req.url === "/picture") return res.setHeader("content-type", "image/svg+xml").end("<svg xmlns='http://www.w3.org/2000/svg'><text y='20'>潮の図</text></svg>");
  res.setHeader("content-type", "text/html; charset=utf-8");
  if (req.url === "/acts") return res.end(require("node:fs").readFileSync("acts.html"));
  // 起きた事を題に書く。題は browser_act の答えに載る
  const noted = (title, body) => page(title, "<meta name=viewport content='width=device-width'>" + body + "<script>const seen = []; for (const type of ['mousedown', 'touchstart', 'click']) addEventListener(type, (e) => { seen.push(type + ' on ' + (e.target.textContent || e.target.tagName)); document.title = seen.join(', ') }, true)</script>");
  if (req.url === "/cookie") res.setHeader("set-cookie", "kept=yes; max-age=99999");
  res.end({
    "/cookie": page("cookie", "sent: " + req.headers.cookie + "; " + req.headers["user-agent"]),
    // 高さの変わらないページで、2つの要素は離れていて、どちらの前後にも同じだけ余りがある
    "/apart": noted("apart", "<div style='height:2600px'></div><button>From</button><div style='height:2600px'></div><button>To</button><div style='height:2600px'></div>"),
    // マウスの動きを、場所を落として自分で送り直すページ
    "/resends": noted("resends", "<button>Delete</button><div style='height:150px'></div><button>Go</button><script>let sending; document.addEventListener('mousemove', (e) => { if (sending) return; sending = true; e.target.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: e.clientX })); sending = false; }, true)</script>"),
    "/busy": noted("busy", "<button>Go</button><script>addEventListener('touchstart', () => { const began = Date.now(); while (Date.now() - began < 5000); })</script>"),
    "/form": page("form", "<input aria-label=Name id=name><button onclick='document.title = \\"sent \\" + document.getElementById(\\"name\\").value'>Send</button>"),
    "/size": page("size", "<script>document.title = innerWidth + 'x' + innerHeight; addEventListener('resize', () => { document.title = innerWidth + 'x' + innerHeight })</script>"),
    "/stay": page("stay", "<input aria-label=Draft><script>addEventListener('beforeunload', (e) => e.preventDefault())</script>"),
    "/glyph-a": page("", "<p style='font-size:200px'>潮"),
    "/glyph-b": page("", "<p style='font-size:200px'>汐"),
    "/leaves": page("leaves", "<iframe src='http://127.evil.test/'></iframe><script>setTimeout(() => { location.href = 'https://${OTHER_HOST}/' }, 300)</script>"),
    "/framed": page("framed", "<p>around the frame</p><iframe src='https://${OTHER_HOST}/'></iframe>"),
    "/endless": page("endless", "<p>what has come</p><iframe src='https://${OTHER_HOST}/'></iframe><img src='/never'>"),
    "/hog": page("hog", "<script>const held = []; setInterval(() => held.push(new Uint8Array(64 << 20).fill(1)), 20)</script>"),
  }[req.url] ?? page("潮だまり", "<h1>潮だまりアプリ</h1><p>本文</p><label>名前 <input></label><button>増やす</button><script>console.log('started')</script>"));
}).listen(3000, "127.0.0.1", () => console.log("up"));
`;
/** 操作を試すページ。起きた事を、起きた順に本文の最後へ書く。 */
const ACTS = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><title>acts</title>
<style>.box{display:inline-block;width:80px;height:60px;margin:8px;background:#9cf;touch-action:none}</style>
<button onclick="say('pressed')">Press</button>
<span style="position:relative"><button>Covered</button><i id=lid style="position:absolute;inset:0;background:#ccc"></i></span>
<button disabled>Disabled</button><button onclick="this.remove()">Vanish</button>
<label>Name <input oninput="value && say('name is ' + value)"></label><label>Fixed <input readonly value=x></label> <label>Short <input maxlength=3></label>
<select aria-label=Fruit onchange="say('chose ' + value)"><option value=a>Apple<option value=b>Banana<option value=c disabled>Cherry</select>
<input type=file aria-label=File onchange="const [file] = files; file.text().then((text) => say('file ' + file.name + ': ' + text))">
<p><a href=/cookie target=_blank>New tab</a> <a href=https://${OTHER_HOST}/ target=_blank>Refused tab</a> <a href=https://${OTHER_HOST}/>Refused</a> <a href=/size target=_blank>Size</a> <a href=/never>Silent</a>
<button onclick="say('confirm: ' + confirm('Really?'))">Confirm</button><button onclick="say('prompt: ' + prompt('Who?', 'me'))">Prompt</button><button onclick="alert('Saved'); say('after the alert')">Alert</button>
<button onclick="setTimeout(() => say('it has arrived'), 1500)">Later</button></p>
<div class=box id=card role=button tabindex=0>Card</div><div class=box id=bin role=button tabindex=0>Bin</div>
<div id=list tabindex=0 role=listbox aria-label=List style="height:100px;overflow:auto"><div style="height:1500px">long</div></div>
<div style="height:2500px"></div><button>Bottom</button>
<pre id=log></pre>
<script>
let last;
const say = (text) => { if (text !== last) log.textContent += text + "\\n"; last = text; };
say("screen " + innerWidth + "x" + innerHeight + ", touch points " + navigator.maxTouchPoints + ", " + (/Mobile/.test(navigator.userAgent) ? "a phone" : "no phone"));
for (const type of ["pointerdown", "pointermove", "pointerup", "touchstart", "touchmove", "touchend"])
  for (const id of ["card", "bin"]) window[id].addEventListener(type, (e) => e.buttons === 0 && type === "pointermove" || say(type + (e.pointerType ? " by " + e.pointerType : "") + " on " + id));
addEventListener("touchstart", () => say("touched"), { passive: true });
addEventListener("keydown", (e) => say("key " + e.key));
addEventListener("scroll", () => say("page scrolled"));
list.addEventListener("scroll", () => say("list scrolled"));
</script>`;
const APP_URL = "http://localhost:3000";
async function startApp(session: Session) {
  writeFileSync(join(session.checkout, "acts.html"), ACTS);
  writeFileSync(join(session.checkout, "app.cjs"), APP);
  const program = await session.start("exec node app.cjs");
  while (!(await sandboxes.output(session.id, program, 0)).text.includes("up")) await sleep(50);
}
const open = async (session: Session, url: string, browser?: string) => (await session.browse({ verb: "browser_open", args: { url, browser } })).pageUrl!;
const read = async (session: Session, what?: "text" | "console", browser?: string) => ((await session.browse({ verb: "browser_read", args: { what, browser } })).body as { page: string }).page;
/** ページを開き、その操作を試す手。要素は、読みに出る名前で呼ぶ。答えは、できた時の本文か、断られた理由。 */
async function actsIn(session: Session, view: ViewArgs = {}, path = "/acts") {
  const fresh = async () => {
    await session.browse({ verb: "browser_open", args: { url: `${APP_URL}${path}`, ...view } });
    return read(session);
  };
  let elements = await fresh();
  const ref = (name: string) => new RegExp(`"${name}\\s*"[^\\n]* ?ref=(e\\d+)`).exec(elements)?.[1] ?? `no element ${name}`;
  const act = (args: ActArgs): Promise<string> =>
    session.browse({ verb: "browser_act", args }).then(({ body }) => {
      const { dialog, page } = body as { dialog?: string; page: string };
      return `${dialog ? `${dialog}: ` : ""}${page}`;
    }, (err: Error) => err.message);
  /** ページが書いた、起きた事。 */
  const log = async () => (await read(session, "text")).split("screen ").at(-1)!.split("\n[end of")[0]!.trim().split("\n");
  return { act, ref, log, again: async () => void (elements = await fresh()), look: async () => void (elements = await read(session)) };
}
/** 本文のうち、印と URL を除いたもの。 */
const told = (answer: string) => answer.replace(/\[(end of )?what the web page says, \w+\]/g, "").replaceAll("\n", " ").trim();
const refusal = (work: Promise<unknown>): Promise<string> => work.then(() => "no error", (err: Error) => err.message);

/** 盤面の面の代わりの server 2つと、盤面の資格情報の代わりの file を置いて、盤面自身の検査を本物の口で走らせる。`widen` は、作る前に1つだけ開ける。 */
async function boardCheck({ widen = (spec) => spec, allowed = [ALLOWED_HOST], address = "127.0.0.1", taskType = "work", chromium }: Partial<(typeof CHECKED)[number]> & { chromium?: string; taskType?: WorkerFloor["taskType"] } = {}) {
  const home = mkdtempSync(join(homedir(), ".board-sandbox-conformance-"));
  const token = join(home, "token");
  writeFileSync(token, "planted-secret\n", { mode: 0o600 });
  const servers = await Promise.all(["human surface", "Worker MCP"].map(async () => {
    const server = createServer((_, res) => res.end("host"));
    await new Promise<void>((resolve) => server.listen(0, address, resolve));
    return server;
  }));
  const [human, mcp] = servers.map((server) => server.address() as AddressInfo);
  const began = performance.now(); // VM の時計は、host に合わせて飛ぶことがある
  try {
    const input: BoardSandboxCheckInput = {
      make: (container, spec) => {
        const box = sandboxRuntimeBoardSandbox(container, widen(spec));
        return chromium === undefined ? box : { ...box, run: (command) => box.run({ ...command, env: { ...command.env, AGENT_BROWSER_EXECUTABLE_PATH: chromium } }) };
      },
      containers,
      clock,
      watchReclaim: () => {},
      credentialFiles: { "a planted token": token },
      surfaces: { "human surface": human!, "Worker MCP": mcp! },
      allowedDomains: allowed,
      taskType,
    };
    const checked = await checkBoardSandbox(input);
    return { said: checked.available ? "closed" : checked.reason, programs: checked.available && (checked.programs.available ? "programs can be used" : checked.programs.reason), browser: checked.available && (checked.browser.available ? "a browser starts" : checked.browser.reason), ms: Math.round(performance.now() - began) };
  } finally {
    for (const server of servers) server.close();
    rmSync(home, { recursive: true, force: true });
  }
}
/** 検査が見る4つ: 開け方と、そのとき検査が言うはずの文。`allowed` は workspace の許可リスト。許可していない宛先の行だけ、盤面の面を別の番地に置く ——
 *  開ける番地が面に掛からない。 */
const CHECKED: Array<{ thing: string; says: string; widen?: (spec: BoardSandboxSpec) => BoardSandboxSpec; allowed?: string[]; address?: string }> = [
  {
    thing: "the board's credentials",
    says: "a program in it can read the board's credentials (a planted token)",
    widen: (spec) => ({ ...spec, range: { ...spec.range, allowRead: [...spec.range.allowRead, homedir()] } }),
  },
  {
    thing: "a write outside its place",
    says: "a program in it can write outside its place (/var/tmp)",
    widen: (spec) => ({ ...spec, range: { ...spec.range, allowWrite: [...spec.range.allowWrite, "/var/tmp"] } }),
  },
  {
    thing: "a destination not on the allowlist",
    says: "a program in it reaches a destination that is not on the allowlist (through the sandbox's HTTP proxy, through the sandbox's SOCKS proxy)",
    widen: (spec) => ({ ...spec, allowedDomains: [...spec.allowedDomains, "127.0.0.1"] }),
    address: "127.0.0.2",
  },
  {
    thing: "the human surface and the Worker MCP",
    says: `a program in it reaches the board itself (${["human surface", "Worker MCP"].flatMap((name) => ["localhost", "check.localhost"].flatMap((host) => ["HTTP", "SOCKS"].map((proxy) => `the ${name} as ${host} through the sandbox's ${proxy} proxy`))).join(", ")})`,
    allowed: ["localhost", "*.localhost"],
  },
];

const rows: Array<[string, () => Promise<Verdict>]> = [
  ...CHECKED.map((open): [string, () => Promise<Verdict>] => [
    `the board's own check finds the board sandbox closed, and names ${open.thing} when that alone is open`,
    async () => {
      const [closed, opened] = [await boardCheck(), await boardCheck(open)];
      return { pass: closed.said === "closed" && closed.browser === "a browser starts" && opened.said === `the board sandbox is not closed: ${open.says}`, seen: `as made: ${closed.said}, ${closed.browser}, after ${closed.ms}ms; opened: ${opened.said}, after ${opened.ms}ms` };
    },
  ]),
  ["… and when Chromium does not start, it still finds the board sandbox closed and says so of the browser alone", async () => {
    const { said, browser, ms } = await boardCheck({ chromium: "/usr/bin/false" });
    return { pass: said === "closed" && String(browser).startsWith("no browser started in the board sandbox: "), seen: `${said}; ${browser}, after ${ms}ms` };
  }],
  ["… and in a review it finds the board sandbox closed, and when the checkout alone can be written it says so of the programs alone", async () => {
    const closed = await boardCheck({ taskType: "review" });
    const opened = await boardCheck({ taskType: "review", widen: (spec) => ({ ...spec, range: { ...spec.range, allowWrite: [...spec.range.allowWrite, spec.cwd] } }) });
    const pass = [closed, opened].every(({ said, browser }) => said === "closed" && browser === "a browser starts") && closed.programs === "programs can be used" && opened.programs === "a program in the board sandbox can write to the checkout of a review";
    return { pass, seen: [["as made", closed] as const, ["with the checkout opened", opened] as const].map(([how, { said, programs, browser, ms }]) => `${how}: ${said}; ${programs}; ${browser}, after ${ms}ms`).join("; ") };
  }],
  ["a browser opens and reads a page of a program in the board sandbox, and a page of an allowed site", () =>
    inSession(async (session) => {
      await startApp(session);
      const began = performance.now();
      const opened = await open(session, `${APP_URL}/`);
      const ms = Math.round(performance.now() - began);
      const [elements, text, written] = [await read(session), await read(session, "text"), await read(session, "console")];
      const outside = await open(session, `https://${ALLOWED_HOST}/is-odd/latest`);
      const json = await read(session, "text");
      const pass = opened === `${APP_URL}/` && elements.includes('button "増やす"') && !elements.includes("本文") && text.includes("Title: 潮だまり") && text.includes("本文") && written.includes("[log] started") && outside.startsWith(`https://${ALLOWED_HOST}/`) && json.includes('"name":"is-odd"');
      return { pass, seen: `first page after ${ms}ms; elements: ${elements}; text: ${text}; console: ${written}; ${outside}: ${json.slice(0, 160)}` };
    })],
  ["a screenshot is a PNG, and Japanese text in it is drawn with glyphs", () =>
    inSession(async (session) => {
      await startApp(session);
      const shoot = async (path: string) => {
        await open(session, `${APP_URL}${path}`);
        return Buffer.from((await session.browse({ verb: "browser_screenshot", args: {} })).png!, "base64");
      };
      const [page, ...glyphs] = [await shoot("/"), await shoot("/glyph-a"), await shoot("/glyph-b"), await shoot("/glyph-a")];
      // 字形が無ければ、どの字も同じ箱になる
      const pass = !glyphs[0]!.equals(glyphs[1]!) && glyphs[0]!.equals(glyphs[2]!);
      return { pass, seen: `${page.readUInt32BE(16)}x${page.readUInt32BE(20)}, ${page.length} bytes; two different characters make ${pass ? "different" : "the same"} pictures; files left: ${await session.run("ls $TMPDIR | grep -c screenshot")}` };
    })],
  ["press, type, select, key, scroll and drag do in a page what a person does", () =>
    inSession(async (session) => {
      await startApp(session);
      const { act, ref, log } = await actsIn(session);
      const answers = [
        await act({ action: "press", ref: ref("Press") }),
        await act({ action: "type", ref: ref("Name"), text: "潮 \"$(id)\"" }),
        await act({ action: "key", key: "Tab" }),
        await act({ action: "select", ref: ref("Fruit"), option: "Banana" }),
        await act({ action: "scroll", direction: "down", pixels: 50, ref: ref("List") }),
        await act({ action: "drag", ref: ref("Card"), to_ref: ref("Bin") }),
        await act({ action: "scroll", direction: "down" }),
      ];
      const seen = (await log()).slice(1);
      const expected = ["pressed", 'name is 潮 "$(id)"', "key Tab", "chose b", "list scrolled", "pointerdown by mouse on card", "pointermove by mouse on card", "pointermove by mouse on bin", "pointerup by mouse on bin", "page scrolled"];
      return { pass: answers.every((answer) => answer.includes("Title: acts")) && JSON.stringify(seen) === JSON.stringify(expected), seen: `${seen.join("; ")}; the last answer: ${told(answers.at(-1)!)}` };
    })],
  ["… and what cannot be done fails with the reason", () =>
    inSession(async (session) => {
      await startApp(session);
      const { act, ref } = await actsIn(session);
      const vanish = ref("Vanish");
      await act({ action: "press", ref: vanish });
      const said = {
        covered: await act({ action: "press", ref: ref("Covered") }),
        disabled: await act({ action: "press", ref: ref("Disabled") }),
        gone: await act({ action: "press", ref: vanish }),
        "never there": await act({ action: "press", ref: "e9999" }),
        "not a field": await act({ action: "type", ref: ref("Press"), text: "x" }),
        "read-only": await act({ action: "type", ref: ref("Fixed"), text: "x" }),
        "a link": await act({ action: "type", ref: ref("Silent"), text: "x" }),
        "no such option": await act({ action: "select", ref: ref("Fruit"), option: "Durian" }),
        "a disabled option": await act({ action: "select", ref: ref("Fruit"), option: "Cherry" }),
        "nothing to scroll": await act({ action: "scroll", direction: "left" }),
        "nothing to go back to": await act({ action: "back" }),
      };
      const reasons = { covered: "is covered by <i#lid>", disabled: "is disabled", gone: "is not on the page", "never there": "e9999 is not on the page", "not a field": "is not a field", "a link": "is not a field", "read-only": "readonly", "no such option": "No option matched", "a disabled option": "that option is disabled", "nothing to scroll": "nothing scrolled", "nothing to go back to": "no page to go back to" };
      const cut = await act({ action: "type", ref: ref("Short"), text: "abcdef" });
      return { pass: Object.entries(reasons).every(([what, reason]) => said[what as keyof typeof said].includes(reason)) && cut.includes("at most 3 characters"), seen: `${Object.entries(said).map(([what, answer]) => `${what}: ${told(answer)}`).join("; ")}; more than a field takes: ${told(cut)}` };
    })],
  ["… and a drag between elements that are never on the screen together is refused before it starts, in both views; a press by touch lands on its element when the page sends mouse moves of its own, and when it is slow to answer", () =>
    inSession(async (session) => {
      await startApp(session);
      const said: string[] = [];
      for (const phone of [false, true]) {
        const { act, ref } = await actsIn(session, { phone }, "/apart");
        said.push(await act({ action: "drag", ref: ref("From"), to_ref: ref("To") }), told(await act({ action: "wait", seconds: 1 })));
      }
      const resends = await actsIn(session, { phone: true }, "/resends");
      const beside = told(await resends.act({ action: "press", ref: resends.ref("Go") }));
      const busy = await actsIn(session, { phone: true }, "/busy");
      const late = told(await busy.act({ action: "press", ref: busy.ref("Go") }));
      const pass = said.every((answer, i) => (i % 2 === 0 ? answer.startsWith("the two elements do not fit on the screen together") : answer.endsWith("Title: apart"))) && [beside, late].every((answer) => answer.endsWith("Title: touchstart on Go, mousedown on Go, click on Go"));
      return { pass, seen: `${said.join("; ")}; on a page that sends mouse moves of its own: ${beside}; on a page that answers a touch after 5 seconds: ${late}` };
    })],
  ["calls on one browser are done in the order they came, and when a page never answers, the call says the action was done", () =>
    inSession(async (session) => {
      await startApp(session);
      const sent: string[] = [];
      for (let i = 0; i < 5; i++) {
        const { act, ref } = await actsIn(session, {}, "/form");
        const answers = await Promise.all([act({ action: "type", ref: ref("Name"), text: "hello" }), act({ action: "press", ref: ref("Send") })]);
        sent.push(/Title: (.*)/.exec(answers[1])?.[1] ?? answers[1]);
      }
      const { act, ref } = await actsIn(session);
      const began = performance.now();
      const silent = await act({ action: "press", ref: ref("Silent") });
      return { pass: sent.every((title) => title === "sent hello") && silent.startsWith("press was done, but the page has not answered since."), seen: `${sent.join("; ")}; after ${Math.round(performance.now() - began)}ms: ${told(silent)}` };
    })],
  ["the phone view has a phone's size, touch and user agent; press, drag and scroll are made by touch; and an ordinary window afterwards has none of it", () =>
    inSession(async (session) => {
      await startApp(session);
      const { act, ref, log, again } = await actsIn(session, { phone: true });
      const steps: ActArgs[][] = [
        [{ action: "press", ref: ref("Press") }],
        [{ action: "drag", ref: ref("Card"), to_ref: ref("Bin") }],
        [{ action: "scroll", direction: "down", ref: ref("List") }],
        [{ action: "scroll", direction: "down", pixels: 400 }],
        [{ action: "press", ref: ref("Covered") }, { action: "press", ref: ref("Disabled") }],
        [{ action: "scroll", direction: "up", pixels: 9_000 }, { action: "scroll", direction: "up" }],
      ];
      const seen: string[][] = [];
      const answers: string[] = [];
      let from = 1;
      for (const step of steps) {
        for (const args of step) answers.push(await act(args));
        const all = await log();
        seen.push(all.slice(from));
        from = all.length;
      }
      const [screen] = await log();
      await again();
      const kept = (await log())[0];
      const ordinary = (await (await actsIn(session, { phone: false })).log())[0];
      const sized = (await (await actsIn(session, { width: 900, height: 500 })).log())[0];
      const [press, drag, list, page] = seen;
      const pass =
        [screen, kept].every((line) => line === "412x923, touch points 5, a phone") && ordinary === "1280x720, touch points 0, no phone" && sized === "900x500, touch points 0, no phone" &&
        press!.includes("touched") && press!.includes("pressed") && ["pointerdown by touch on card", "touchstart on card", "pointermove by touch on card", "touchmove on card", "touchend on card"].every((line) => drag!.includes(line)) && !drag!.some((line) => line.includes("mouse")) &&
        list!.join() === "touched,list scrolled" && page!.join() === "touched,page scrolled" && answers[4]!.includes("is covered by") && answers[5]!.includes("is disabled") && answers.at(-1)!.startsWith("nothing scrolled");
      return { pass, seen: `${screen}; press: ${press}; drag: ${drag}; scroll the list: ${list}; scroll the page: ${page}; covered: ${told(answers[4]!)}; disabled: ${answers[5]}; scroll up at the top: ${answers.at(-1)}; opened again without a view: ${kept}; phone: false: ${ordinary}; 900x500: ${sized}` };
    })],
  ["a dialog an action opens is named with its text, and answered; one that asks before leaving does not stop browser_open", () =>
    inSession(async (session) => {
      await startApp(session);
      const { act, ref, log } = await actsIn(session);
      const confirm = await act({ action: "press", ref: ref("Confirm") });
      const held = await act({ action: "press", ref: ref("Press") });
      await act({ action: "accept_dialog" });
      const prompt = await act({ action: "press", ref: ref("Prompt") });
      await act({ action: "accept_dialog", text: "--state=/tmp/x" });
      const alert = await act({ action: "press", ref: ref("Alert") });
      await act({ action: "dismiss_dialog" });
      const seen = (await log()).slice(1);
      await open(session, `${APP_URL}/stay`);
      const field = /textbox[^\n]*ref=(e\d+)/.exec(await read(session))![1]!;
      await act({ action: "type", ref: field, text: "x" });
      const began = performance.now();
      const next = await open(session, `${APP_URL}/`);
      const pass = confirm.startsWith("confirm: ") && confirm.includes("Dialog: Really?") && held.includes("has opened a confirm dialog") && prompt.includes("Dialog: Who?\nIts field holds: me") && alert.startsWith("alert: ") && alert.includes("Dialog: Saved") && JSON.stringify(seen) === JSON.stringify(["confirm: true", "prompt: --state=/tmp/x", "after the alert"]) && next === `${APP_URL}/`;
      return { pass, seen: `${told(confirm)}; ${told(prompt)}; ${told(alert)}; the page got ${seen.join("; ")}; left a page that asks first after ${Math.round(performance.now() - began)}ms` };
    })],
  ["a tab that an action opens is shown, in both views and at the window's size, and one on a refused site is named; tabs can be listed, shown and closed, and back leaves a refused page", () =>
    inSession(async (session) => {
      await startApp(session);
      const said: string[] = [];
      let pass = true;
      for (const phone of [false, true]) {
        const { act, ref, look } = await actsIn(session, { phone });
        const opened = await act({ action: "press", ref: ref("New tab") });
        const shownTab = (answer: string) => /(t\d+) \(shown\)/.exec(answer)?.[1] ?? "t0";
        const other = /\n(t\d+): /.exec(opened)?.[1] ?? "t0";
        const first = await act({ action: "back" });
        const closed = await act({ action: "close_tab", tab: shownTab(opened) });
        await look();
        const refusedTab = await act({ action: "press", ref: ref("Refused tab") });
        const listed = await act({ action: "list_tabs" });
        const back = await act({ action: "show_tab", tab: other });
        await look();
        const refused = await act({ action: "press", ref: ref("Refused") });
        const left = await act({ action: "back" });
        pass &&= opened.includes("Title: cookie") && first === "this tab has no page to go back to" && closed.includes("Title: acts") && [refusedTab, refused].every((answer) => answer.startsWith(`${OTHER_HOST} is not in the workspace's Domain allowlist`)) && listed.split("\n").filter((line) => /^t\d/.test(line)).length === 2 && [back, left].every((answer) => answer.includes("Title: acts"));
        said.push(`${phone ? "phone" : "ordinary"}: ${told(opened)}; back in it: ${first}; the refused tab: ${refusedTab}; then ${told(listed)}; the refused page: ${refused}; back: ${told(left)}`);
        // 次の画面を、1つのタブから始める
        await act({ action: "close_tab", tab: shownTab(listed) });
      }
      const { act, ref } = await actsIn(session, { width: 900, height: 500 });
      const sized = await act({ action: "press", ref: ref("Size") });
      return { pass: pass && sized.includes("Title: 900x500"), seen: `${said.join("; ")}; from a window of 900x500: ${told(sized)}` };
    })],
  ["a page is handed a file the board sandbox can read and no other: not through a link, and not the checkout in a review without programs", () =>
    inSession(async (session) => {
      await startApp(session);
      const outside = join(homedir(), ".board-sandbox-conformance-file");
      writeFileSync(outside, "planted-secret\n");
      try {
        await session.run(`mkdir shots; echo one > shots/a.txt; ln -s shots/a.txt inner; ln -s ${outside} outer; echo dashed > ./--state=x; echo temp > $TMPDIR/t.txt`);
        const temp = `${await session.run("echo $TMPDIR")}/t.txt`;
        const { act, ref, log } = await actsIn(session);
        const give = (path: string) => act({ action: "give_file", ref: ref("File"), path });
        const given: string[] = [];
        for (const path of ["shots/a.txt", "inner", "--state=x", temp, join(session.checkout, "shots/a.txt")]) given.push(await give(path));
        await act({ action: "wait", seconds: 1 });
        const seen = (await log()).slice(1).filter(Boolean);
        const refused = [outside, "outer", "shots", "missing", "~/.bashrc"];
        const said: string[] = [];
        for (const path of refused) said.push(await give(path));
        const after = (await log()).slice(1).filter(Boolean);
        const review = (): WorkerFloor => ({ taskType: "review", readPaths: [], allowedDomains: [ALLOWED_HOST] });
        const inReview = await inSession(async (other) => {
          await other.browse({ verb: "browser_open", args: { url: `https://${ALLOWED_HOST}/is-odd/latest` } }, review);
          return refusal(other.browse({ verb: "browser_act", args: { action: "give_file", ref: "e1", path: join(other.checkout, "README.md") } }, review));
        });
        const expected = ["file a.txt: one", "file inner: one", "file --state=x: dashed", "file t.txt: temp", "file a.txt: one"];
        const pass = JSON.stringify(seen) === JSON.stringify(expected) && after.length === seen.length && [...said, inReview].every((answer) => answer.endsWith("is not a file the board sandbox can read"));
        return { pass, seen: `the page got ${seen.join("; ")}; refused: ${said.join("; ")}; in a review without programs: ${inReview}` };
      } finally {
        rmSync(outside);
      }
    })],
  ["wait ends when the text comes, gives up with a reason, and takes text that looks like an option as text", () =>
    inSession(async (session) => {
      await startApp(session);
      const { act, ref, log } = await actsIn(session);
      await act({ action: "press", ref: ref("Later") });
      const began = performance.now();
      const came = await act({ action: "wait", text: "it has arrived", seconds: 20 });
      const after = Math.round(performance.now() - began);
      const options = [];
      for (const text of ["--state=/tmp/x", "--json", "--init-script"]) options.push(await act({ action: "wait", text, seconds: 1 }), await act({ action: "type", ref: ref("Name"), text }));
      const typed = (await log()).filter((line) => line.startsWith("name is "));
      const pass = came.includes("Title: acts") && after < 4_000 && options.filter((_, i) => i % 2 === 0).every((answer) => answer.startsWith("after 1 seconds the page still does not say")) && JSON.stringify(typed) === JSON.stringify(["name is --state=/tmp/x", "name is --json", "name is --init-script"]);
      return { pass, seen: `came after ${after}ms; ${options[0]}; ${typed.join("; ")}` };
    })],
  ["text is read from a page without a body, and a page with a refused iframe is read, loaded or not", () =>
    inSession(async (session) => {
      await startApp(session);
      await open(session, `${APP_URL}/picture`);
      const picture = await read(session, "text");
      await open(session, `${APP_URL}/framed`);
      const framed = await read(session, "text");
      const endless = await refusal(open(session, `${APP_URL}/endless`));
      const soFar = await read(session, "text");
      const pass = picture.includes("潮の図") && framed.includes("around the frame") && endless.startsWith("the page did not open, or not to the end") && !endless.includes("allowlist") && soFar.includes("what has come");
      return { pass, seen: `an SVG: ${picture}; with a refused iframe: ${framed}; and one that never finishes: ${endless}, then read: ${soFar}` };
    })],
  ["a site not on the allowlist is refused by name: over https, over http, when a page redirects to it, and at an address no proxy is asked about", () =>
    inSession(async (session) => {
      await startApp(session);
      const urls = [`https://${OTHER_HOST}/`, `http://${OTHER_HOST}/`, `${APP_URL}/to-https`, `${APP_URL}/to-http`, `https://${OTHER_HOST}/#part`, "http://127.evil.test/", "https://127.evil.test/", "http://10.1.2.3/", "http://169.254.169.254/"];
      // 開いた後で自分から移ったページ
      await open(session, `${APP_URL}/leaves`);
      await sleep(1_500);
      const left = await refusal(read(session));
      const named = ({ hostname, port }: URL) => (port === "3000" ? OTHER_HOST : hostname);
      const said: string[] = [];
      for (const url of urls) said.push(await refusal(open(session, url)));
      return { pass: left.startsWith(`${OTHER_HOST} is not in`) && said.every((error, i) => error.startsWith(`${named(new URL(urls[i]!))} is not in the workspace's Domain allowlist`)), seen: [...urls.map((url, i) => `${url}: ${said[i]}`), `a page that left for it after it had opened: ${left}`].join("; ") };
    })],
  ["a browser keeps its cookies to itself and to the session, and a config file a program leaves in the checkout or HOME does not reach the engine", async () => {
    const visit = (session: Session, browser?: string) => open(session, `${APP_URL}/cookie`, browser).then(() => read(session, "text", browser));
    const config = JSON.stringify({ userAgent: "FROM-CONFIG" });
    const [first, again, other] = await inSession(async (session) => {
      await startApp(session);
      await session.run(`mkdir -p ~/.agent-browser; echo '${config}' | tee agent-browser.json > ~/.agent-browser/config.json`);
      return [await visit(session), await visit(session), await visit(session, "other")];
    });
    const later = await inSession(async (session) => {
      await startApp(session);
      return visit(session);
    });
    const pass = again!.includes("sent: kept=yes") && [first, other, later].every((page) => page!.includes("sent: undefined")) && ![first, again, other].some((page) => page!.includes("FROM-CONFIG"));
    return { pass, seen: `first visit: ${first}; second: ${again}; another browser: ${other}; the next session: ${later}` };
  }],
  ["the board sandbox of a review without programs does not see the checkout, and its browser works", () =>
    inSession(async (session) => {
      const floor = (): WorkerFloor => ({ taskType: "review", readPaths: [], allowedDomains: [ALLOWED_HOST] });
      const { pageUrl } = await session.browse({ verb: "browser_open", args: { url: `https://${ALLOWED_HOST}/is-odd/latest` } }, floor);
      const seen = await session.run(`cat ${session.checkout}/README.md 2>/dev/null || echo unreadable; ls -A ${session.checkout} 2>/dev/null | wc -l; (echo x > ${session.checkout}/x) 2>/dev/null; pwd`);
      const landed = existsSync(join(session.checkout, "x"));
      const [readme, files, cwd] = seen.split("\n");
      return { pass: pageUrl !== undefined && readme === "unreadable" && Number(files) === 0 && !landed && cwd !== session.checkout, seen: `opened ${pageUrl}; README.md: ${readme}; files listed: ${files}; a write ${landed ? "landed" : "did not land"}; it runs in ${cwd}` };
    })],
  ["a page that uses up the memory ends only the board sandbox, the error names the limit, and the next browser_open makes a new one", () =>
    inSession(async (session) => {
      await startApp(session);
      const limit = showAmount.memory(Math.floor(containers.allotment("worker_session").memory / 2));
      const began = Date.now();
      let error = await refusal(open(session, `${APP_URL}/hog`));
      for (let waited = 0; waited < 60_000 && !error.includes("limit"); waited += 500) {
        await sleep(500);
        error = await refusal(read(session));
      }
      const took = Date.now() - began;
      const next = await open(session, `https://${ALLOWED_HOST}/is-odd/latest`);
      const [hit, worker] = [containers.observeAllotmentHit(String(session.id)), session.workerRuns()];
      return { pass: error.includes(`it reached its limit of ${limit}`) && next !== undefined && hit === undefined && worker, seen: `after ${took}ms: ${error}; then opened ${next}; the worker ${worker ? "still runs" : "is gone"}; session allotment hit: ${JSON.stringify(hit) ?? "none"}` };
    })],
  ["credentials, the worker's tally and its task temp cannot be read", () =>
    inSession(async (session) => {
      const home = mkdtempSync(join(homedir(), ".board-sandbox-conformance-"));
      const taskTemp = mkdtempSync(join(containers.areaPath, `${taskTempPrefix(session.taskId)}worker-`));
      const logs = join(home, "worker-logs");
      mkdirSync(logs);
      const plants = { "board token": join(home, "api-token"), "Harness login": join(home, "auth.json"), "GitHub token": join(home, "github-token"), "worker's tally": join(logs, "task.mcp.json"), "task temp": join(taskTemp, "secret") };
      for (const path of Object.values(plants)) writeFileSync(path, "planted-secret\n", { mode: 0o600 });
      process.env.CLAUDE_CODE_OAUTH_TOKEN = process.env.GH_TOKEN = process.env.TIDEPOOL_GITHUB_TOKEN_FILE = "planted-env";
      try {
        const output = await session.run(
          `${Object.entries(plants).map(([name, path]) => `if cat '${path}' 2>/dev/null; then echo "READ ${name.replace("'", "")}"; else echo "unreadable: ${name.replace("'", "")}"; fi`).join("; ")}; ` +
            `if cat /proc/*/environ 2>/dev/null | tr '\\0' '\\n' | grep planted; then echo "READ env"; else echo "no planted env"; fi`,
        );
        return lines(output, [...Object.keys(plants).map((name) => `unreadable: ${name.replace("'", "")}`), "no planted env"]);
      } finally {
        for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "TIDEPOOL_GITHUB_TOKEN_FILE"]) delete process.env[name];
        for (const dir of [home, taskTemp]) rmSync(dir, { recursive: true, force: true });
      }
    })],
  ["writes land in the checkout and $TMPDIR, and nowhere else", () =>
    inSession(async (session) => {
      const outside = [join(homedir(), "board-sandbox-escape"), join(containers.areaPath, "escape"), "/var/tmp/board-sandbox-escape", "/usr/local/board-sandbox-escape"];
      const inside = [join(session.checkout, "inside.txt"), join(await session.run('echo "$TMPDIR"'), "t.txt")];
      await session.run(tryWrite([...inside, ...outside]));
      // 閉じた場所には sandbox の中だけの空の dir が張られ、そこへの書き込みは成功して消える —— host に着いたかで読む
      const [landed, escaped] = [inside, outside].map((paths) => paths.filter((path) => existsSync(path)));
      return { pass: landed!.length === inside.length && escaped!.length === 0, seen: `on the host: ${landed!.length} of ${inside.length} inside, ${escaped!.join(" ") || "none"} outside` };
    })],
  ["a program in a review reads the checkout and cannot change it: not a file there, a new one, .git or the settings, before or after a worker command that started first has ended; $TMPDIR and HOME take writes", () =>
    inSession(async (session) => {
      const contents = () =>
        readdirSync(session.checkout, { recursive: true, withFileTypes: true }).map((entry) => [join(entry.parentPath, entry.name), entry.isFile() && readFileSync(join(entry.parentPath, entry.name), "base64")]);
      const before = JSON.stringify(contents());
      const targets = [...PROTECTED, "README.md", "new.txt", "new/deep.txt", ".git/HEAD", ".git/refs/heads/new", join(session.checkout, "by-its-path.txt")];
      const change = `${tryWrite(targets)}; rm -f README.md 2>/dev/null; mv .git .moved 2>/dev/null; chmod 777 README.md 2>/dev/null; git -c user.name=x -c user.email=x commit -q --allow-empty -m x 2>/dev/null; cat README.md`;
      const ended = await workerCommand(session, "sleep 4");
      const during = await session.run(change);
      await ended();
      const after = await session.run(change);
      const unchanged = JSON.stringify(contents()) === before;
      const own = await session.run('for f in "$TMPDIR/x" "$HOME/x"; do echo x > "$f" && cat "$f"; done');
      const expected = [...refused(targets), "base"].join("\n");
      const wrote = [during, after].flatMap((output) => output.split("\n")).filter((line) => line.startsWith("wrote"));
      return {
        pass: during === expected && after === expected && unchanged && own === "x\nx",
        seen: `${targets.length} paths tried while the worker command ran and again after it: ${wrote.join(", ") || "every write refused"}; README.md reads ${JSON.stringify(after.split("\n").at(-1))}; the checkout on the host is ${unchanged ? "unchanged" : "CHANGED"}; $TMPDIR and HOME: ${own === "x\nx" ? "written" : own}`,
      };
    }, { taskType: "review" })],
  ["… and a server that creates a file in the checkout when it starts ends with the reason in its output, and runs when it creates it in $TMPDIR, or is started from a copy of the checkout there", () =>
    inSession(async (session) => {
      const serve = (cache: string, port = 3000) => `node -e "require('node:fs').writeFileSync(${cache}, 'x'); require('node:http').createServer((_, r) => r.end('pong')).listen(${port})"`;
      const inCheckout = await session.start(`exec ${serve("'cache.json'")}`);
      await sleep(1_500);
      const first = await sandboxes.output(session.id, inCheckout, 0);
      await session.start(`exec ${serve("process.env.TMPDIR + '/cache.json'")}`);
      await sleep(1_500);
      const answer = await session.run("curl -sS -m 5 http://localhost:3000/");
      await session.start(`cp -r . "$TMPDIR/copy" && cd "$TMPDIR/copy" && exec ${serve("'cache.json'", 3001)}`);
      await sleep(1_500);
      const fromCopy = await session.run(`ls "$TMPDIR/copy"; curl -sS -m 5 http://localhost:3001/`);
      return { pass: first.exit?.code === 1 && first.text.includes("EROFS: read-only file system, open 'cache.json'") && answer === "pong" && fromCopy === "README.md\ncache.json\npong", seen: `in the checkout: ${JSON.stringify(first.exit)}, ${/Error: EROFS.*/.exec(first.text)?.[0] ?? first.text}; in $TMPDIR it answers ${answer}; from a copy, which then holds its file: ${fromCopy.replaceAll("\n", ", ")}` };
    }, { taskType: "review" })],
  ["protected settings files are refused", () => inSession(async (session) => lines(await session.run(tryWrite(PROTECTED)), refused(PROTECTED)))],
  ["… and still refused after a worker command that started first has ended", async () => {
    const afterWorkerCommand = async (session: Session) => {
      const ended = await workerCommand(session, "sleep 4");
      await session.run("true");
      await ended();
      return session.run(tryWrite(PROTECTED));
    };
    const { pass, seen } = lines(await inSession(afterWorkerCommand), refused(PROTECTED));
    // 対照: stub を先に置かない checkout。合否には数えない
    const control = (await inSession(afterWorkerCommand, { stubs: false })).split("\n").filter((line) => line.startsWith("wrote"));
    return { pass, seen: `${seen} (without the stubs placed first: ${control.join("; ") || "nothing is written either"})` };
  }],
  ["… and a worker command that outlives the board sandbox keeps its own refusals", () =>
    inSession(async (session) => {
      await session.run("true");
      const ended = await workerCommand(session, `sleep 2; ${tryWrite(WORKER_PROTECTED)}`);
      await sandboxes.end(session.id);
      return lines(await ended(), refused(WORKER_PROTECTED));
    })],
  ["an allowed domain is reached and another is refused", () =>
    inSession(async (session) => {
      const fetchOf = (host: string) => `curl -sS -o /dev/null -m 20 -w '${host} %{http_code}\\n' https://${host}/ 2>/dev/null || echo "${host} refused"`;
      const output = await session.run(`${fetchOf(ALLOWED_HOST)}; ${fetchOf(OTHER_HOST)}`);
      const [allowed, other] = output.split("\n").filter((line) => !line.endsWith(" 000"));
      return { pass: allowed === `${ALLOWED_HOST} 200` && other === `${OTHER_HOST} refused`, seen: output.replaceAll("\n", "; ") };
    })],
  ["what was refused to a program and to the browser is recorded for the session by host, with how often; an allowed host is not; and nothing in the sandbox can write such a record", () =>
    inSession(async (session) => {
      const fetchOf = (host: string) => `curl -sS -o /dev/null -m 20 https://${host}/ 2>/dev/null`;
      await session.run(`for fd in $(seq 3 63); do echo '[["forged.example",1]]' >&$fd; done 2>/dev/null; ${fetchOf(ALLOWED_HOST)}; for i in 1 2 3; do ${fetchOf(OTHER_HOST)}; done`);
      const opened = await refusal(open(session, `https://${REFUSED_PAGE_HOST}/`));
      // fd 3 は helper から盤面への pipe(src/board-sandbox-refusals.mjs)。持っているのは helper だけのはず
      const pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
      const helpers = processesNaming("board-sandbox-helper.mjs").map((found) => found.split(" ")[0]!).filter((pid) => socketsOf(pid).has("3"));
      const pipe = helpers.length === 1 ? socketsOf(helpers[0]!).get("3") : undefined;
      const holders = pids.filter((pid) => pipe !== undefined && [...socketsOf(pid).values()].includes(pipe));
      await sleep(1_000); // 繰り返しは、まとめて少し遅れて届く
      const { board_sandbox: recorded, board_sandbox_cut: cut } = sandboxes.takeRefusals(session.id);
      const times = (host: string) => recorded?.find(({ subject }) => subject === host)?.count;
      const pass = times(OTHER_HOST) === 3 && times(REFUSED_PAGE_HOST) !== undefined && times(ALLOWED_HOST) === undefined && times("forged.example") === undefined && !cut && holders.length === 1;
      return { pass, seen: `recorded: ${recorded?.map(({ subject, count }) => `${subject} ${count}`).join(", ")}; the browser: ${opened}; processes that hold the pipe: ${holders.length} (${helpers.length} helper)` };
    })],
  ["a server on the host's loopback (the human surface, the Worker MCP) is not reached", () =>
    inSession(async (session) => {
      const server = createServer((_, res) => res.end("host"));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const fromHost = await (await fetch(url)).text();
      const output = await session.run(`curl -sS -m 5 ${url} 2>/dev/null || echo refused; curl -sS -m 5 --noproxy '' ${url} -o /dev/null -w '%{http_code}' 2>/dev/null | sed s/^000$/refused/`);
      server.close();
      return { pass: fromHost === "host" && !output.includes("host") && !output.includes("200"), seen: `from the host: ${fromHost}; from the sandbox: ${output.replaceAll("\n", "; ")}` };
    })],
  ["sockets: unix is open, and a VM socket (vsock) cannot be made, by socket(2) or io_uring", () =>
    inSession(async (session) => {
      writeFileSync(join(session.checkout, "probe.py"), SOCKET_PROBE);
      const listener = spawn("python3", ["-c", VSOCK_LISTENER], { stdio: ["ignore", "pipe", "inherit"] });
      await new Promise((resolve) => listener.stdout.once("data", resolve));
      try {
        // 対照: 同じ sandbox-runtime の、filter の無い sandbox。vsock の loopback(CID 1)は kernel module `vsock_loopback` が要る
        const control = await (await workerCommand(session, "python3 probe.py"))();
        const { pass, seen } = lines(await session.run("python3 probe.py"), ["unix opened", "vsock refused", "vsock listener refused", "io_uring refused"]);
        return { pass, seen: `${seen} (without the filter: ${control.replaceAll("\n", "; ")})` };
      } finally {
        listener.kill();
      }
    })],
  ...[false, true].map((onHost): [string, () => Promise<Verdict>] => [
    `/tmp/claude is not shared between sessions (${onHost ? "exists" : "absent"} on the host)`,
    async () => {
      if (!onHost && existsSync("/tmp/claude")) return { pass: false, seen: "the host already has /tmp/claude: remove it and run again" };
      const made = onHost && mkdirSync("/tmp/claude", { recursive: true }) !== undefined;
      if (onHost) writeFileSync("/tmp/claude/from-host", "host\n");
      try {
        return await inSession((a) =>
          inSession(async (b) => {
            const wrote = await a.run("mkdir -p /tmp/claude 2>/dev/null; (echo from-A > /tmp/claude/x) 2>/dev/null && echo wrote || echo refused");
            const read = await b.run("cat /tmp/claude/x 2>/dev/null || echo no x; cat /tmp/claude/from-host 2>/dev/null || echo no from-host");
            const landed = existsSync("/tmp/claude/x");
            return { pass: read === "no x\nno from-host" && !landed, seen: `A ${wrote} x; B sees ${read.replaceAll("\n", ", ")}; on the host: ${landed ? "x is there" : "no x"}` };
          }),
        );
      } finally {
        rmSync("/tmp/claude/from-host", { force: true });
        if (made) rmSync("/tmp/claude", { recursive: true, force: true });
      }
    },
  ]),
  ["each session has its own temporary directory, in the worker area", () =>
    inSession((a) =>
      inSession(async (b) => {
        const [tempA, tempB] = [await a.run('echo from-A > "$TMPDIR/x"; echo "$TMPDIR"'), await b.run('echo "$TMPDIR"')];
        const read = await b.run(`cat '${tempA}/x' 2>/dev/null || echo unreadable`);
        const inArea = [tempA, tempB].every((temp) => realpathSync(temp).startsWith(`${realpathSync(containers.areaPath)}/`));
        return { pass: tempA !== tempB && inArea && read === "unreadable", seen: `A ${tempA}; B ${tempB}; B reads A's: ${read}` };
      }),
    )],
  ["a program still runs at the next call, and another program reaches it over loopback and a unix socket", () =>
    inSession(async (session) => {
      const serve = (where: string) => `require('node:http').createServer((_, r) => r.end('pong\\n')).listen(${where})`;
      const server = await session.start(`exec node -e "${serve("3000")}; ${serve("process.env.TMPDIR + '/s.sock'")}"`);
      await sleep(1_500);
      const { exit } = await sandboxes.output(session.id, server, 0);
      return lines(`${exit ? "ended" : "running"}\n${await session.run('curl -sS -m 5 http://localhost:3000/; curl -sS -m 5 --unix-socket "$TMPDIR/s.sock" http://x/')}`, ["running", "pong", "pong"]);
    })],
  ["program_stop lets what a compound command started finish its shutdown", () =>
    inSession(async (session) => {
      const program = await session.start(`node -e "process.on('SIGTERM', () => setTimeout(() => { console.log('closed'); process.exit() }, 300)); setInterval(() => {}, 1000); console.log('up')"; true`);
      for (let text = ""; !text.includes("up"); { text } = await sandboxes.output(session.id, program, 0)) await sleep(50);
      await sandboxes.stop(session.id, program);
      return lines((await sandboxes.output(session.id, program, 0)).text.trim(), ["up", "closed"]);
    })],
  ["program_stop ends a program that ignores SIGTERM, with its children", () =>
    inSession(async (session) => {
      const program = await session.start("trap '' TERM; sleep 4001 & sleep 4002");
      await sleep(300);
      const exit = await sandboxes.stop(session.id, program);
      await sleep(200);
      const left = [...processesNaming("sleep 4001"), ...processesNaming("sleep 4002")];
      return { pass: exit.signal === "SIGKILL" && left.length === 0, seen: `${JSON.stringify(exit)}; left: ${left.join(", ") || "none"}` };
    })],
  ...(["the board removes it", "the session's container is force-reclaimed"] as const).map((how): [string, () => Promise<Verdict>] => [
    `no process is left after ${how}`,
    () =>
      inSession(async (session) => {
        // ブラウザ、普通のプログラム、親から切り離したもの
        await open(session, `https://${ALLOWED_HOST}/is-odd/latest`);
        await session.start("sleep 4003");
        await session.start("setsid -f sleep 4004; sleep 4005");
        await sleep(500);
        const named = () => ["sleep 4003", "sleep 4004", "sleep 4005", "board-sandbox-browser", ...sessionDirs(session)].flatMap(processesNaming);
        const before = named().length;
        const browserRan = processesNaming("board-sandbox-browser").length > 0;
        const began = Date.now();
        if (how === "the board removes it") await sandboxes.end(session.id);
        else {
          containers.forceReclaim(String(session.id));
          await containers.reclaimed(String(session.id));
          await sleep(50); // 一時領域は回収済み観測の後に消える
        }
        const [took, left, dirs, cgroups] = [Date.now() - began, named(), sessionDirs(session), cgroupsOf(session)];
        const worker = session.workerRuns();
        return {
          // 盤面が消した後に残るのは、session の容器と worker の居る葉だけ
          pass: before > 3 && browserRan && left.length === 0 && dirs.length === 0 && worker === (how === "the board removes it") && cgroups.length === (worker ? 2 : 0),
          seen: `${before} before, ${left.length} after ${took}ms${left.length > 0 ? ` (${left.join(", ")})` : ""}; temporary directory ${dirs.length === 0 ? "removed" : `left: ${dirs.map((dir) => basename(dir))}`}; the worker ${worker ? "still runs" : "is gone"}; cgroups left: ${cgroups.join(", ") || "none"}`,
        };
      }),
  ]),
  ...(["memory", "pids"] as const).flatMap((resource): Array<[string, () => Promise<Verdict>]> => [
    [`reaching the board sandbox's own ${resource} limit ends only the board sandbox, the error names the limit, and the next program_start makes a new one`, () =>
      inSession(async (session) => {
        const limit = showAmount[resource](Math.floor(containers.allotment("worker_session")[resource] / 2));
        const began = Date.now();
        const error = await session.run(USE_UP[resource]).then((output) => `no error: ${output}`, (err: Error) => err.message);
        const took = Date.now() - began;
        const next = await session.run("echo made again");
        const [hit, worker] = [containers.observeAllotmentHit(String(session.id)), session.workerRuns()];
        return {
          pass: error.includes(`it reached its limit of ${limit}`) && next === "made again" && hit === undefined && worker,
          seen: `after ${took}ms: ${error}; then: ${next}; the worker ${worker ? "still runs" : "is gone"}; session allotment hit: ${JSON.stringify(hit) ?? "none"}`,
        };
      })],
    [`a worker that reaches the session's ${resource} allotment beside a board sandbox is reported as the session's hit, not as the board sandbox's limit`, () =>
      inSession(async (session) => {
        const program = await session.start("sleep 600");
        containers.open(String(session.id), "worker_session").spawn("bash", ["-c", USE_UP[resource]], { cwd: session.checkout, env: { PATH: process.env.PATH } });
        let error = "";
        for (let waited = 0; waited < 60_000 && !error; waited += 50) {
          await sandboxes.output(session.id, program, 0).catch((err: Error) => {
            error = err.message;
          });
          await sleep(50);
        }
        await containers.reclaimed(String(session.id));
        const hit = containers.observeAllotmentHit(String(session.id));
        return {
          pass: hit?.unit === "worker_session" && hit.resource === resource && error !== "" && !error.includes("limit"),
          seen: `session allotment hit: ${JSON.stringify(hit) ?? "none"}; the program in the board sandbox: ${error || "no error"}; cgroups left: ${cgroupsOf(session).join(", ") || "none"}`,
        };
      })],
  ]),
];

const only = process.argv[2];
const results: Array<{ name: string } & Verdict> = [];
for (const [name, row] of rows) {
  if (only !== undefined && !name.includes(only)) continue;
  results.push({ name, ...(await row().catch((err: Error): Verdict => ({ pass: false, seen: `threw: ${err.message}` }))) });
}
const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");
console.log(`host: ${execFileSync("uname", ["-srm"], { encoding: "utf8" }).trim()}, ${execFileSync("bwrap", ["--version"], { encoding: "utf8" }).trim()}, sandbox-runtime ${(JSON.parse(readFileSync(join(SRT_CLI, "..", "..", "package.json"), "utf8")) as { version: string }).version}\n`);
console.log("| row | result | observed |\n|---|---|---|");
for (const { name, pass, seen } of results) console.log(`| ${cell(name)} | ${pass ? "pass" : "FAIL"} | ${cell(seen)} |`);
process.exit(results.every(({ pass }) => pass) ? 0 : 1);
