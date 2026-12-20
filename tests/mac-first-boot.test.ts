import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { workerArea } from "../src/worker-area.js";

const ROOT = join(import.meta.dirname, "..");

const template = parse(readFileSync(join(ROOT, "lima/tidepool.yaml"), "utf8")) as {
  base?: string | string[];
  provision?: Array<{ mode?: string; script?: string }>;
};

const guide = readFileSync(join(ROOT, "docs/mac-first-boot.md"), "utf8");

/** ADR 0436 決定1 で廃した置き場ごとの env。 */
const REMOVED_KEYS = /TIDEPOOL_(DB|WORKER_LOGS|CODEX_HOME|API_TOKEN_FILE|REGISTRY)\b/;

describe("Lima テンプレート", () => {
  it("既定テンプレートを継承する(image / CPU / mount の写しを持たない)", () => {
    const base = Array.isArray(template.base) ? template.base : [template.base];
    expect(base).toContain("template:default");
  });

  it("system / user 両方の provision を持つ", () => {
    const modes = (template.provision ?? []).map((entry) => entry.mode);
    expect(modes).toContain("system");
    expect(modes).toContain("user");
  });

  // ADR 0101 決定4: provision は VM 起動のたびに走るので、ここに git pull を置くと
  // 壊れた main が VM 起動を道連れにする。更新は手順書の一行(人の判断)。
  it("provision で git pull しない", () => {
    for (const entry of template.provision ?? []) {
      expect(entry.script ?? "").not.toContain("git pull");
    }
  });

  // #4424: npm install は package-lock.json を書き換え、変更済みの lock が次の git pull を止める
  it("初回 clone の直後に npm ci で依存を入れ、npm install を撃たない", () => {
    const user = (template.provision ?? []).find((entry) => entry.mode === "user")?.script ?? "";
    expect(user.indexOf("npm ci")).toBeGreaterThan(user.indexOf("git clone"));
    expect(user).not.toContain("npm install");
  });

  // ADR 0402 決定1: apt の gh は版を指定できない(Ubuntu では 2.46.0)。固定の版は checkout の gh-cli-version を読む導入スクリプトが入れる
  it("gh を apt で入れず、checkout を作った後に固定の版の導入スクリプトで入れる", () => {
    const scripts = (template.provision ?? []).map((entry) => entry.script ?? "");
    for (const script of scripts) expect(script).not.toMatch(/apt-get install[^\n]*\bgh\b/);
    const user = (template.provision ?? []).find((entry) => entry.mode === "user")?.script ?? "";
    const install = user.indexOf('sudo "$HOME/tidepool/scripts/install-gh.sh"');
    expect(install).toBeGreaterThan(user.indexOf("git clone"));
  });

  // ADR 0477 決定4: 区画を作る script は checkout のもの。盤面は同じ path を見る
  it("checkout を作った後に worker の区画を作り、その path は盤面が見るものと同じ", () => {
    const user = (template.provision ?? []).find((entry) => entry.mode === "user")?.script ?? "";
    expect(user.search(/sudo "\$HOME\/tidepool\/scripts\/worker-area\.sh" \d+\n/)).toBeGreaterThan(user.indexOf("git clone"));
    const script = readFileSync(join(ROOT, "scripts/worker-area.sh"), "utf8");
    expect(script).toContain(`\nAREA="$ROOT${workerArea([]).path}"\n`);
  });

  // ADR 0436 決定1: 盤面が書く置き場は家を指す env 1つから導く。廃した置き場ごとの env を書かない
  it("盤面の env に家を書き、廃した置き場ごとの env を書かない", () => {
    const user = (template.provision ?? []).find((entry) => entry.mode === "user")?.script ?? "";
    expect(user).toContain('export TIDEPOOL_HOME="$HOME/.tidepool/board"');
    expect(user).not.toMatch(REMOVED_KEYS);
  });
});

describe("Mac の初回起動手順書", () => {
  it.each([
    [
      "Mac で打つ 1 コマンド",
      "curl -fsSL https://raw.githubusercontent.com/sinano1107/tidepool/main/scripts/mac-install.sh | bash",
    ],
    ["起動の一行", "caffeinate -i -s limactl shell tidepool -- bash -lc '~/tidepool/scripts/vm-board.sh'"],
    [
      "更新の一行",
      "limactl shell tidepool -- bash -lc '~/tidepool/scripts/vm-update.sh'",
    ],
    // ADR 0436 決定3: seed 済みの registry に家の印を置き直す(作り直した VM は家の識別子が変わる)
    [
      "registry の印を置き直す一行",
      "limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && cd ~/tidepool && npm run mark-belonging -- --registry'",
    ],
    // ADR 0436 決定3・4: 別の家の印で Quarantine になった workspace の名前の場所に印を置き直すのは人間だけ
    [
      "名前の場所の印を置き直す一行",
      "limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && cd ~/tidepool && npm run mark-belonging -- <path>'",
    ],
    // ADR 0436 決定1: Codex home は家の中。auth.json をコピーせず家ごとにログインし直す
    [
      "家の Codex にログインする一行",
      `limactl shell tidepool -- bash -lc 'source ~/.tidepool/env && mkdir -p "$TIDEPOOL_HOME/codex" && CODEX_HOME="$TIDEPOOL_HOME/codex" codex login --device-auth'`,
    ],
    ["worker の区画を作る一行", "limactl shell tidepool -- bash -lc 'sudo ~/tidepool/scripts/worker-area.sh 20'"],
  ])("%s を書いている", (_name, line) => {
    expect(guide).toContain(line);
  });

  it("廃した置き場ごとの env を使わない", () => {
    expect(guide).not.toMatch(REMOVED_KEYS);
  });
});
