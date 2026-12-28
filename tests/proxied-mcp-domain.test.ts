import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { type ProxiedMcpInputs, proxiedMcpSurface, readProxiedEndpoints } from "../src/proxied-mcp.js";
import type { AuthorityProfile } from "../src/registry.js";
import { registerTask } from "../src/tasks.js";
import { HUMAN_WEBUI } from "./harness.js";
import { tempDir } from "./temp-dir.js";

// 代理 MCP の純粋な計算: 面(付与 ∩ 上限)と、盤面の家の設定の読み。役ごとの上限の値は role.test.ts、付与の文法は registry.test.ts、
// 配線と転送は proxied-mcp.test.ts が言う。
const WIDE: AuthorityProfile = { name: "wide", guidance: "", assignable_to: [], merge: "escalate", outward_ceiling: "workspace_or_host_write" };
const CLASSES = { look: "read", note: "external_append", edit: "external_write", save: "workspace_or_host_write" } as const;

function surface(type: "work" | "review", inputs: Partial<ProxiedMcpInputs> = {}) {
  const db = openDb(":memory:");
  const task = registerTask(db, { type, title: "t", purpose: "p", completion_criteria: "c" }, new Date(0), ...HUMAN_WEBUI);
  return proxiedMcpSurface(db, task, {
    requested: { blender: ["look", "note", "edit", "save"] },
    profile: WIDE,
    servers: { blender: { operator: "self", shared: false, tools: CLASSES } },
    endpoints: { blender: { url: "http://127.0.0.1:1/blender" } },
    ...inputs,
  });
}

it("面に出るのは、付与のうち分類が外向きの上限と役の上限の両方に収まる tool だけ(ADR 0450 決定4・5)", () => {
  expect(surface("work")).toEqual([{ server: "blender", tools: ["look", "note", "edit", "save"] }]);
  expect(surface("work", { requested: { blender: ["note"] } })).toEqual([{ server: "blender", tools: ["note"] }]);
  expect(surface("work", { profile: { ...WIDE, outward_ceiling: "external_write" } })).toEqual([{ server: "blender", tools: ["look", "note", "edit"] }]);
  expect(surface("review")).toEqual([{ server: "blender", tools: ["look", "note"] }]);
});

it("定義に無い tool の付与は、分類を省いた tool と同じく最も強い分類で扱う", () => {
  const requested = { blender: ["look", "unlisted"] };
  expect(surface("work", { requested })).toEqual([{ server: "blender", tools: ["look", "unlisted"] }]);
  expect(surface("review", { requested })).toEqual([{ server: "blender", tools: ["look"] }]);
});

it.each<[string, Partial<ProxiedMcpInputs>]>([
  ["付与の無い agent", { requested: undefined }],
  ["この盤面に URL の無いサーバ", { endpoints: {} }],
  ["registry に定義の無いサーバ", { servers: {} }],
  ["上限に収まる tool が1本も無いサーバ", { requested: { blender: ["save"] }, profile: { ...WIDE, outward_ceiling: "read" } }],
  // workspace の受容の欄は #2713 —— 受容を書けない間、第三者のサーバはどの workspace にも出さない
  ["運営者が第三者のサーバ", { servers: { blender: { operator: "third_party", shared: true, tools: CLASSES } } }],
])("%sは面に出ない", (_, inputs) => {
  expect(surface("work", inputs)).toEqual([]);
});

async function home(files: { urls?: string; tokens?: string; mode?: number; relaySecret?: string }) {
  const dir = await tempDir("tidepool-proxied-");
  const places = { proxiedMcpFile: join(dir, "urls"), proxiedMcpTokensFile: join(dir, "tokens"), hostRelaySecretFile: join(dir, "relay") };
  if (files.urls !== undefined) writeFileSync(places.proxiedMcpFile, files.urls);
  if (files.tokens !== undefined) writeFileSync(places.proxiedMcpTokensFile, files.tokens, { mode: files.mode ?? 0o600 });
  if (files.relaySecret !== undefined) writeFileSync(places.hostRelaySecretFile, files.relaySecret, { mode: 0o600 });
  return places;
}

it("名前 → URL を家の設定から、資格情報を token の file から読み、host relay の URL には盤面の共有 secret を付ける", async () => {
  const places = await home({
    urls: [
      "docs: https://docs.example/mcp",
      "open: https://open.example/mcp",
      "blender: http://host.lima.internal:4591/blender",
      "context7: http://127.0.0.1:4600/context7",
      "other: http://127.0.0.1:4592/other",
    ].join("\n"),
    tokens: "docs: docs-token\n",
    relaySecret: "relay-secret\n",
  });
  expect(readProxiedEndpoints(places, 4600)).toEqual({
    docs: { url: "https://docs.example/mcp", token: "docs-token" },
    open: { url: "https://open.example/mcp" },
    blender: { url: "http://host.lima.internal:4591/blender", token: "relay-secret" },
    context7: { url: "http://127.0.0.1:4600/context7", token: "relay-secret" },
    other: { url: "http://127.0.0.1:4592/other" },
  });
});

it("設定の無い家は、どのサーバの URL も持たない", async () => {
  expect(readProxiedEndpoints(await home({}), 4592)).toEqual({});
});

it.each([
  ["他人が読める token の file", { urls: "docs: https://docs.example/mcp\n", tokens: "docs: SECRET\n", mode: 0o644 }, "mode 600"],
  ["YAML として読めない token の file", { urls: "docs: https://docs.example/mcp\n", tokens: "docs: [SECRET\n" }, "tokens"],
  ["URL でない値", { urls: "docs: docs.example\n" }, "docs"],
  ["HTTP でない URL", { urls: "docs: file:///etc/passwd\n" }, "docs"],
])("%sがあれば、理由を盤面の log に書いてどの代理サーバも使わない(token は log に出さない)", async (_, files, reason) => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(readProxiedEndpoints(await home(files), 4592)).toEqual({});
  const logged = error.mock.calls.flat().join(" ");
  expect(logged).toContain(reason);
  expect(logged).not.toContain("SECRET");
  error.mockRestore();
});
