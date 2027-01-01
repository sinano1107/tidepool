import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "./temp-dir.js";

/** 盤面の sandbox が要る OS の道具の導入(ADR 0556 決定4)。host に在る道具だけを PATH に置き、apt-get は撃たれた引数を記録する偽物にする。 */
const SCRIPT = join(import.meta.dirname, "..", "scripts", "install-board-sandbox-tools.sh");

async function install(present: readonly string[]) {
  const dir = await tempDir("tidepool-sandbox-tools-");
  const bin = join(dir, "bin");
  const log = join(dir, "apt.log");
  mkdirSync(bin);
  for (const tool of present) symlinkSync("/bin/sh", join(bin, tool));
  writeFileSync(join(bin, "apt-get"), `#!/bin/bash\necho "$*" >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
  const { status } = spawnSync("/bin/bash", [SCRIPT], { encoding: "utf8", env: { PATH: bin } });
  return { status, apt: existsSync(log) ? readFileSync(log, "utf8") : "" };
}

it("無い道具だけを入れ、揃っている host では apt を撃たない", async () => {
  expect(await install(["bwrap", "socat"])).toEqual({ status: 0, apt: "update\ninstall -y ripgrep\n" });
  expect(await install([])).toEqual({ status: 0, apt: "update\ninstall -y ripgrep bubblewrap socat\n" });
  expect(await install(["rg", "bwrap", "socat"])).toEqual({ status: 0, apt: "" });
});
