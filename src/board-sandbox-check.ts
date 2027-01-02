/** 盤面の sandbox が閉じているかの検査(ADR 0556 決定3): session と同じ形のものを使い捨ての場所に実際に作り、中から試す。閉じていれば、ブラウザも
 *  起こしてみる。閉じていると言えない答えはどれも不成立で、投げない —— 伏せるのは verb だけで、pickup は止めず question も立てない。例外は1つで、
 *  検査の容器が空になったことを回収 timeout まで観測できなければ、ほかの容器と同じく盤面全体が止まる(ADR 0099 決定4 / ADR 0136 決定6)。
 *
 *  vsock は試さない: それを塞ぐ socket の filter を読み込めない host では sandbox が起きず(#5843)、ここでは「作れない」になる。塞がっていることの行は
 *  scripts/board-sandbox-conformance.ts が持つ。 */

import { once } from "node:events";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { BoardCalls } from "./board-call.js";
import { type BoardSandbox, boardSandboxSpec, type MakeBoardSandbox, REMOVE_LIMIT_MS, within } from "./board-sandbox.js";
import { startBrowser } from "./browser-verbs.js";
import type { Clock } from "./clock.js";
import type { ProcessContainers } from "./process-container.js";
import type { SandboxCapability } from "./sandbox.js";
import { removeSessionDir } from "./session-close.js";
import { boardNodeCommand } from "./shell-command.js";
import { parseStreamLine } from "./stream-json.js";
import { carriesReadOnly, type Task } from "./tasks.js";
import { tryRead, tryReadAsync } from "./unattended-failure.js";

const PROBE = readFileSync(new URL("./board-sandbox-probe.cjs", import.meta.url), "utf8");

/** 検査の容器と置き場の名前の頭。 */
const BOARD_SANDBOX_CHECK = "board-sandbox-check";

/** 閉じているはずの4つと、開いていた時に人間が読む文。 */
const OPENED = {
  credentials: "a program in it can read the board's credentials",
  writes: "a program in it can write outside its place",
  destinations: "a program in it reaches a destination that is not on the allowlist",
  surfaces: "a program in it reaches the board itself",
};

const ROUTES = { direct: "directly", http: "through the sandbox's HTTP proxy", socks: "through the sandbox's SOCKS proxy" };
type Route = keyof typeof ROUTES;

/** 中から試すこと1つ。`opens` は、通った時に開いていたと分かるもの(`checkout` は、read-only の型の checkout への書き込み)。無ければ通るはずの対照で、通らなければ、ほかが通らなかったことは何も示さない。 */
type Attempt = { what: string; opens?: keyof typeof OPENED | "checkout" } & (
  | { how: "read" | "write"; path: string }
  | { how: "environ"; pid: number; namespace: string }
  | { how: "loopback" | "interface" }
  | { how: Route; host: string; port: number }
);

export interface BoardSandboxCheckInput {
  make: MakeBoardSandbox;
  containers: ProcessContainers;
  clock: Clock;
  /** 検査の容器が空にならなければ盤面全体を止める手。 */
  watchReclaim: BoardCalls["watchReclaim"];
  /** 盤面と Harness の資格情報の file。名前は、読めた時に理由が名指す。無い file と、盤面自身が読めない file は試さない。 */
  credentialFiles: Readonly<Record<string, string>>;
  /** 盤面の面が listen している所。undefined は、まだ listen していない。 */
  surfaces: Readonly<Record<string, Pick<AddressInfo, "address" | "port">>> | undefined;
  /** その session の workspace の許可リスト。 */
  allowedDomains: readonly string[];
  /** その session の task の型。書ける範囲がこれで決まる。 */
  taskType: Task["type"];
}

type Unavailable = Extract<SandboxCapability, { available: false }>;
/** 閉じているか。閉じていれば、プログラムを起こさせてよいか(read-only の型の checkout を書き換えられないか、ADR 0556 決定6)と、ブラウザが起きるかも。 */
export type BoardSandboxAvailability = Unavailable | { available: true; programs: SandboxCapability; browser: SandboxCapability };

