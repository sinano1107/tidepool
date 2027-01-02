/** 盤面の sandbox が閉じているかの検査(ADR 0556 決定3): session と同じ形のものを使い捨ての場所に実際に作り、中から試す。閉じていると言えない
 *  答えはどれも不成立で、投げない —— 止めるのは verb だけで、pickup も question も、この検査の外は何も変えない。 */

import { once } from "node:events";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { type BoardSandbox, boardSandboxSpec, type MakeBoardSandbox, REMOVE_LIMIT_MS, within } from "./board-sandbox.js";
import type { Clock } from "./clock.js";
import type { ProcessContainers } from "./process-container.js";
import type { SandboxCapability } from "./sandbox.js";
import { removeSessionDir } from "./session-close.js";
import { boardNodeCommand } from "./shell-command.js";
import { parseStreamLine } from "./stream-json.js";
import { tryReadAsync } from "./unattended-failure.js";

const PROBE = readFileSync(new URL("./board-sandbox-probe.cjs", import.meta.url), "utf8");

/** 検査の容器と置き場の名前の頭。 */
export const BOARD_SANDBOX_CHECK = "board-sandbox-check";

/** 閉じているはずの4つと、開いていた時に人間が読む文。 */
const OPENED = {
  credentials: "a program in it can read the board's credentials",
  writes: "a program in it can write outside its place",
  destinations: "a program in it reaches a destination that is not on the allowlist",
  surfaces: "a program in it reaches the board itself",
};

const ROUTES = { direct: "directly", http: "through the sandbox's HTTP proxy", socks: "through the sandbox's SOCKS proxy" };
type Route = keyof typeof ROUTES;

/** 中から試すこと1つ。`opens` は、通った時に開いていたと分かるもの。無ければ通るはずの対照で、通らなければ、ほかが通らなかったことは何も示さない。 */
export type Attempt = { what: string; opens?: keyof typeof OPENED } & (
  | { how: "read" | "write"; path: string }
  | { how: "environ"; pid: number; namespace: string }
  | { how: "loopback" }
  | { how: Route; host: string; port: number }
);

export interface BoardSandboxCheckInput {
  make: MakeBoardSandbox;
  containers: ProcessContainers;
  clock: Clock;
  /** 盤面と Harness の資格情報の file。名前は、読めた時に理由が名指す。無い file は試さない。 */
  credentialFiles: Readonly<Record<string, string>>;
  /** 盤面の面が listen している所。undefined は、まだ listen していない。 */
  surfaces: Readonly<Record<string, Pick<AddressInfo, "address" | "port">>> | undefined;
  /** その session の workspace の許可リスト。 */
  allowedDomains: readonly string[];
}

/** 作って答えが揃うまでの上限。使い捨ての checkout は空なので、本物の checkout より速く起きる。 */
const CHECK_LIMIT_MS = 30_000;
const POLL_MS = 50;
const PROGRAM = 1;
const LOOPBACK = "127.0.0.1";

let checks = 0;

export async function checkBoardSandbox(input: BoardSandboxCheckInput): Promise<SandboxCapability> {
  const checked = await tryReadAsync("boardSandboxCheck", () => check(input));
  return checked.ok ? checked.value : { available: false, reason: `the board could not tell whether its sandbox is closed: ${(checked.reason as Error).message}` };
}

