import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { TOOLCHAIN_NODE_DIR } from "../src/board-node.js";
import { tempDir } from "./temp-dir.js";

/** VM の provision・更新・CI が撃つ道具立ての node の導入(ADR 0520 決定2・5): 固定の版を1つの dir に入れて `/usr/local/bin` から指し、
 *  nodesource の node を外す。node の取得そのものは install-node.sh のテストが持つので、ここでは入っている形と取得に失敗する形だけを置く。 */
const ROOT = join(import.meta.dirname, "..");
const PINNED = /^version=(\S+)$/m.exec(readFileSync(join(ROOT, "toolchain-node-version"), "utf8"))![1]!;
const NODESOURCE_FILES = [
  "/etc/apt/sources.list.d/nodesource.list",
  "/etc/apt/sources.list.d/nodesource.sources",
  "/etc/apt/keyrings/nodesource.gpg",
  "/usr/share/keyrings/nodesource.gpg",
];

/** `installed` は固定の版の node が既に入っているか(無ければ取得に失敗する)、`nodejs` は dpkg が答える `nodejs` の状態と版。 */
async function machine({ installed, nodejs }: { installed: boolean; nodejs: string }) {
  const root = await tempDir("tidepool-toolchain-root-");
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, { mode: 0o755 });
  };
  if (installed) put(`${TOOLCHAIN_NODE_DIR}/bin/node`, `#!/bin/sh\necho v${PINNED}\n`);
  for (const file of NODESOURCE_FILES) put(file, "");
  put("/usr/local/bin/node", "a node someone put here before");
  put("/stubs/dpkg-query", `#!/bin/sh\n[ -n "$NODEJS" ] && printf %s "$NODEJS"\n`);
  put("/stubs/apt-get", `#!/bin/sh\necho "$*" >> '${root}/apt.log'\n`);
  const run = (state = nodejs) =>
    spawnSync(join(ROOT, "scripts/install-toolchain-node.sh"), {
      encoding: "utf8",
      env: { PATH: `${root}/stubs:/usr/bin:/bin`, TOOLCHAIN_NODE_TEST_ROOT: root, NODE_DOWNLOAD_BASE: "file:///nowhere", NODEJS: state },
    });
  const apt = () => (existsSync(join(root, "apt.log")) ? readFileSync(join(root, "apt.log"), "utf8") : "");
  const left = () => NODESOURCE_FILES.filter((file) => existsSync(join(root, file)));
  return { root, run, apt, left };
}

it("道具立ての node を src の名指す dir に入れ、/usr/local/bin から指し、nodesource の node と source を外す。2回目は apt を撃たない", async () => {
  const { root, run, apt, left } = await machine({ installed: true, nodejs: "installed 22.23.5-1nodesource1" });

  expect(run().status).toBe(0);
  for (const name of ["node", "npm", "npx", "corepack"]) {
    expect(readlinkSync(join(root, "usr/local/bin", name))).toBe(join(root, TOOLCHAIN_NODE_DIR, "bin", name));
  }
  expect(apt()).toBe("-o DPkg::Lock::Timeout=120 purge -y nodejs\n");
  expect(left()).toEqual([]);

  expect(run("").status).toBe(0);
  expect(apt()).toBe("-o DPkg::Lock::Timeout=120 purge -y nodejs\n");
});

it("node の取得に失敗すれば、nodesource の node を残して失敗する", async () => {
  const { root, run, apt, left } = await machine({ installed: false, nodejs: "installed 22.23.5-1nodesource1" });

  expect(run().status).not.toBe(0);
  expect(apt()).toBe("");
  expect(left()).toEqual(NODESOURCE_FILES);
  expect(readFileSync(join(root, "usr/local/bin/node"), "utf8")).toBe("a node someone put here before");
});

it.each(["installed 18.19.1+dfsg-6ubuntu5", "config-files 22.23.5-1nodesource1"])("nodesource の入っている nodejs でなければ外さない: %s", async (nodejs) => {
  const { run, apt } = await machine({ installed: true, nodejs });

  expect(run().status).toBe(0);
  expect(apt()).toBe("");
});
