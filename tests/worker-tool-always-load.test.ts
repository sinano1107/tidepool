import { afterEach, expect, it } from "vitest";
import { boardReaders } from "./board-term-check.js";
import { bootTidepool, managementMcpClient, mcpClient, type Tidepool } from "./harness.js";

/** ADR 0467 決定4: Claude は `_meta["anthropic/alwaysLoad"]` の付いた tool を遅らせない —— worker の面の記述は呼ぶ前に全文で届く。 */
let t: Tidepool;
afterEach(() => t?.stop());

type Client = Awaited<ReturnType<typeof mcpClient>>;
async function listed(client: Client) {
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
  }
}

it("worker MCP の tools/list は、どの読み手の task でもすべての tool に anthropic/alwaysLoad: true を載せる", async () => {
  t = await bootTidepool();
  const unmarked: string[] = [];
  for (const [reader, task] of [["no task", null] as const, ...boardReaders(t.db, t.clock.now())]) {
    const tools = await listed(await mcpClient(t.mcpBaseUrl, task?.id ?? undefined));
    expect(tools.length).toBeGreaterThan(0);
    unmarked.push(...tools.filter((tool) => tool._meta?.["anthropic/alwaysLoad"] !== true).map((tool) => `${reader}: ${tool.name}`));
  }
  expect(unmarked).toEqual([]);
});

it("management MCP の tool には anthropic/alwaysLoad を載せない —— 人間の client に毎回記述が載る(ADR 0467 の退けた形)", async () => {
  t = await bootTidepool();
  const tools = await listed(await managementMcpClient(t.baseUrl));
  expect(tools.length).toBeGreaterThan(0);
  expect(tools.filter((tool) => tool._meta?.["anthropic/alwaysLoad"] !== undefined).map((tool) => tool.name)).toEqual([]);
});
