import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { allotmentsFrom, currentIngestLimit, readHostSize } from "../src/allotments.js";
import { SLOT_COUNT } from "../src/slot.js";
import { type FakeCgroupfs, fakeCgroupfs, processLimits } from "./fake-cgroupfs.js";

// 盤面の側の空きを決める口 —— 既定は素通し
const fsHook = vi.hoisted(() => ({ free: undefined as number | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const statfsSync = ((path: string, options?: object) => (fsHook.free === undefined ? fs.statfsSync(path, options) : { bavail: fsHook.free, bsize: 1 })) as typeof fs.statfsSync;
  return { ...fs, default: { ...fs, statfsSync }, statfsSync };
});
afterEach(() => {
  fsHook.free = undefined;
});

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

const host = (memory: number, pids: number): Parameters<typeof allotmentsFrom>[0] => ({
  memory: { amount: memory, source: "/proc/meminfo" },
  pids: { amount: pids, source: "/proc/sys/kernel/pid_max" },
});

it("取り分は、ホストの量から盤面の取り分を引き、2割を Board call に回した残りを worker session に渡す。盤面の sandbox の上限は、その session の取り分の半分(ADR 0556 決定2)", () => {
  expect(allotmentsFrom(host(6 * GIB, 4256))).toEqual({
    worker: { memory: 5 * GIB, pids: 4000 },
    worker_session: { memory: 4 * GIB, pids: 3200 },
    board_sandbox: { memory: 2 * GIB, pids: 1600 },
    board_call: { memory: 512 * MIB, pids: 256 },
    board_call_limit: 2,
  });
});

it.each([
  ["メモリ", host(11 * GIB, 13689), 4],
  ["process の数", host(64 * GIB, 4096), 3],
])("Board call の同時実行の上限は、Board call の取り分を1回の取り分で割った数の小さいほう — %s が縛る", (_label, size, limit) => {
  expect(allotmentsFrom(size).board_call_limit).toBe(limit);
});

it.each([
  ["上限が1のぎりぎりのホスト", host(3584 * MIB, 1536)],
  ["8 GiB の Lima VM", host(8 * GIB, 13689)],
  ["端数の出るホスト", host(16_384_567_891, 4_177)],
])("session の取り分の合計は、slot と Board call が全部埋まっても worker の取り分に収まる — %s", (_label, size) => {
  const { worker, worker_session, board_call, board_call_limit } = allotmentsFrom(size);

  expect(board_call_limit).toBeGreaterThanOrEqual(1);
  for (const resource of ["memory", "pids"] as const) {
    expect(SLOT_COUNT * worker_session[resource] + board_call_limit * board_call[resource]).toBeLessThanOrEqual(worker[resource]);
  }
});

it("Board call が1つも入らないホストでは取り分を立てられない — 文面は足りない資源と、縛っている値の出どころを名指す", () => {
  const derive = () => allotmentsFrom(host(3583 * MIB, 1536));

  expect(derive).toThrow("/proc/meminfo allows 3583 MiB of memory, and the board needs at least 3584 MiB of memory");
  expect(derive).toThrow("give the VM or host more memory, or raise the limit named here");
  expect(derive).not.toThrow("processes");
  expect(() => allotmentsFrom(host(3584 * MIB, 1535))).toThrow(
    "/proc/sys/kernel/pid_max allows 1535 processes and threads, and the board needs at least 1536 processes",
  );
});

it("取り込みの上限は盤面の側の空きから導かれ、空きが増えれば広がり、4つの記録の file を足しても tip の写しを5つ重ねても空きに収まる(ADR 0477 決定3・5)", () => {
  const ingestLimit = (resource: Parameters<typeof currentIngestLimit>[0], free: number) => {
    fsHook.free = free;
    return currentIngestLimit(resource, "/");
  };
  const records = ["transcript", "stderr", "hook_ledger", "subagent_ledger"] as const;
  expect(records.map((file) => ingestLimit(file, 60 * GIB))).toEqual(records.map(() => 307 * MIB));
  expect(ingestLimit("transcript", 120 * GIB)).toBe(614 * MIB);
  expect(ingestLimit("tip", 2 * GIB)).toBe(409 * MIB);
  expect(ingestLimit("tip", 4 * GIB)).toBe(819 * MIB);

  for (const free of [1, MIB, 3 * MIB, 2 * GIB, 60 * GIB + 1]) {
    expect(ingestLimit("tip", free)).toBeLessThan(free);
    expect(5 * ingestLimit("tip", free)).toBeLessThanOrEqual(free);
    expect(records.reduce((sum, file) => sum + ingestLimit(file, free), 0)).toBeLessThan(free);
  }
});

/** 盤面の cgroup かその祖先に上限を1つ書く。 */
function limit(paths: FakeCgroupfs, cgroup: string, file: "memory.max" | "pids.max", value: string): string {
  mkdirSync(join(paths.mount, cgroup), { recursive: true });
  const path = join(paths.mount, cgroup, file);
  writeFileSync(path, `${value}\n`);
  return path;
}

const BOARD = "/user.slice/user-501.slice/tidepool-board.service";
const onBoard = async () => {
  const paths = await fakeCgroupfs(BOARD);
  return { paths, read: () => readHostSize(paths, paths.own) };
};

it("祖先に上限が無ければ、ホストの量はカーネルの値 — process の数は同じ uid の上限も含めた最小", async () => {
  const { paths, read } = await onBoard();
  limit(paths, "/user.slice", "pids.max", "max"); // 上限なしの綴り

  expect(read()).toEqual({
    memory: { amount: 8 * GIB, source: join(paths.proc, "meminfo") },
    pids: { amount: 13689, source: expect.stringContaining(join(paths.proc, "self/limits")) },
  });
});

it("同じ uid の上限が無いホストでは、pid_max と threads-max のどちらが小さくてもそれで縛られる", async () => {
  const { paths, read } = await onBoard();
  writeFileSync(join(paths.proc, "self/limits"), processLimits("unlimited"));

  expect(read().pids).toEqual({ amount: 27378, source: join(paths.proc, "sys/kernel/threads-max") });

  writeFileSync(join(paths.proc, "sys/kernel/pid_max"), "4096\n");
  expect(read().pids).toEqual({ amount: 4096, source: join(paths.proc, "sys/kernel/pid_max") });
});

it("盤面の cgroup から mount までのどの祖先の上限も、カーネルの値より小さければそれがホストの量になる", async () => {
  const { paths, read } = await onBoard();
  const slice = limit(paths, "/user.slice", "memory.max", String(3 * GIB));
  const own = limit(paths, BOARD, "pids.max", "4106");
  limit(paths, "/user.slice/user-501.slice", "pids.max", "9034");

  expect(read()).toEqual({ memory: { amount: 3 * GIB, source: slice }, pids: { amount: 4106, source: own } });
});

it("カーネルの値より大きい祖先の上限は、ホストの量を広げない", async () => {
  const { paths, read } = await onBoard();
  limit(paths, BOARD, "memory.max", String(64 * GIB));

  expect(read().memory.amount).toBe(8 * GIB);
});

it("読めない上限と読めない綴りを「上限なし」と数えない", async () => {
  const { paths, read } = await onBoard();
  mkdirSync(join(paths.own, "memory.max")); // ENOENT 以外の読みの失敗(EISDIR)
  expect(read).toThrow("EISDIR");

  const other = await onBoard();
  const path = limit(other.paths, BOARD, "pids.max", "4k");
  expect(other.read).toThrow(path);
});

it("取り分を上書きする口は無い — ホストの値のほかに、環境変数を1つも読まない(ADR 0477 決定5)", async () => {
  const { paths } = await onBoard();
  const env = process.env;
  const reads: PropertyKey[] = [];
  process.env = new Proxy(env, { get: (target, key) => (reads.push(key), Reflect.get(target, key)) });
  vi.resetModules(); // 定数は import の時点で決まるので、見張ってから読み込み直す
  try {
    const fresh = await import("../src/allotments.js");
    fresh.allotmentsFrom(fresh.readHostSize(paths, paths.own));
  } finally {
    process.env = env;
  }

  expect(reads).toEqual([]);
});
