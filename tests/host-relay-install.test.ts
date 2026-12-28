import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it, onTestFinished } from "vitest";
import { BOARD_RELAY_PORT } from "../src/board-relay.js";
import { tempDir } from "./temp-dir.js";

/** Mac で打つ1コマンド(#2712)。`curl | bash` と同じく script を stdin から渡す。`limactl shell` の stub は VM の代わりに手元の
 *  この checkout でコマンドを走らせるので、secret と束ねた relay は本物が作る。launchctl・brew・curl は記録だけ取る。 */
const ROOT = join(import.meta.dirname, "..");
const LABEL = "dev.tidepool.host-relay";

const STUBS = {
  limactl: `
case "$1" in
  list) echo "$VM_STATUS" ;;
  shell) cat > /dev/null; HOME="$VM_HOME" PATH="$VM_PATH" exec bash -c "$6" ;;
esac`,
  brew: `
case "$*" in
  --prefix) echo "$BREW_PREFIX" ;;
  "install node") mkdir -p "$BREW_PREFIX/bin"; touch "$BREW_PREFIX/bin/node" "$BREW_PREFIX/bin/npx"; chmod +x "$BREW_PREFIX"/bin/* ;;
esac`,
  // 載っている job への bootstrap は、本物と同じく失敗する
  launchctl: `
case "$1" in
  print) [ -e "$HOME/loaded" ] ;;
  bootout) rm "$HOME/loaded" ;;
  bootstrap) [ ! -e "$HOME/loaded" ] && touch "$HOME/loaded" ;;
esac`,
  curl: `echo "$RELAY_ANSWERS"`,
  sleep: "",
};

async function mac(env: Record<string, string> = {}) {
  const home = await tempDir("tidepool-relay-install-");
  const at = (...path: string[]) => join(home, ...path);
  mkdirSync(at("bin"));
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(at("bin", name), `#!/bin/bash\necho "${name} $*" >> "$HOME/commands"\n${body}\n`, { mode: 0o755 });
  }
  mkdirSync(at("vm", "board"), { recursive: true });
  mkdirSync(at("vm", ".tidepool"));
  writeFileSync(at("vm", "board", "home-id"), "id\n");
  writeFileSync(at("vm", ".tidepool", "env"), 'export TIDEPOOL_HOME="$HOME/board"\n');
  symlinkSync(ROOT, at("vm", "tidepool"));
  const install = () => {
    writeFileSync(at("commands"), "");
    const { status, stdout, stderr } = spawnSync("bash", [], {
      input: readFileSync(join(ROOT, "scripts", "host-relay-install.sh")),
      encoding: "utf8",
      env: {
        HOME: home,
        PATH: `${at("bin")}:/usr/bin:/bin`,
        VM_HOME: at("vm"),
        VM_PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        VM_STATUS: "Running",
        BREW_PREFIX: at("brew"),
        RELAY_ANSWERS: "401",
        ...env,
      },
    });
    return { status, output: stdout + stderr, commands: readFileSync(at("commands"), "utf8") };
  };
  const read = (...path: string[]) => readFileSync(at(...path), "utf8");
  return { at, read, install, relayDir: at(".tidepool", "host-relay"), plist: at("Library", "LaunchAgents", `${LABEL}.plist`) };
}

it("1回で、盤面の家に作った secret を Mac へ運び、版を固定した例の載った設定を置き、relay を launchd に載せる", async () => {
  const { read, install, relayDir, plist, at } = await mac();

  const { status, output, commands } = install();

  expect(output).toContain("http://host.lima.internal:4591/");
  expect(status).toBe(0);
  const secret = read("vm", "board", "host-relay-secret").trim();
  expect(read(".tidepool", "host-relay", "secret").trim()).toBe(secret);
  expect(statSync(join(relayDir, "secret")).mode & 0o777).toBe(0o600);
  expect(output + commands).not.toContain(secret);
  expect(read(".tidepool", "host-relay", "config.yaml")).toMatch(/^# [\w-]+: npx -y \S+@\d+\.\d+\.\d+$/m);
  expect(commands).toContain(`launchctl bootstrap gui/${process.getuid!()} ${plist}\n`);
  // Lima は VM の中の relay の port を Mac の同じ番号へ転送する
  expect(BOARD_RELAY_PORT).not.toBe(4591);
  const strings = [...readFileSync(plist, "utf8").matchAll(/<string>(.*)<\/string>/g)].map(([, value]) => value);
  expect(strings.slice(0, 7)).toEqual([
    LABEL,
    at("brew", "bin", "node"),
    join(relayDir, "host-relay.cjs"),
    join(relayDir, "config.yaml"),
    join(relayDir, "secret"),
    "4591",
    // launchd の既定の PATH には Homebrew が無い
    `${at("brew", "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`,
  ]);
});

it.runIf(process.platform === "darwin")("書く plist は launchd が読める形をしている", async () => {
  const { install, plist } = await mac();
  install();

  expect(execFileSync("plutil", ["-lint", plist], { encoding: "utf8" })).toContain("OK");
});

it("運んだ relay は、checkout も node_modules も無い所で、置いたままの設定(サーバ無し)で動く", async () => {
  const { install, relayDir } = await mac();
  install();

  const relay = spawn(process.execPath, ["host-relay.cjs", "config.yaml", "secret", "0"], { cwd: relayDir, stdio: ["ignore", "pipe", "inherit"] });
  onTestFinished(() => void relay.kill());
  const [line] = await once(createInterface({ input: relay.stdout }), "line");

  expect((await fetch(String(line).match(/http:\S+/)![0])).status).toBe(401);
});

it("もう1度打つと、書き換えた設定と secret はそのままで、relay を起こし直す", async () => {
  const { read, install, relayDir } = await mac();
  install();
  const secret = read(".tidepool", "host-relay", "secret");
  writeFileSync(join(relayDir, "config.yaml"), "mine: npx -y mine@1.0.0\n");

  const { status, commands } = install();

  expect(status).toBe(0);
  expect(read(".tidepool", "host-relay", "config.yaml")).toBe("mine: npx -y mine@1.0.0\n");
  expect(read(".tidepool", "host-relay", "secret")).toBe(secret);
  expect(commands).not.toContain("brew install");
  expect(commands.indexOf("launchctl bootout")).toBeLessThan(commands.indexOf("launchctl bootstrap"));
  expect(commands).toContain("launchctl bootout");
});

it("Homebrew の node が relay を動かせない古さなら入れ直す", async () => {
  const { at, install } = await mac();
  mkdirSync(at("brew", "bin"), { recursive: true });
  for (const name of ["node", "npx"]) writeFileSync(at("brew", "bin", name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

  expect(install().commands).toContain("brew install node\n");
});

it.each([
  ["VM が無い", { VM_STATUS: "" }, "mac-install.sh"],
  ["VM が止まっている", { VM_STATUS: "Stopped" }, "limactl start tidepool"],
])("%sなら、することを言って何も置かずに止まる", async (_name, env, says) => {
  const { install } = await mac(env);

  const { status, output, commands } = install();

  expect(status).toBe(1);
  expect(output).toContain(says);
  expect(commands).not.toContain("launchctl");
});

it("載せた relay が答えなければ、log の場所を言って失敗する", async () => {
  const { install, relayDir } = await mac({ RELAY_ANSWERS: "000" });

  const { status, output } = install();

  expect(status).toBe(1);
  expect(output).toContain(join(relayDir, "relay.log"));
});
