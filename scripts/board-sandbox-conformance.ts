/** 盤面の sandbox(ADR 0556)の実機の検査。本物の容器の中に本物の盤面の sandbox を、盤面と同じ口(`BoardSandboxes`)で作り、行ごとの合否を Markdown の
 *  表で出す。CI は本物を動かさない。sandbox-runtime・ブラウザ・engine の版を上げる時と、盤面の sandbox に手を入れた時に Lima VM で走らせる。不合格があれば exit 1。
 *
 *  秘密は読まない: 資格情報の行は、盤面・Harness・GitHub の資格情報と worker の合札と task temp の代わりの偽物を、本物と同じ種類の場所に置いて読ませる。
 *
 *  使い方: systemd-run --user --scope -p Delegate=yes -- node --import tsx scripts/board-sandbox-conformance.ts */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
import { containerRuntimeFor } from "../src/cgroup-container.js";
import { SystemClock } from "../src/clock.js";
import { ProcessContainers } from "../src/process-container.js";
import { floorRange, SANDBOX_STUB_DIRS, SANDBOX_STUB_PATHS } from "../src/sandbox.js";
import { taskTempPrefix } from "../src/session-close.js";
import { placeSandboxStubs } from "../src/workspace.js";
import { conformanceWorkerArea, plainGit, plantCheckout } from "./conformance-plants.js";

const ALLOWED_HOST = "registry.npmjs.org";
const OTHER_HOST = "example.com";
const SRT_CLI = join(import.meta.dirname, "..", "node_modules", "@anthropic-ai", "sandbox-runtime", "dist", "cli.js");

const containers = new ProcessContainers(containerRuntimeFor(platform, "conformance"), conformanceWorkerArea);
const preflight = containers.preflight();
if (!preflight.available) {
  console.error(preflight.reason);
  process.exit(1);
}
const sandboxes = new BoardSandboxes(sandboxRuntimeBoardSandbox, containers, new SystemClock());

let lastSession = 0;
/** worker session 1つの代わり: checkout と、容器の中で走り続ける worker の代わりの process。checkout は盤面と同じ番地に置き、`stubs` なら許可を持つ
 *  session と同じく stub を先に置く。 */
function openSession(stubs: boolean) {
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
  const floor = (): WorkerFloor => ({ taskType: "work", checkout, readPaths: [], allowedDomains: [ALLOWED_HOST] });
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
  const close = async () => {
    containers.forceReclaim(String(id));
    await containers.reclaimed(String(id));
    planted.remove();
  };
  return { id, taskId, checkout, floor, start, run, close, workerRuns: () => workerRuns };
}
type Session = ReturnType<typeof openSession>;

async function inSession<T>(use: (session: Session) => Promise<T>, stubs = true): Promise<T> {
  const session = openSession(stubs);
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

/** 盤面の面の代わりの server 2つと、盤面の資格情報の代わりの file を置いて、盤面自身の検査を本物の口で走らせる。`widen` は、作る前に1つだけ開ける。 */
async function boardCheck({ widen = (spec) => spec, allowed = [ALLOWED_HOST], address = "127.0.0.1" }: Partial<(typeof CHECKED)[number]> = {}) {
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
      make: (container, spec) => sandboxRuntimeBoardSandbox(container, widen(spec)),
      containers,
      clock: new SystemClock(),
      watchReclaim: () => {},
      credentialFiles: { "a planted token": token },
      surfaces: { "human surface": human!, "Worker MCP": mcp! },
      allowedDomains: allowed,
    };
    const checked = await checkBoardSandbox(input);
    return { said: checked.available ? "closed" : checked.reason, ms: Math.round(performance.now() - began) };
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
      return { pass: closed.said === "closed" && opened.said === `the board sandbox is not closed: ${open.says}`, seen: `as made: ${closed.said}, after ${closed.ms}ms; opened: ${opened.said}, after ${opened.ms}ms` };
    },
  ]),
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
    const control = (await inSession(afterWorkerCommand, false)).split("\n").filter((line) => line.startsWith("wrote"));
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
        // 普通のプログラムと、親から切り離したもの
        await session.start("sleep 4003");
        await session.start("setsid -f sleep 4004; sleep 4005");
        await sleep(500);
        const named = () => ["sleep 4003", "sleep 4004", "sleep 4005", ...sessionDirs(session)].flatMap(processesNaming);
        const before = named().length;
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
          pass: before > 3 && left.length === 0 && dirs.length === 0 && worker === (how === "the board removes it") && cgroups.length === (worker ? 2 : 0),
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
