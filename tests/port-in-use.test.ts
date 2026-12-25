import { type AddressInfo, createServer, type Server } from "node:net";
import { afterEach, beforeEach, expect, it } from "vitest";
import { PortInUseError } from "../src/server.js";
import { bootTidepool } from "./harness.js";

async function listen(on: number): Promise<Server> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(on, "127.0.0.1", resolve));
  return server;
}
const portOf = (server: Server) => (server.address() as AddressInfo).port;
const close = (server: Server) => new Promise((resolve) => server.close(resolve));

let occupant: Server;
let port: number;
beforeEach(async () => {
  occupant = await listen(0);
  port = portOf(occupant);
});
afterEach(() => close(occupant));

// ADR 0436 決定6: port は env で分け、listen の失敗は名前の付いた停止になる
it("人間面の port が使用中なら、その port を言う名前の付いたエラーで起動を拒む", async () => {
  const refused = await bootTidepool({ port }).catch((err: unknown) => err);

  expect(refused).toBeInstanceOf(PortInUseError);
  expect((refused as Error).message).toContain(`human surface port ${port} is already in use`);
});

it("Worker MCP の port が使用中なら、その port を言う名前の付いたエラーで起動を拒む", async () => {
  const probe = await listen(0);
  const humanPort = portOf(probe);
  await close(probe);

  const refused = await bootTidepool({ port: humanPort, mcpPort: port }).catch((err: unknown) => err);

  expect(refused).toBeInstanceOf(PortInUseError);
  expect((refused as Error).message).toContain(`Worker MCP port ${port} is already in use`);
  // 先に bind した人間面の port は、拒んだ後にもう一度 listen できる
  await close(await listen(humanPort));
});
