import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HostPaths } from "../src/allotments.js";
import { tempDir } from "./temp-dir.js";

export interface FakeCgroupfs extends HostPaths {
  /** 盤面の cgroup(葉ではなく、systemd unit のもの)。 */
  own: string;
  /** 全容器の親。 */
  containers: string;
  /** 盤面が居る cgroup を答えるファイル。 */
  selfCgroup: string;
}

/** kernel の代わりに、cgroupfs と `/proc` の形だけを temp dir に作る: 盤面の cgroup には memory と pids の
 *  controller が委譲され、process が2つ居る。ホストの量は 2026-12-20 の Lima VM の実測の形で、メモリだけ 8 GiB に
 *  している。実カーネルでの証明は contract suite が担う(ADR 0099 決定5)。 */
export async function fakeCgroupfs(board = "/board.slice"): Promise<FakeCgroupfs> {
  const root = await tempDir("tidepool-cgroupfs-");
  const mount = join(root, "cgroup");
  const own = join(mount, board);
  mkdirSync(own, { recursive: true });
  writeFileSync(join(mount, "cgroup.controllers"), "cpuset cpu io memory pids\n");
  writeFileSync(join(own, "cgroup.controllers"), "cpuset cpu io memory pids\n");
  writeFileSync(join(own, "cgroup.procs"), "101\n102\n");

  const proc = join(root, "proc");
  mkdirSync(join(proc, "self"), { recursive: true });
  mkdirSync(join(proc, "sys/kernel"), { recursive: true });
  const selfCgroup = join(proc, "self/cgroup");
  writeFileSync(selfCgroup, `0::${board}\n`);
  writeFileSync(join(proc, "self/limits"), processLimits("13689"));
  writeFileSync(join(proc, "meminfo"), "MemTotal:        8388608 kB\nMemFree:          100000 kB\n");
  writeFileSync(join(proc, "sys/kernel/pid_max"), "4194304\n");
  writeFileSync(join(proc, "sys/kernel/threads-max"), "27378\n");
  return { mount, proc, own, containers: join(own, "containers"), selfCgroup };
}

/** `/proc/self/limits` の形。 */
export const processLimits = (soft: string): string =>
  "Limit                     Soft Limit           Hard Limit           Units     \n" +
  "Max stack size            8388608              unlimited            bytes     \n" +
  `Max processes             ${soft.padEnd(20)} 13689                processes \n`;
