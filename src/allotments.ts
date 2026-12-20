import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ContainerUnit } from "./process-container.js";
import { SLOT_COUNT } from "./slot.js";
import type { AreaAmounts } from "./worker-area.js";

/** kernel の値の読み先。既定は実カーネルの2つのパスで、テストは temp dir を渡す。 */
export interface HostPaths {
  /** cgroup v2 の mount point。 */
  mount: string;
  /** procfs の mount point。 */
  proc: string;
}

/** 床が容器で縛る量(ADR 0477 決定3)。`memory` は byte、`pids` は `pids.max` の数え方(スレッドを数える)。 */
export interface Amounts {
  memory: number;
  pids: number;
}

/** ホストの量と、それを縛っている値の出どころ。 */
type HostSize = Record<keyof Amounts, { amount: number; source: string }>;

/** worker の取り分と、それを分けた session の取り分(GLOSSARY.md「床」)。`board_call_limit` は Board call の同時実行の上限。 */
export type Allotments = Record<"worker" | ContainerUnit, Amounts> & { board_call_limit: number };

const MIB = 1024 ** 2;

// 値は実測から決めた(#4473)。人間の設定で緩む口は置かない(ADR 0477 決定5 / ADR 0013)。
// 実測は tmpfs の分を含まない —— session の置き場は worker の区画に在り、tmpfs には書かない(#4477)
const BOARD: Amounts = { memory: 1024 * MIB, pids: 256 };
const BOARD_CALL: Amounts = { memory: 512 * MIB, pids: 64 };
/** worker の取り分のうち Board call に回す割合。 */
const BOARD_CALLS_PERCENT = 20;

/** 1つの session の取り分の全部: 容器で縛る量と、区画で縛る量(ADR 0477 決定3)。 */
export type SessionAllotment = Amounts & AreaAmounts;

/** 人間に見せる量の綴り。 */
export const showAmount: Record<keyof SessionAllotment, (n: number) => string> = {
  memory: (n) => `${Math.floor(n / MIB)} MiB of memory`,
  pids: (n) => `${n} processes and threads`,
  disk: (n) => `${Math.floor(n / MIB)} MiB of disk space in the worker area`,
  inodes: (n) => `${n} files and directories in the worker area`,
};

/** 取り分の規則(ADR 0477 決定2・5。slot の数で割るのは同 ADR の末尾の段落)。Board call が1つも入らないホストでは投げる ——
 *  弱い縛りへ落とさない(決定7)。Board call が入るホストでは worker session に渡る残りのほうが大きいので、残らないことは別に見ない。 */
export function allotmentsFrom(host: HostSize): Allotments {
  const worker = { memory: host.memory.amount - BOARD.memory, pids: host.pids.amount - BOARD.pids };
  const boardCallsShare = (amount: number) => Math.floor((amount * BOARD_CALLS_PERCENT) / 100);
  const session = (amount: number) => Math.floor((amount - boardCallsShare(amount)) / SLOT_COUNT);
  const limit = (resource: keyof Amounts) => Math.floor(boardCallsShare(worker[resource]) / BOARD_CALL[resource]);
  const short = (["memory", "pids"] as const)
    .filter((resource) => limit(resource) < 1)
    .map((resource) => {
      const needed = BOARD[resource] + Math.ceil((BOARD_CALL[resource] * 100) / BOARD_CALLS_PERCENT);
      return `${host[resource].source} allows ${showAmount[resource](host[resource].amount)}, and the board needs at least ${showAmount[resource](needed)}`;
    });
  if (short.length > 0) {
    throw new Error(
      `this host is too small: its workers' share has no room for one Board call (${short.join("; ")}) — ` +
        "give the VM or host more memory, or raise the limit named here",
    );
  }
  return {
    worker,
    worker_session: { memory: session(worker.memory), pids: session(worker.pids) },
    board_call: BOARD_CALL,
    board_call_limit: Math.min(limit("memory"), limit("pids")),
  };
}

/** 数の値。「上限なし」の綴りは undefined で、読めない綴りは投げる —— 読めないことを「上限なし」と数えない。 */
function parseLimit(text: string | undefined, source: string): number | undefined {
  if (text === "max" || text === "unlimited") return undefined;
  if (text === undefined || !/^\d+$/.test(text)) throw new Error(`cannot read a limit from ${source}`);
  return Number(text);
}

/** 1つの cgroup の上限。上限のファイルが無い cgroup(root cgroup)には上限が無い。 */
function cgroupLimit(file: string): number | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  return parseLimit(text, file);
}

/** ホストの量: カーネルの値と、盤面の cgroup から mount までの各 cgroup の上限の小さいほう(#4474)。 */
export function readHostSize({ mount, proc }: HostPaths, boardCgroup: string): HostSize {
  const read = (path: string) => readFileSync(join(proc, path), "utf8");
  const kernelMemory = /^MemTotal:\s+(\d+) kB$/m.exec(read("meminfo"))?.[1];
  const size: HostSize = {
    memory: { amount: parseLimit(kernelMemory, join(proc, "meminfo"))! * 1024, source: join(proc, "meminfo") },
    pids: { amount: Number.POSITIVE_INFINITY, source: "" },
  };
  const lower = (resource: keyof Amounts, amount: number | undefined, source: string) => {
    if (amount !== undefined && amount < size[resource].amount) size[resource] = { amount, source };
  };
  for (const file of ["sys/kernel/pid_max", "sys/kernel/threads-max"]) {
    lower("pids", parseLimit(read(file).trim(), join(proc, file)), join(proc, file));
  }
  // uid ごとの上限は盤面と worker が同じ uid で分け合う —— 数えないと、worker の取り分の中で盤面が fork できなくなる
  const perUser = `${join(proc, "self/limits")} (Max processes)`;
  lower("pids", parseLimit(/^Max processes\s+(\S+)/m.exec(read("self/limits"))?.[1], perUser), perUser);
  for (let cgroup = boardCgroup; ; cgroup = dirname(cgroup)) {
    lower("memory", cgroupLimit(join(cgroup, "memory.max")), join(cgroup, "memory.max"));
    lower("pids", cgroupLimit(join(cgroup, "pids.max")), join(cgroup, "pids.max"));
    if (cgroup === mount || cgroup === dirname(cgroup)) return size;
  }
}
