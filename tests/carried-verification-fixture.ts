import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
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

/** 運んだ後に名前の場所で object を照合する手だけを止める。 */
export const stallCarriedVerification = (repo: "carried" | "loose" = "carried"): Promise<void> => interceptGit(packingAt(`*/${repo}/read`, "sleep 5; exit 0"));
