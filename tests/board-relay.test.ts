import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { type BoardHomePlaces, resolveBoardPlaces } from "../src/board-home.js";
import { ensureRelaySecret, startBoardRelay } from "../src/board-relay.js";
import { alive, answerOf, FAKE, send } from "./host-relay-client.js";
import { tempDir } from "./temp-dir.js";

const ROOT = join(import.meta.dirname, "..");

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

/** relay を起こすだけの盤面の process。 */
function startBoard(places: BoardHomePlaces, port: number): { board: ChildProcess; said: () => string } {
  const board = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { startBoardRelay } from "./src/board-relay.ts";
    startBoardRelay(${JSON.stringify(places)}, ${port});
    setInterval(() => {}, 1000);
  `], { cwd: ROOT, stdio: ["ignore", "ignore", "pipe"] });
  onTestFinished(() => void board.kill("SIGKILL"));
  let stderr = "";
  board.stderr!.on("data", (chunk) => (stderr += chunk));
  return { board, said: () => stderr };
}

it("家に relay の設定がある盤面は relay を起こし、盤面が落ちれば relay も上流も終わる", async () => {
  const places = await boardHome();
  const port = await freePort();
  writeFileSync(places.hostRelayConfig, `fake: ${FAKE}\n`);
  const { board } = startBoard(places, port);
  const inspect = async () => {
    const authorization = `Bearer ${readFileSync(places.hostRelaySecretFile, "utf8").trim()}`;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "inspect" } });
    return JSON.parse(await answerOf(await send(`http://127.0.0.1:${port}/fake`, authorization, body))).result.pid as number;
  };
  const pid = await expect.poll(inspect, { timeout: 4000 }).toBeGreaterThan(0).then(inspect);

  board.kill("SIGKILL");

  await expect.poll(() => fetch(`http://127.0.0.1:${port}/`).catch(() => "closed"), { timeout: 4000 }).toBe("closed");
  await expect.poll(() => alive(pid), { timeout: 4000 }).toBe(false);
});

it("relay が起動を拒んでも盤面は続き、理由を log に残す", async () => {
  const places = await boardHome();
  writeFileSync(places.hostRelayConfig, "- not a server line\n");

  const { board, said } = startBoard(places, await freePort());

  await expect.poll(said, { timeout: 4000 }).toContain("the board runs without its host relay");
  expect(said()).toContain("one `name: command` line per server");
  expect([board.exitCode, board.signalCode]).toEqual([null, null]);
});

it("secret が使えなくても、盤面は続く", async () => {
  const places = await boardHome();
  writeFileSync(places.hostRelayConfig, `fake: ${FAKE}\n`);
  writeFileSync(places.hostRelaySecretFile, "");

  expect(startBoardRelay(places, await freePort())).toBeUndefined();
});
