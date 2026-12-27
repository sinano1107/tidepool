import { spawnSync } from "node:child_process";
import { cpSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
  const lines = readFileSync(join(ROOT, "docs/adr/README.md"), "utf8").split("\n");
  const line = (num: string) => lines.find((l) => l.startsWith(`- [${num}]`));

  it("行数は docs/adr/ の ADR ファイル数と一致する", () => {
    const adrCount = readdirSync(join(ROOT, "docs/adr")).filter((f) => /^\d{4}-.*\.md$/.test(f)).length;
    expect(lines.filter((l) => l.startsWith("- ["))).toHaveLength(adrCount);
  });

  it.each([
    [
      "Status 行と追記は / で連結される(0007)",
      "0007",
      "- [0007](0007-swell-throttle-bypasses-failure-retry.md) — Swell throttle は watchdog の失敗リトライ経路を経由しない — 使用量リミットのみ自動再開の例外とする **(superseded by ADR-0008 / ADR-0104 で復活 / 「`todo` 先頭へ戻す」の先頭は ADR 0333 で落ちた(2026-10-31、issue #2780))**",
    ],
    [
      "複数の Status 行は / で連結される(0008)",
      "0008",
      "- [0008](0008-usage-polling-throttle.md) — Throttle 検知は pickup 時の /usage ポーリングと自前閾値による — 実行中タスクは常に完走する **(使用量を読むのは pickup の判断のときだけ、に例外が加わる —— 観測できなかった記録は、人間が待つ Board call(issue の検査・AI 下書き)も読み直す。保存するのは観測した事実だけで、窓が閉じているかは読むたびに導く([ADR 0530](0530-whether-a-window-is-closed-is-derived-at-each-read-and-an-unobservable-record-is-re-read-by-the-call-a-human-waits-on.md)、2026-12-26、issue #4879)。 / 取得機構は ADR-0028 で差し替え済み / 閾値判定と再開タイマーは ADR-0030 で置き換え済み / 末尾の「別スライスで扱う」は ADR-0104 で回収済み)**",
    ],
    [
      "Status 内の Markdown リンクは逐語のまま転記される(0034)",
      "0034",
      "- [0034](0034-worker-network-containment-two-tier-invariant.md) — worker のネットワーク到達は「操作 = 完全閉鎖 / 読取 = 監査つき受容」の二段で封じる **(superseded by [ADR 0036](0036-human-surface-is-guarded-by-a-credential.md)(2026-07-29)。)**",
    ],
    [
      "太字でない Status 言及はマーカーにならない(0028)",
      "0028",
      "- [0028](0028-usage-throttle-scrapes-interactive-tui.md) — Throttle の使用率取得は対話 TUI の `/usage` パネルをスクレイプする — headless の `-p /usage` も非公式 API 直叩きも採らない",
    ],
  ])("%s", (_desc, num, expected) => {
    expect(line(num)).toBe(expected);
  });
});