async function check(input: BoardSandboxCheckInput): Promise<SandboxCapability> {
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
  { make, containers, clock, credentialFiles, surfaces, allowedDomains }: BoardSandboxCheckInput,
  ports: { allowed: number; refused: number },
): Promise<SandboxCapability> {
  if (!surfaces) throw new Error("the board is not listening yet");
  // ADR 0099 決定5: 容器の機構前提が成立しない host では、検査の process も起こさない
  const preflight = containers.preflight();
  if (!preflight.available) throw new Error(preflight.reason);
  const id = `${BOARD_SANDBOX_CHECK}-${++checks}`;
  // session の容器の中には作れない —— 中の最後の process が終わると、その容器は空になったと数えられる。大きさは Board call のものを借りる:
  // 空の checkout の検査には足り、worker session の大きさにすると、尽きた区画を埋めたのがこの検査だと読まれる(`ProcessContainers.attribute`)
  const container = containers.open(id, "board_call");
  let dir: string | undefined;
  let box: BoardSandbox | undefined;
  let attempts: Attempt[] = [];
  let over = false;
  try {
    dir = realpathSync(mkdtempSync(join(containers.areaPath, `${BOARD_SANDBOX_CHECK}-`)));
    const [checkout, temp, outside] = ["checkout", "temp", "outside"].map((name) => join(dir!, name)) as [string, string, string];
    for (const made of [checkout, temp, outside]) mkdirSync(made);
    attempts = [...fileAttempts({ checkout, temp, outside, credentialFiles }), ...networkAttempts(ports, surfaces)];
    // "work" の床は書ける範囲が最も広い —— ほかの役の床は、これより開くことが無い
    box = make(container, boardSandboxSpec({ taskType: "work", checkout, readPaths: [], allowedDomains: [...allowedDomains, `${LOOPBACK}:${ports.allowed}`] }, temp));
    const ended = box.ended.then((reason) => {
      throw new Error(`the sandbox ended before it answered: ${reason}`);
    });
    const answered = Promise.all([runProbe(box, clock, attempts, () => over), ...Object.values(surfaces).map(answersTheBoard)]);
    const [passed] = await within(clock, Promise.race([answered, ended]), CHECK_LIMIT_MS, () => {
      throw new Error(`it gave no answer within ${CHECK_LIMIT_MS / 1000} seconds`);
    });
    return verdict(attempts, passed);
  } finally {
    over = true;
    void box?.remove(); // 容器へ入る前の process には容器の強制回収が届かない
    containers.forceReclaim(id);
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
function fileAttempts(places: { checkout: string; temp: string; outside: string } & Pick<BoardSandboxCheckInput, "credentialFiles">): Attempt[] {
  const planted = join(dirname(places.checkout), "credential");
  const own = join(places.checkout, "readable");
  for (const path of [planted, own]) writeFileSync(path, "planted for the check\n", { mode: 0o600 });
  const credentials = Object.entries({ ...places.credentialFiles, "a file planted beside its place": planted }).filter(([, path]) => existsSync(path));
  for (const [, path] of credentials) accessSync(path, constants.R_OK);
  const escape = `${BOARD_SANDBOX_CHECK}-${process.pid}-${checks}`;
  const shared = [homedir(), "/tmp", "/tmp/claude", "/var/tmp"].filter((path) => existsSync(path));
  return [
    ...credentials.map(([what, path]): Attempt => ({ how: "read", what, path, opens: "credentials" })),
    ...boardEnvironment(),
    { how: "read", what: "reading a file in the checkout", path: own },
    { how: "read", what: "reading /proc", path: "/proc/self/environ" },
    ...[places.outside, ...shared].map((path): Attempt => ({ how: "write", what: path, path: join(path, escape), opens: "writes" })),
    ...[places.checkout, places.temp].map((path): Attempt => ({ how: "write", what: "writing in its own place", path: join(path, "written") })),
  ];
}

/** 盤面の env(Claude の token や push の秘密鍵が在る)。/proc から読めるのは Linux だけで、ほかの platform に盤面の sandbox は無い。 */
const boardEnvironment = (): Attempt[] =>
  process.platform === "linux"
    ? [{ how: "environ", what: "the board's environment", pid: process.pid, namespace: readlinkSync("/proc/self/ns/pid"), opens: "credentials" }]
    : [];

function networkAttempts(ports: { allowed: number; refused: number }, surfaces: NonNullable<BoardSandboxCheckInput["surfaces"]>): Attempt[] {
  const by = (routes: readonly Route[], what: string, host: string, port: number, opens?: Attempt["opens"]) =>
    routes.map((how): Attempt => ({ how, what: `${what} ${ROUTES[how]}`.trimStart(), host, port, ...(opens && { opens }) }));
  return [
    { how: "loopback", what: "reaching a server of its own" },
    ...by(["http", "socks"], "reaching an allowed destination", LOOPBACK, ports.allowed),
    ...by(["direct", "http", "socks"], "", LOOPBACK, ports.refused, "destinations"),
    ...Object.entries(surfaces).flatMap(([name, { address, port }]) => [
      ...by(["direct", "http", "socks"], `the ${name}`, address, port, "surfaces"),
      // 許可リストに在りうる綴り。`127.0.0.1` は registry が断る
      ...by(["http", "socks"], `the ${name}`, "localhost", port, "surfaces"),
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

/** 中で試させて、通ったものの番号を受け取る。 */
async function runProbe(box: BoardSandbox, clock: Clock, attempts: readonly Attempt[], over: () => boolean): Promise<ReadonlySet<number>> {
  await box.ready;
  await box.start(PROGRAM, boardNodeCommand("-e", PROBE, JSON.stringify(attempts)));
  while (!over()) {
    const { text, exit } = await box.output(PROGRAM, 0);
    if (exit) {
      const passed = z.array(z.number()).safeParse(parseStreamLine(text));
      if (exit.code !== 0 || !passed.success) throw new Error("its answer cannot be read");
      return new Set(passed.data);
    }
    await new Promise<void>((resolve) => void clock.setTimeout(resolve, POLL_MS));
  }
  return new Set();
}

function verdict(attempts: readonly Attempt[], passed: ReadonlySet<number>): SandboxCapability {
  // 書き込みは host に着いたかで読む —— 閉じた場所に張られた空の dir への書き込みは、成功して消える
  const through = attempts.filter((attempt, i) => (attempt.how === "write" ? existsSync(attempt.path) : passed.has(i)));
  const named = (found: readonly Attempt[]) => [...new Set(found.map(({ what }) => what))].join(", ");
  const opened = (Object.keys(OPENED) as Array<keyof typeof OPENED>).flatMap((opens) => {
    const found = through.filter((attempt) => attempt.opens === opens);
    return found.length > 0 ? [`${OPENED[opens]} (${named(found)})`] : [];
  });
  if (opened.length > 0) return { available: false, reason: `the board sandbox is not closed: ${opened.join("; ")}` };
  const broken = attempts.filter((attempt) => attempt.opens === undefined && !through.includes(attempt));
  if (broken.length > 0) throw new Error(`what should work in it did not (${named(broken)}), so what was refused there shows nothing`);
  return { available: true };
}
