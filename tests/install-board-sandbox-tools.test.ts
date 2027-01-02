import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "./temp-dir.js";

/** 盤面の sandbox が要る host の物の導入(ADR 0556 決定4・5・8)。PATH には、渡した OS の道具と shell の基本のコマンドだけを置く。apt-get と curl は撃たれた
 *  引数を記録する偽物で、curl は手元で作った package を渡す。偽の playwright-core は、`install` で Chromium の代わりを置く。 */
const SCRIPT = join(import.meta.dirname, "..", "scripts", "install-board-sandbox-tools.sh");
const COMMANDS = ["cat", "dirname", "find", "gzip", "install", "ln", "mkdir", "mktemp", "mv", "rm", "tar", "uname"];
const TOOLS = ["rg", "bwrap", "socat"];

async function host(present: readonly string[] = TOOLS) {
  const dir = await tempDir("tidepool-sandbox-tools-");
  const [bin, root, checkout, registry] = ["bin", "root", "checkout", "registry"].map((name) => join(dir, name)) as [string, string, string, string];
  const log = join(dir, "log");
  for (const made of [bin, registry, join(checkout, "scripts"), join(root, "usr/local/lib/tidepool/board-node/bin")]) mkdirSync(made, { recursive: true });
  for (const tool of present) symlinkSync("/bin/sh", join(bin, tool));
  for (const name of COMMANDS) symlinkSync(execFileSync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } }).trim(), join(bin, name));
  writeFileSync(join(bin, "apt-get"), `#!/bin/bash\necho "apt-get $*" >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
  // curl -fsSL -o <file> <url>
  writeFileSync(join(bin, "curl"), `#!/bin/bash\necho "curl \${4##*/}" >> ${JSON.stringify(log)}\ncat ${JSON.stringify(registry)}/"\${4##*/}" > "$3"\n`, { mode: 0o755 });
  symlinkSync(process.execPath, join(root, "usr/local/lib/tidepool/board-node/bin/node"));
  copyFileSync(SCRIPT, join(checkout, "scripts", "install-board-sandbox-tools.sh"));

  /** `files` を持つ package を registry に置き、lock の1行を返す。 */
  const publish = (file: string, files: Record<string, string>) => {
    const made = join(registry, `${file}.d`, "package");
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(made, path, ".."), { recursive: true });
      writeFileSync(join(made, path), text);
    }
    execFileSync("tar", ["-czf", join(registry, file), "-C", join(made, ".."), "package"]);
    return { resolved: `https://registry.example/-/${file}`, integrity: `sha512-${createHash("sha512").update(readFileSync(join(registry, file))).digest("base64")}` };
  };
  /** checkout の lock を、この版の engine と Playwright にする。`breaks` なら、Playwright は Chromium を置いた後に失敗する。 */
  const pin = (version: string, { breaks = false } = {}) => {
    const cli = `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(log)}, "playwright " + process.argv.slice(2).join(" ") + "\\n");
const dir = process.env.PLAYWRIGHT_BROWSERS_PATH + "/chromium_headless_shell-${version}/chrome-linux";
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(dir + "/headless_shell", "#!/bin/sh\\necho chromium ${version}\\n", { mode: 0o755 });
process.exit(${breaks ? 1 : 0});`;
    const engine = publish(`cli-${version}.tgz`, { "bin/agent-browser": `#!/bin/sh\necho engine ${version}\n` });
    const packages = { "node_modules/playwright-core": publish(`playwright-core-${version}.tgz`, { "cli.js": cli }), "node_modules/@agent-browser/cli-linux-arm64-gnu": engine, "node_modules/@agent-browser/cli-linux-x64-gnu": engine };
    writeFileSync(join(checkout, "package-lock.json"), JSON.stringify({ packages }));
    return packages;
  };
  const lib = join(root, "usr/local/lib/tidepool");
  const browser = join(lib, "board-sandbox-browser");
  return {
    lib, browser, checkout, pin,
    /** 走らせて、終わりの code と、撃たれたもの。 */
    install: () => {
      writeFileSync(log, "");
      const { status, stderr } = spawnSync("/bin/bash", [join(checkout, "scripts", "install-board-sandbox-tools.sh")], { encoding: "utf8", env: { PATH: bin, BOARD_SANDBOX_TOOLS_TEST_ROOT: root } });
      return { status, stderr, did: readFileSync(log, "utf8").split("\n").filter(Boolean) };
    },
    /** 置かれたものを走らせた答え。無ければ undefined。 */
    runs: (name: "chromium" | "agent-browser") => (existsSync(join(browser, name)) ? execFileSync(join(browser, name), { encoding: "utf8" }).trim() : undefined),
  };
}

