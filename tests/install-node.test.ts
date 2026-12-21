import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "./temp-dir.js";

/** VM の provision が撃つ node の導入(ADR 0520 決定3): 公式の tarball を pin のファイルの sha256 で確かめてから、版に依らない
 *  1つの dir に置く。テストは配布元と置き場所を差し替え、手元で作った tarball を入れさせる。 */
const SCRIPT = join(import.meta.dirname, "..", "scripts", "install-node.sh");
const VERSION = "9.9.9";

/** `v<version>` を答える node を1つ持つ tarball を、両 arch の公式の名前で `dist/v<version>/` に置く。 */
async function fakeRelease(): Promise<{ base: string; sha256: string }> {
  const dir = await tempDir("tidepool-node-release-");
  const top = `node-v${VERSION}-linux-arm64`;
  mkdirSync(join(dir, top, "bin"), { recursive: true });
  writeFileSync(join(dir, top, "bin", "node"), `#!/bin/sh\necho v${VERSION}\n`, { mode: 0o755 });
  const dist = join(dir, "dist", `v${VERSION}`);
  mkdirSync(dist, { recursive: true });
  const tarball = join(dist, `node-v${VERSION}-linux-arm64.tar.gz`);
  execFileSync("tar", ["-czf", tarball, "-C", dir, top]);
  copyFileSync(tarball, join(dist, `node-v${VERSION}-linux-x64.tar.gz`));
  return { base: `file://${join(dir, "dist")}`, sha256: createHash("sha256").update(readFileSync(tarball)).digest("hex") };
}

/** pin のファイルと、それが揃うべき `.nvmrc` を同じ dir に置く。 */
async function pinFiles(sha256: string, nvmrc = VERSION): Promise<{ pin: string; nvmrc: string }> {
  const dir = await tempDir("tidepool-node-pin-");
  writeFileSync(join(dir, "board-node-version"), `version=${VERSION}\nlinux_arm64=${sha256}\nlinux_amd64=${sha256}\n`);
  writeFileSync(join(dir, ".nvmrc"), `${nvmrc}\n`);
  return { pin: join(dir, "board-node-version"), nvmrc: join(dir, ".nvmrc") };
}

const install = (files: { pin: string; nvmrc: string }, dir: string, base: string) =>
  spawnSync("bash", [SCRIPT, files.pin, dir, files.nvmrc], { encoding: "utf8", env: { ...process.env, NODE_DOWNLOAD_BASE: base } });

const nodeVersion = (dir: string) => execFileSync(join(dir, "bin", "node"), ["--version"], { encoding: "utf8" });

/** 盤面の node の置き場。まだ無い親 dir の下に置かせる。 */
const target = async () => join(await tempDir("tidepool-node-prefix-"), "lib", "board-node");

it("sha256 の合う tarball の node を版に依らない <dir>/bin/node に置き、2回目は落とさずに何もしない", async () => {
  const { base, sha256 } = await fakeRelease();
  const files = await pinFiles(sha256);
  const dir = await target();

  const first = install(files, dir, base);
  const second = install(files, dir, "file:///nowhere");

  expect(first.status).toBe(0);
  expect(nodeVersion(dir)).toBe(`v${VERSION}\n`);
  expect(second.status).toBe(0);
});

it("入っている node の版が違えば入れ直す", async () => {
  const { base, sha256 } = await fakeRelease();
  const dir = await target();
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin", "node"), "#!/bin/sh\necho v22.17.1\n", { mode: 0o755 });
  writeFileSync(join(dir, "stale"), "");

  expect(install(await pinFiles(sha256), dir, base).status).toBe(0);
  expect(nodeVersion(dir)).toBe(`v${VERSION}\n`);
  expect(existsSync(join(dir, "stale"))).toBe(false);
});

it("sha256 が合わなければ失敗し、何も置かず、入っている node も残す", async () => {
  const { base } = await fakeRelease();
  const dir = await target();
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin", "node"), "#!/bin/sh\necho v22.17.1\n", { mode: 0o755 });

  const result = install(await pinFiles("0".repeat(64)), dir, base);

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("does not match the sha256 in");
  expect(nodeVersion(dir)).toBe("v22.17.1\n");

  const fresh = await target();
  expect(install(await pinFiles("0".repeat(64)), fresh, base).status).not.toBe(0);
  expect(existsSync(fresh)).toBe(false);
});

it("pin の版が揃うべき版のファイル(.nvmrc)と食い違えば、失敗し何も置かない", async () => {
  const { base, sha256 } = await fakeRelease();
  const dir = await target();

  const result = install(await pinFiles(sha256, "22.23.5"), dir, base);

  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("22.23.5");
  expect(existsSync(dir)).toBe(false);
});

it("揃うべき版のファイルを渡さなければ、pin の版だけで入れる", async () => {
  const { base, sha256 } = await fakeRelease();
  const dir = await target();
  const { pin } = await pinFiles(sha256, "22.23.5");

  const result = spawnSync("bash", [SCRIPT, pin, dir], { encoding: "utf8", env: { ...process.env, NODE_DOWNLOAD_BASE: base } });

  expect(result.status).toBe(0);
  expect(nodeVersion(dir)).toBe(`v${VERSION}\n`);
});
