import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import type { Db } from "../src/db.js";
import type { Task } from "../src/tasks.js";
import { acceptWorkerTip, type RunPlace, type WorkspaceConfig } from "../src/workspace.js";
import { commitWork, git } from "./harness.js";
import { tempDir } from "./temp-dir.js";

/** Runs the shell lines `intercept` before every git call. A call they do not `exit` for goes to the real git. */
export async function interceptGit(intercept: string): Promise<void> {
  const bin = await tempDir("tidepool-git-intercept-");
  const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\n${intercept}\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
}

/** Shell lines that run `then` for a `pack-objects` whose pack goes where the shell pattern `at` matches. */
export const packingAt = (at: string, then: string) => `if [ "$1" = pack-objects ]; then case "$3" in ${at}) ${then};; esac; fi`;

/** Shell lines that run `then` for the read that names the objects the named place misses. The mouth asks the same of its own copies of the
 *  worker's repo to find work off the task branch, and those calls go to the real git. */
export const namingMissing = (then: string) => `if [ "$1 $2" = "cat-file --batch-check" ]; then case "$PWD" in */carried) ${then};; esac; fi`;

/** 運んだ後に名前の場所で object を照合する手だけを止める。 */
export const stallCarriedVerification = (repo: "carried" | "loose" = "carried"): Promise<void> => interceptGit(packingAt(`*/${repo}/read`, "sleep 5; exit 0"));

/** Replaces the loose file of `id` in the named place with bytes git cannot read, and returns its path. */
export function corruptLoose(named: WorkspaceConfig, id: string): string {
  const loose = join(named.path, ".git", "objects", id.slice(0, 2), id.slice(2));
  rmSync(loose);
  writeFileSync(loose, "not zlib");
  return loose;
}

/** 一度運んだ blob を名前の場所で壊し、worker に commit をもう1つ積ませる —— 次の運びは fetch に通り、運んだ後の確かめで損傷を見つける。 */
export function damageCarriedBlob({ db, named, task, place }: { db: Db; named: WorkspaceConfig; task: Task; place: RunPlace }, now: Date) {
  commitWork(place.path, "kept.txt", "kept by the worker\n");
  const tip = acceptWorkerTip(db, place, task.id, now, "completion_gate").tip;
  const blob = git(place.path, "rev-parse", "HEAD:kept.txt");
  const loose = corruptLoose(named, blob);
  commitWork(place.path, "more.txt", "more\n");
  return { tip, blob, loose };
}