it("無い OS の道具だけを入れる", async () => {
  const some = await host(["bwrap", "socat"]);
  some.pin("1");
  expect(some.install().did.slice(0, 2)).toEqual(["apt-get update", "apt-get install -y ripgrep"]);
  const none = await host([]);
  none.pin("1");
  expect(none.install().did.slice(0, 2)).toEqual(["apt-get update", "apt-get install -y ripgrep bubblewrap socat"]);
});

it("lock の版の engine と、その Playwright の Chromium を共有ライブラリとフォントごと入れ、2回目は network に出ない", async () => {
  const { pin, install, runs } = await host();
  pin("1");
  const first = install();
  expect(first).toMatchObject({ status: 0, did: ["curl playwright-core-1.tgz", "curl cli-1.tgz", "playwright install --with-deps --only-shell --no-progress chromium"] });
  expect([runs("chromium"), runs("agent-browser")]).toEqual(["chromium 1", "engine 1"]);
  expect(install()).toMatchObject({ status: 0, did: [] });
});

it("lock の版が変われば入れ直し、前の版を残さない", async () => {
  const { lib, browser, pin, install, runs } = await host();
  pin("1");
  install();
  pin("2");
  expect(install().status).toBe(0);
  expect([runs("chromium"), runs("agent-browser")]).toEqual(["chromium 2", "engine 2"]);
  expect(readdirSync(join(browser, "browsers"))).toEqual(["chromium_headless_shell-2"]);
  expect(readdirSync(lib).sort()).toEqual(["board-node", "board-sandbox-browser"]);
});

it("途中で失敗した導入は、入ったことにならず、前の版も残す。次の回が入れ直す", async () => {
  const { lib, browser, pin, install, runs } = await host();
  mkdirSync(`${browser}.Killed`); // 片付けも走らずに殺された回の残り
  pin("1", { breaks: true });
  expect(install().status).not.toBe(0);
  expect(readdirSync(lib)).toEqual(["board-node"]);
  pin("1");
  expect(install().status).toBe(0);
  pin("2", { breaks: true });
  expect(install().status).not.toBe(0);
  expect(runs("chromium")).toBe("chromium 1");
  expect(readdirSync(lib).sort()).toEqual(["board-node", "board-sandbox-browser"]);
  pin("2");
  expect(install().status).toBe(0);
  expect(runs("chromium")).toBe("chromium 2");
});

it("落とした package が lock の integrity と合わなければ、中のものを走らせずに失敗する", async () => {
  const { checkout, lib, pin, install } = await host();
  const packages = pin("1");
  packages["node_modules/playwright-core"].integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
  writeFileSync(join(checkout, "package-lock.json"), JSON.stringify({ packages }));
  const { status, stderr, did } = install();
  expect(status).not.toBe(0);
  expect(stderr).toContain("playwright-core-1.tgz does not match the integrity in package-lock.json");
  expect(did).toEqual(["curl playwright-core-1.tgz"]);
  expect(readdirSync(lib)).toEqual(["board-node"]);
});

// 版は、engine の名前で引く lock の entry が1つでも消えると導入ごと失敗する
it("この checkout の lock は、Playwright と、Linux の両方の arch の engine を integrity つきで固定している", () => {
  const { packages } = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package-lock.json"), "utf8"));
  for (const name of ["playwright-core", "@agent-browser/cli-linux-arm64-gnu", "@agent-browser/cli-linux-x64-gnu"]) {
    expect(packages[`node_modules/${name}`]).toMatchObject({ resolved: expect.stringMatching(/^https:\/\/registry\.npmjs\.org\//), integrity: expect.stringMatching(/^sha512-/) });
  }
});
