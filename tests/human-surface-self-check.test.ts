import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { checkHumanSurfaceRefusesAnonymous } from "../src/containment.js";

const URL = "http://127.0.0.1:4589/api/tasks";

/** fetch のシーム(ADR 0027 と同じ posture): 実リスナーを起こさずに、返ってきた
 *  「形」だけを変えて自己検査の判定を駆動する。組み上がった実物を撃つ側は
 *  tests/containment-pickup-gate.test.ts が実ポートで受け持つ。接続の使い回しは
 *  この形に現れないので、その1件だけは実際の HTTP サーバーに撃つ。 */
const responds = (status: number) => (async () => new Response("", { status })) as typeof fetch;

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
});

it("401 だけが合格 — 無認証が実際に断られたことの唯一の証拠(ADR 0036)", async () => {
  expect(await checkHumanSurfaceRefusesAnonymous(URL, responds(401))).toEqual({ available: true });
});

// 「200 でなければ合格」にはしない。404 や 500 は、認証が外れたうえに穴が別の
// パスに移った・盤面が壊れた、という状態を通してしまう(canary と同じ立場)。
it.each([200, 204, 403, 404, 500])("%i は不成立 — 401 以外は測れていない", async (status) => {
  const result = await checkHumanSurfaceRefusesAnonymous(URL, responds(status));
  expect(result.available).toBe(false);
  // 観測された実際の形が残る: 人間はこれを読んでどちらの半分が壊れたか判断する
  expect(result.available === false && result.reason).toContain(String(status));
});

it("接続できなければ不成立 — 「測れなかった」は「無事」ではない", async () => {
  const refused = (async () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:4589");
  }) as typeof fetch;

  const result = await checkHumanSurfaceRefusesAnonymous(URL, refused);
  expect(result.available).toBe(false);
  expect(result.available === false && result.reason).toContain("ECONNREFUSED");
});

// fetch の失敗は message が常に "fetch failed" で、何が起きたかは cause だけが持つ。
it("接続できなかった理由には cause の code と message が残る", async () => {
  const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
  const dropped = (async () => {
    throw new TypeError("fetch failed", { cause });
  }) as typeof fetch;

  const result = await checkHumanSurfaceRefusesAnonymous(URL, dropped);
  expect(result.available === false && result.reason).toContain(
    "(TypeError: fetch failed; cause: UND_ERR_SOCKET: other side closed)",
  );
});

// 詰まった fetch を待ち続けると poll ごと止まり、「止まっている理由が出ないまま
// 盤面が沈黙する」という fail-closed より悪い状態になる(sandbox.ts の各 probe が
// CAPABILITY_PROBE_TIMEOUT_MS を持つのと同じ理由)。
it("応答しないリスナーは上限で打ち切って不成立にする", async () => {
  const hangs = ((_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })) as unknown as typeof fetch;

  const result = await checkHumanSurfaceRefusesAnonymous(URL, hangs);
  expect(result.available).toBe(false);
  expect(result.available === false && result.reason).toContain("could not probe");
}, 10_000);

it("検査は毎回新しい接続で撃つ — 前の検査の接続が閉じたことを不成立と読まない", async () => {
  const connections = new Set<unknown>();
  const listener = createServer((req, res) => {
    connections.add(req.socket);
    res.writeHead(401).end("{}");
  });
  server = listener;
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/api/tasks`;

  expect(await checkHumanSurfaceRefusesAnonymous(url)).toEqual({ available: true });
  // event loop を1周させる: 続けて撃つと、使い回す実装でも接続が2本になって通る
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(await checkHumanSurfaceRefusesAnonymous(url)).toEqual({ available: true });

  expect(connections.size).toBe(2);
});
