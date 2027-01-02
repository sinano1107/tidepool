import { readFileSync, statfsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AllotmentHit, ContainerUnit } from "./process-container.js";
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

/** worker の取り分と、それを分けた session の取り分(GLOSSARY.md「床」)。`board_sandbox` は、worker session の取り分の内側にある盤面の sandbox の上限
 *  (ADR 0556 決定2)、`board_call_limit` は Board call の同時実行の上限。 */
export type Allotments = Record<"worker" | ContainerUnit | "board_sandbox", Amounts> & { board_call_limit: number };

const MIB = 1024 ** 2;

// 値は実測から決めた(#4473)。ただし Board call の process 数は #5000 の実測による —— Codex のピークは最大89(スレッドを含む)で、256 はその上に余裕を残す。人間の設定で緩む口は置かない(ADR 0477 決定5 / ADR 0013)。
// 実測は tmpfs の分を含まない —— session の置き場は worker の区画に在り、tmpfs には書かない(#4477)
const BOARD: Amounts = { memory: 1024 * MIB, pids: 256 };
const BOARD_CALL: Amounts = { memory: 512 * MIB, pids: 256 };
/** worker の取り分のうち Board call に回す割合。 */
const BOARD_CALLS_PERCENT = 20;

/** 盤面が session ごとに書く、または hook に書かせる記録の file(ADR 0477 決定3)。 */
export type RecordFile = "transcript" | "stderr" | "hook_ledger" | "subagent_ledger";

/** 盤面が session から取り込む量のうち上限を持つもの。`tip` は task の checkout から盤面の一時置き場への写しで、単位はどれも byte。 */
export type Ingest = RecordFile | "tip";

/** 記録の file 1つに回す、記録の dir のディスクの空きの千分率(ADR 0477 決定3・5)。4つの file を足しても空きの一部に収まり、切れた記録が残っても
 *  次の session の上限は残りの空きから縮む。 */
const RECORD_FILE_PERMILLE = 5;
/** ADR 0477 決定3・5: 写しそのものが盤面の一時置き場を埋めないように —— 写した作業は多くて5つ重なる(stage・その pack・検証した写しへの取り込み・運んだ後の確かめ・やり直した stage)ので、上限の5倍が空きに
 *  収まるようにする。 */
const TIP_COPIES = 5;

/** 取り込みの上限の規則(ADR 0477 決定5): 盤面の側の空き `free` から導き、固定値も設定の口も持たない。MiB に切り捨てるので、question が
 *  見せる値が比べる値であり、空きの小さな揺れは「広げた」に数えない。 */
function ingestLimit(resource: Ingest, free: number): number {
  const bytes = resource === "tip" ? free / TIP_COPIES : (free * RECORD_FILE_PERMILLE) / 1000 / SLOT_COUNT;
  return Math.floor(bytes / MIB) * MIB;
}

/** `dir` の今の空きから導く取り込みの上限。`dir` は、記録の file なら記録の dir、`tip` なら盤面の一時置き場。 */
export function currentIngestLimit(resource: Ingest, dir: string): number {
  const { bavail, bsize } = statfsSync(dir);
  return ingestLimit(resource, bavail * bsize);
}

const mib = (n: number, of: string) => `${Math.floor(n / MIB)} MiB of ${of}`;

/** 1つの session の取り分のうち、容器で縛る量と、区画で縛る量(ADR 0477 決定3)。 */
export type SessionAllotment = Amounts & AreaAmounts;

/** 人間に見せる量の綴り。 */
export const showAmount = {
  memory: (n: number) => mib(n, "memory"),
  pids: (n: number) => `${n} processes and threads`,
  disk: (n: number) => mib(n, "disk space in the worker area"),
  inodes: (n: number) => `${n} files and directories in the worker area`,
  transcript: (n: number) => mib(n, "transcript"),
  stderr: (n: number) => mib(n, "stderr output"),
  hook_ledger: (n: number) => mib(n, "hook ledger"),
  subagent_ledger: (n: number) => mib(n, "subagent ledger"),
  tip: (n: number) => mib(n, "work copied out of the task checkout"),
} satisfies Record<keyof SessionAllotment | Ingest, (n: number) => string>;

/** 取り分の停止の記録: 当たった事実と、その session の task(Board call には無い)。値の列に JSON で持つ。`by_release` は、session の後の解放の写しが
 *  当たった停止(ADR 0477 決定6)—— 当たりで回収した session は無い。 */
export type AllotmentStop = AllotmentHit & { task_id?: string; by_release?: true };

export const parseAllotmentStopValue = (value: string) => JSON.parse(value) as AllotmentStop;

export const allotmentOf = ({ resource, amount }: Pick<AllotmentHit, "resource" | "amount">): string => showAmount[resource](amount);

/** history の行が言う資源の名前。記録の file はどれも同じ名前にする —— file の名から Harness が分かる(ADR 0111 決定6)。 */
const LIMIT_IN_HISTORY: { [R in AllotmentHit["resource"]]: R extends RecordFile ? "session_records" : R } = {
  memory: "memory",
  pids: "pids",
  disk: "disk",
  inodes: "inodes",
  tip: "tip",
  transcript: "session_records",
  stderr: "session_records",
  hook_ledger: "session_records",
  subagent_ledger: "session_records",
};

/** 当たった取り分を、次の session が読む history の行の形で言う。 */
export function allotmentInHistory({ resource, amount }: Pick<AllotmentHit, "resource" | "amount">) {
  const limit = LIMIT_IN_HISTORY[resource];
  return { limit, amount_at_that_time: limit === "session_records" ? mib(amount, "session records") : showAmount[limit](amount) };
}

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
  const workerSession = { memory: session(worker.memory), pids: session(worker.pids) };
  return {
    worker,
    worker_session: workerSession,
    board_sandbox: { memory: Math.floor(workerSession.memory / 2), pids: Math.floor(workerSession.pids / 2) },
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