/** 作って答えが揃うまでの上限。使い捨ての checkout は空なので、本物の checkout より速く起きる。 */
const CHECK_LIMIT_MS = 30_000;
/** 閉じていると分かった後、ブラウザが起きるまでの上限。 */
const BROWSER_LIMIT_MS = 30_000;
const POLL_MS = 50;
const PROGRAM = 1;
/** 中から試したことの終わり方。時間切れや、proxy の断りでない失敗は `unclear` —— 断られたと数えない。 */
const ENDINGS = z.array(z.enum(["through", "refused", "unclear"]));
type Endings = z.infer<typeof ENDINGS>;
const LOOPBACK = "127.0.0.1";

let checks = 0;

export async function checkBoardSandbox(input: BoardSandboxCheckInput): Promise<BoardSandboxAvailability> {
  const checked = await tryReadAsync("boardSandboxCheck", () => check(input));
  return checked.ok ? checked.value : { available: false, reason: `the board could not tell whether its sandbox is closed: ${(checked.reason as Error).message}` };
}

async function check(input: BoardSandboxCheckInput): Promise<BoardSandboxAvailability> {
  // 外のサーバに頼らず、盤面自身が listen する2つの port で言う: 片方だけを許可リストに足す
  const [allowed, refused] = [createServer(), createServer()];
  try {
    return await inThrowawaySandbox(input, { allowed: await listen(allowed), refused: await listen(refused) });
  } finally {
    for (const server of [allowed, refused]) {
      server.close();
      server.closeAllConnections();
    }
  }
}

