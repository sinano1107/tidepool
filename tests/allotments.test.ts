import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { allotmentsFrom, type HostSize, readHostSize } from "../src/allotments.js";
import { type FakeCgroupfs, fakeCgroupfs, processLimits } from "./fake-cgroupfs.js";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

const host = (memory: number, pids: number): HostSize => ({
  memory: { amount: memory, source: "/proc/meminfo" },
  pids: { amount: pids, source: "/proc/sys/kernel/pid_max" },
});

it("取り分は、ホストの量から盤面の取り分を引き、2割を Board call に回した残りを worker session に渡す", () => {
  expect(allotmentsFrom(host(6 * GIB, 4256))).toEqual({
    worker: { memory: 5 * GIB, pids: 4000 },
    worker_session: { memory: 4 * GIB, pids: 3200 },
    board_call: { memory: 512 * MIB, pids: 64 },
  });
});

it("worker session に渡る量が残らないホストでは取り分を立てられない — 文面は足りない資源と、縛っている値の出どころを名指す", () => {
  const derive = () => allotmentsFrom(host(900 * MIB, 4256));

  expect(derive).toThrow("/proc/meminfo allows 900 MiB of memory");
  expect(derive).toThrow("the board keeps 1024 MiB");
  expect(derive).not.toThrow("processes");
  expect(() => allotmentsFrom(host(6 * GIB, 256))).toThrow("/proc/sys/kernel/pid_max allows 256 processes");
});

/** 盤面の unit の祖先に上限を1つ書く。 */
function limit(paths: FakeCgroupfs, cgroup: string, file: "memory.max" | "pids.max", value: string): string {
  mkdirSync(join(paths.mount, cgroup), { recursive: true });
  const path = join(paths.mount, cgroup, file);
  writeFileSync(path, `${value}\n`);
  return path;
}

const UNIT = "/user.slice/user-501.slice/tidepool-board.service";
const onUnit = async () => {
  const paths = await fakeCgroupfs(UNIT);
  return { paths, read: () => readHostSize(paths, paths.own) };
};

it("祖先に上限が無ければ、ホストの量はカーネルの値 — process の数は同じ uid の上限も含めた最小", async () => {
  const { paths, read } = await onUnit();
  limit(paths, "/user.slice", "pids.max", "max"); // 上限なしの綴り

  expect(read()).toEqual({
    memory: { amount: 8 * GIB, source: join(paths.proc, "meminfo") },
    pids: { amount: 13689, source: expect.stringContaining(join(paths.proc, "self/limits")) },
  });
});

it("同じ uid の上限が無いホストでは、pid_max と threads-max の小さいほうで縛られる", async () => {
  const { paths, read } = await onUnit();
  writeFileSync(join(paths.proc, "self/limits"), processLimits("unlimited"));

  expect(read().pids).toEqual({ amount: 27378, source: join(paths.proc, "sys/kernel/threads-max") });
});

it("盤面の unit から mount までのどの祖先の上限も、カーネルの値より小さければそれがホストの量になる", async () => {
  const { paths, read } = await onUnit();
  const slice = limit(paths, "/user.slice", "memory.max", String(3 * GIB));
  const unit = limit(paths, UNIT, "pids.max", "4106");
  limit(paths, "/user.slice/user-501.slice", "pids.max", "9034");

  expect(read()).toEqual({ memory: { amount: 3 * GIB, source: slice }, pids: { amount: 4106, source: unit } });
});

it("カーネルの値より大きい祖先の上限は、ホストの量を広げない", async () => {
  const { paths, read } = await onUnit();
  limit(paths, UNIT, "memory.max", String(64 * GIB));

  expect(read().memory.amount).toBe(8 * GIB);
});

it("読めない上限と読めない綴りを「上限なし」と数えない", async () => {
  const { paths, read } = await onUnit();
  mkdirSync(join(paths.own, "memory.max")); // ENOENT 以外の読みの失敗(EISDIR)
  expect(read).toThrow("EISDIR");

  const other = await onUnit();
  const path = limit(other.paths, UNIT, "pids.max", "4k");
  expect(other.read).toThrow(path);
});

it("取り分を上書きする口は無い — ホストの値のほかに、環境変数を1つも読まない(ADR 0477 決定5)", async () => {
  const { read } = await onUnit();
  const env = process.env;
  const reads: PropertyKey[] = [];
  process.env = new Proxy(env, { get: (target, key) => (reads.push(key), Reflect.get(target, key)) });
  try {
    allotmentsFrom(read());
  } finally {
    process.env = env;
  }

  expect(reads).toEqual([]);
});
