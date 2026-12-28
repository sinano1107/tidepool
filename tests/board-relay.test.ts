import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { resolveBoardPlaces } from "../src/board-home.js";
import { ensureRelaySecret, startBoardRelay } from "../src/board-relay.js";
import { tempDir } from "./temp-dir.js";

const ROOT = join(import.meta.dirname, "..");
const FAKE = `${process.execPath} ${join(import.meta.dirname, "fixtures", "fake-stdio-mcp.mjs")}`;

const boardHome = async () => resolveBoardPlaces({ TIDEPOOL_HOME: await tempDir("tidepool-board-relay-") });

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

it("共有 secret は mode 600 で1度だけ作り、次からは同じものを返す", async () => {
  const { hostRelaySecretFile } = await boardHome();

  const secret = ensureRelaySecret(hostRelaySecretFile);

  expect(secret.length).toBeGreaterThanOrEqual(32);
  expect(statSync(hostRelaySecretFile).mode & 0o777).toBe(0o600);
  expect(ensureRelaySecret(hostRelaySecretFile)).toBe(secret);
});

it("空の secret のファイルは使わず、直し方を言って拒む", async () => {
  const { hostRelaySecretFile } = await boardHome();
  writeFileSync(hostRelaySecretFile, "\n");

  expect(() => ensureRelaySecret(hostRelaySecretFile)).toThrow(`delete ${hostRelaySecretFile}`);
});

it("家に relay の設定が無い盤面は、relay も secret も作らない", async () => {
  const places = await boardHome();

  expect(startBoardRelay(places, await freePort())).toBeUndefined();
  expect(existsSync(places.hostRelaySecretFile)).toBe(false);
});

it("家に relay の設定がある盤面は relay を起こし、盤面が落ちれば relay も上流も終わる", async () => {
  const places = await boardHome();
  const port = await freePort();
  writeFileSync(places.hostRelayConfig, `fake: ${FAKE}\n`);
  const board = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { startBoardRelay } from "./src/board-relay.ts";
    startBoardRelay(${JSON.stringify(places)}, ${port});
    setInterval(() => {}, 1000);
  `], { cwd: ROOT, stdio: "ignore" });
  onTestFinished(() => void board.kill("SIGKILL"));
  const inspect = async () => {
    const body = await (await fetch(`http://127.0.0.1:${port}/fake`, {
      method: "POST",
      headers: { authorization: `Bearer ${readFileSync(places.hostRelaySecretFile, "utf8").trim()}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "inspect" } }),
    })).text();
    return JSON.parse(body.split("\n").find((line) => line.startsWith("data: "))!.slice("data: ".length)).result.pid as number;
  };
  const pid = await expect.poll(inspect, { timeout: 4000 }).toBeGreaterThan(0).then(inspect);

  board.kill("SIGKILL");

  await expect.poll(() => fetch(`http://127.0.0.1:${port}/`).catch(() => "closed"), { timeout: 4000 }).toBe("closed");
  await expect.poll(() => {
    try {
      return process.kill(pid, 0);
    } catch {
      return "ended";
    }
  }, { timeout: 4000 }).toBe("ended");
});

it("relay が起動を拒んでも、盤面は続く", async () => {
  const places = await boardHome();
  writeFileSync(places.hostRelayConfig, "- not a server line\n");

  const relay = startBoardRelay(places, await freePort())!;

  expect(await once(relay, "exit")).toEqual([1, null]);
});

it("secret が使えなくても、盤面は続く", async () => {
  const places = await boardHome();
  writeFileSync(places.hostRelayConfig, `fake: ${FAKE}\n`);
  writeFileSync(places.hostRelaySecretFile, "");

  expect(startBoardRelay(places, await freePort())).toBeUndefined();
});
