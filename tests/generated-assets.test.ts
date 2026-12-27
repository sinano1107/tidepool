import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "./temp-dir.js";

const ROOT = join(import.meta.dirname, "..");

const WEBUI = ["public/app.js", "public/vendor/react.js", "public/vendor/react-dom.js", "public/vendor/lucide.js"];
const DS = ["_ds_bundle.js", "webui/globals.d.ts"];
const DS_SYNC = [".design-sync/config.json", "design-system/pkg/docs"];

describe("生成済みアセット", () => {
  it.each([
    ["WebUI", "public/app.js", "scripts/build-webui-bundle.mjs", WEBUI],
    ["Design System", "_ds_bundle.js", "scripts/build-ds-bundle.mjs", DS],
    ["WebUI グローバル型宣言", "webui/globals.d.ts", "scripts/build-ds-bundle.mjs", DS],
    ["ADR Index", "docs/adr/README.md", "scripts/build-adr-index.mjs", ["docs/adr/README.md"]],
    ["design-sync dtsPropsFor", ".design-sync/config.json", "scripts/build-ds-sync-inputs.mjs", DS_SYNC],
    ["design-sync docs", "design-system/pkg/docs/LogEntry.md", "scripts/build-ds-sync-inputs.mjs", DS_SYNC],
  ])("%s の --check は fresh / stale を判定して書き換えない", async (_name, target, script, outputs) => {
    const tmp = await tempDir("generated-assets-");
    for (const output of outputs) cpSync(join(ROOT, output), join(tmp, output), { recursive: true });
    const check = () => spawnSync(process.execPath, [script, "--check", "--out-root", tmp], { cwd: ROOT }).status;

    expect(check()).toBe(0);
    const stale = `${readFileSync(join(tmp, target), "utf8")}\n// stale`;
    writeFileSync(join(tmp, target), stale);
    expect(check()).toBe(1);
    expect(readFileSync(join(tmp, target), "utf8")).toBe(stale);
  });
});

describe("ADR 索引の生成内容", () => {
  it("行数は docs/adr/ の ADR ファイル数と一致する", () => {
    const lines = readFileSync(join(ROOT, "docs/adr/README.md"), "utf8").split("\n");
    const adrCount = readdirSync(join(ROOT, "docs/adr")).filter((f) => /^\d{4}-.*\.md$/.test(f)).length;
    expect(lines.filter((l) => l.startsWith("- ["))).toHaveLength(adrCount);
  });

  // 本物の ADR の行は Status 行が足されるたびに変わるので、行の形は固定の ADR で確かめる
  it.each([
    [
      "Status 行と追記は / で連結され、太字の後の説明は載らない",
      "**Status: superseded by ADR-0002** — 前提が消えた。\n\n**Status 追記: ADR-0003 で復活** — 再び起きた。",
      "- [0001](0001-first.md) — 最初の決定 **(superseded by ADR-0002 / ADR-0003 で復活)**",
    ],
    [
      "複数の Status 行は、追記が先でも書かれた順に / で連結される",
      "**Status 追記: 例外が加わる。**\n\n**Status: 取得は差し替え済み** — 説明。\n\n**Status 追記: 判定は置き換え済み** — 説明。",
      "- [0001](0001-first.md) — 最初の決定 **(例外が加わる。 / 取得は差し替え済み / 判定は置き換え済み)**",
    ],
    [
      "Status 内の Markdown リンクは逐語のまま転記される",
      "**Status: superseded by [ADR 0002](0002-second.md)(2026-07-29)。** 説明。",
      "- [0001](0001-first.md) — 最初の決定 **(superseded by [ADR 0002](0002-second.md)(2026-07-29)。)**",
    ],
    [
      "太字でない Status 言及はマーカーにならない",
      "本文の段落。(Status 追記: 判定は ADR-0002 で置き換えられた。)",
      "- [0001](0001-first.md) — 最初の決定",
    ],
  ])("%s", async (_desc, status, expected) => {
    const tmp = await tempDir("adr-index-");
    cpSync(join(ROOT, "scripts/build-adr-index.mjs"), join(tmp, "scripts/build-adr-index.mjs"));
    mkdirSync(join(tmp, "docs/adr"), { recursive: true });
    writeFileSync(join(tmp, "docs/adr/0001-first.md"), `# 最初の決定\n\n${status}\n\n本文。\n`);
    expect(spawnSync(process.execPath, ["scripts/build-adr-index.mjs"], { cwd: tmp }).status).toBe(0);
    expect(readFileSync(join(tmp, "docs/adr/README.md"), "utf8").split("\n")).toContain(expected);
  });
});