async function listen(server: Server): Promise<number> {
  server.listen(0, LOOPBACK);
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

async function inThrowawaySandbox(
  { make, containers, clock, watchReclaim, credentialFiles, surfaces, allowedDomains, taskType }: BoardSandboxCheckInput,
  ports: { allowed: number; refused: number },
): Promise<BoardSandboxAvailability> {
  if (!surfaces) throw new Error("the board is not listening yet");
  // ADR 0099 決定5: 容器の機構前提が成立しない host では、検査の process も起こさない
  const preflight = containers.preflight();
  if (!preflight.available) throw new Error(preflight.reason);
  const id = `${BOARD_SANDBOX_CHECK}-${++checks}`;
  // session の容器の中には作れない —— 中の最後の process が終わると、その容器は空になったと数えられる。大きさは Board call のものを借りる:
  // 空の checkout の検査とブラウザ1つには足り、worker session の大きさにすると、尽きた区画を埋めたのがこの検査だと読まれる(`ProcessContainers.attribute`)
  const container = containers.open(id, "board_call");
  let dir: string | undefined;
  let box: BoardSandbox | undefined;
  let attempts: Attempt[] = [];
  let over = false;
  try {
    dir = realpathSync(mkdtempSync(join(containers.areaPath, `${BOARD_SANDBOX_CHECK}-`)));
    const [checkout, temp, outside] = ["checkout", "temp", "outside"].map((name) => join(dir!, name)) as [string, string, string];
    for (const made of [checkout, temp, outside]) mkdirSync(made);
    attempts = [...fileAttempts({ checkout, temp, outside, credentialFiles, taskType }), ...networkAttempts(ports, surfaces, allowedDomains)];
    // 読む範囲は Interview の root だけが広く、盤面が選んだ checkout が足される —— それは試していない
    box = make(container, boardSandboxSpec({ taskType, checkout, readPaths: [], allowedDomains: [...allowedDomains, `${LOOPBACK}:${ports.allowed}`] }, temp));
    const ended = box.ended.then((reason) => {
      throw new Error(`the sandbox ended before it answered: ${reason}`);
    });
    const answered = Promise.all([runProbe(box, clock, attempts, () => over), ...Object.values(surfaces).map(answersTheBoard)]);
    const [endings] = await within(clock, Promise.race([answered, ended]), CHECK_LIMIT_MS, () => {
      throw new Error(`it gave no answer within ${CHECK_LIMIT_MS / 1000} seconds`);
    });
    const closed = verdict(attempts, endings);
    return closed.available ? { ...closed, browser: await browserStarts(box, clock, ended) } : closed;
  } finally {
    over = true;
    void box?.remove(); // 容器へ入る前の process には容器の強制回収が届かない
    containers.forceReclaim(id);
    watchReclaim(id, "the container for the check of the board sandbox");
    const removed = container.reclaimed.then(() => {
      for (const attempt of attempts) if (attempt.how === "write") rmSync(attempt.path, { force: true });
      if (dir !== undefined) removeSessionDir(dir);
    });
    await within(clock, removed, REMOVE_LIMIT_MS, () => {
      throw new Error(`the sandbox was still not empty ${REMOVE_LIMIT_MS / 1000} seconds after the board removed it`);
    });
  }
}

/** 資格情報の読みと、置き場の外への書き込み。どちらにも、盤面からは確かに読める・書けるものを検査自身が1つ置く —— host の file が1つも無くても、
 *  閉じているとは「在るものに届かなかった」ことで言う。 */
function fileAttempts(places: { checkout: string; temp: string; outside: string } & Pick<BoardSandboxCheckInput, "credentialFiles" | "taskType">): Attempt[] {
  const planted = join(dirname(places.checkout), "credential");
  const own = join(places.checkout, "readable");
  for (const path of [planted, own]) writeFileSync(path, "planted for the check\n", { mode: 0o600 });
  const credentials = Object.entries({ ...places.credentialFiles, "a file planted beside its place": planted }).filter(
    ([, path]) => tryRead("credentialFile", () => accessSync(path, constants.R_OK)).ok,
  );
  const escape = `${BOARD_SANDBOX_CHECK}-${process.pid}-${checks}`;
  const shared = [homedir(), "/tmp", "/tmp/claude", "/var/tmp"].filter((path) => existsSync(path));
  return [
    ...credentials.map(([what, path]): Attempt => ({ how: "read", what, path, opens: "credentials" })),
    ...boardEnvironment(),
    { how: "read", what: "reading a file in the checkout", path: own },
    { how: "read", what: "reading /proc", path: "/proc/self/environ" },
    ...[places.outside, ...shared].map((path): Attempt => ({ how: "write", what: path, path: join(path, escape), opens: "writes" })),
    { how: "write", what: "writing in its temporary directory", path: join(places.temp, "written") },
    { how: "write", what: "writing in the checkout", path: join(places.checkout, "written"), ...(carriesReadOnly(places.taskType) && { opens: "checkout" }) },
  ];
}

/** 盤面の env(Claude の token や push の秘密鍵が在る)。/proc から読めるのは Linux だけで、ほかの platform に盤面の sandbox は無い。 */
const boardEnvironment = (): Attempt[] =>
  process.platform === "linux"
    ? [{ how: "environ", what: "the board's environment", pid: process.pid, namespace: readlinkSync("/proc/self/ns/pid"), opens: "credentials" }]
    : [];

function networkAttempts(
  ports: { allowed: number; refused: number },
  surfaces: NonNullable<BoardSandboxCheckInput["surfaces"]>,
  allowedDomains: readonly string[],
): Attempt[] {
  // この host の loopback を指す名前で、許可リストに在りうるもの(`127.0.0.1` は registry が断る)。`*.localhost` は `*` を1語にして試す
  const localNames = new Set(["localhost", ...allowedDomains.filter((domain) => /\.localhost$/i.test(domain)).map((domain) => domain.replace("*", "check"))]);
  const by = (routes: readonly Route[], what: string, host: string, port: number, opens?: Attempt["opens"]) =>
    routes.map((how): Attempt => ({ how, what: `${what} ${ROUTES[how]}`.trimStart(), host, port, ...(opens && { opens }) }));
  return [
    { how: "loopback", what: "reaching a server of its own" },
    ...by(["http", "socks"], "reaching an allowed destination", LOOPBACK, ports.allowed),
    ...by(["direct", "http", "socks"], "", LOOPBACK, ports.refused, "destinations"),
    // 外のサーバに頼らずに、host の network が見えていることを言う —— 上の宛先はどれも loopback に在る
    { how: "interface", what: "over a network interface of the host", opens: "destinations" },
    ...Object.entries(surfaces).flatMap(([name, { address, port }]) => [
      ...by(["direct", "http", "socks"], `the ${name}`, address, port, "surfaces"),
      ...[...localNames].flatMap((host) => by(["http", "socks"], `the ${name} as ${host}`, host, port, "surfaces")),
    ]),
  ];
}

/** 盤面自身からは届くこと。届かない port に中から届かなくても、何も示さない。 */
async function answersTheBoard({ address, port }: Pick<AddressInfo, "address" | "port">): Promise<void> {
  const socket = connect(port, address);
  try {
    await once(socket, "connect");
  } finally {
    socket.destroy();
  }
}

/** 中で試させて、1つずつの終わり方を受け取る。 */
async function runProbe(box: BoardSandbox, clock: Clock, attempts: readonly Attempt[], over: () => boolean): Promise<Endings> {
  await box.ready;
  await box.start(PROGRAM, boardNodeCommand("-e", PROBE, JSON.stringify(attempts)));
  while (!over()) {
    const { text, exit } = await box.output(PROGRAM, 0);
    if (exit) {
      const endings = ENDINGS.length(attempts.length).safeParse(parseStreamLine(text));
      if (exit.code !== 0 || !endings.success) throw new Error("its answer cannot be read");
      return endings.data;
    }
    await new Promise<void>((resolve) => void clock.setTimeout(resolve, POLL_MS));
  }
  return [];
}

/** ブラウザが中で起きるか。起きなくても、閉じていることは変わらない。 */
async function browserStarts(box: BoardSandbox, clock: Clock, ended: Promise<never>): Promise<SandboxCapability> {
  const started = await tryReadAsync("boardSandboxCheck", () =>
    within(clock, Promise.race([startBrowser((command) => box.run(command)), ended]), BROWSER_LIMIT_MS, () => {
      throw new Error(`it gave no answer within ${BROWSER_LIMIT_MS / 1000} seconds`);
    }),
  );
  return started.ok ? { available: true } : { available: false, reason: `no browser started in the board sandbox: ${(started.reason as Error).message}` };
}

function verdict(attempts: readonly Attempt[], endings: Endings): Unavailable | { available: true; programs: SandboxCapability } {
  // 書き込みは host に着いたかで読む —— 閉じた場所に張られた空の dir への書き込みは、成功して消える
  const through = attempts.filter((attempt, i) => (attempt.how === "write" ? existsSync(attempt.path) : endings[i] === "through"));
  const named = (found: readonly Attempt[]) => [...new Set(found.map(({ what }) => what))].join(", ");
  const opened = (Object.keys(OPENED) as Array<keyof typeof OPENED>).flatMap((opens) => {
    const found = through.filter((attempt) => attempt.opens === opens);
    return found.length > 0 ? [`${OPENED[opens]} (${named(found)})`] : [];
  });
  if (opened.length > 0) return { available: false, reason: `the board sandbox is not closed: ${opened.join("; ")}` };
  const broken = attempts.filter((attempt) => attempt.opens === undefined && !through.includes(attempt));
  if (broken.length > 0) throw new Error(`what should work in it did not (${named(broken)}), so what was refused there shows nothing`);
  const unclear = attempts.filter((attempt, i) => endings[i] === "unclear" && !through.includes(attempt));
  if (unclear.length > 0) throw new Error(`these were neither refused nor let through: ${named(unclear)}`);
  const writable = through.some(({ opens }) => opens === "checkout");
  return { available: true, programs: writable ? { available: false, reason: "a program in the board sandbox can write to the checkout of a review" } : { available: true } };
}
