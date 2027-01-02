import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { bootstrapNotice, rotateToken } from "../src/auth.js";
import { resolveBoardPlaces } from "../src/board-home.js";
import { BOARD_NODE_DIR } from "../src/board-node.js";
import { BOARD_RELAY_PORT } from "../src/board-relay.js";
import { workerArea } from "../src/worker-area.js";
import { tempDir } from "./temp-dir.js";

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

  // ADR 0520 決定3: 盤面の node は checkout の宣言の版。導入スクリプトは checkout のものなので checkout の後、依存の導入より前
  it("checkout を作った後、npm ci の前に、宣言の版の盤面の node を入れる", () => {
    const user = (template.provision ?? []).find((entry) => entry.mode === "user")?.script ?? "";
    const install = user.indexOf(
      `sudo "$HOME/tidepool/scripts/install-node.sh" "$HOME/tidepool/board-node-version" ${BOARD_NODE_DIR} "$HOME/tidepool/.nvmrc"\n`,
    );
    expect(install).toBeGreaterThan(user.indexOf("git clone"));
    expect(install).toBeLessThan(user.indexOf("npm ci"));
  });

  // ADR 0520 決定2・5: worker の node は checkout の宣言の版。nodesource からは入れず、残っていれば導入スクリプトが起動のたびに外す
  it("checkout を作った後、起動のたびに道具立ての node を入れ、nodesource から node を入れない", () => {
    const user = (template.provision ?? []).find((entry) => entry.mode === "user")?.script ?? "";
    expect(user.indexOf('\nsudo "$HOME/tidepool/scripts/install-toolchain-node.sh"\n')).toBeGreaterThan(user.indexOf("git clone"));
    for (const { script = "" } of template.provision ?? []) {
      expect(script).not.toMatch(/deb\.nodesource\.com|apt-get install[^\n]*\bnodejs\b/);
    }
  });

  // ADR 0556 決定4: 盤面の sandbox が要る道具の一覧は checkout の script が持つ —— 既存の VM は更新の一行が同じ script を撃つ(scripts/vm-update.test.sh)
  it("checkout を作った後、起動のたびに盤面の sandbox が要る道具を入れる", () => {
    const user = (template.provision ?? []).find((entry) => entry.mode === "user")?.script ?? "";
    expect(user.indexOf('\nsudo "$HOME/tidepool/scripts/install-board-sandbox-tools.sh"\n')).toBeGreaterThan(user.indexOf("git clone"));
  });

  // ADR 0520 決定2: npm と依存の install script は `#!/usr/bin/env node` で node を PATH から引く
  it("初回の npm ci を盤面の node で走らせる", () => {
    const user = (template.provision ?? []).find((entry) => entry.mode === "user")?.script ?? "";
    expect(user).toContain(`PATH="${BOARD_NODE_DIR}/bin:$PATH" npm ci)`);
  });

  // ADR 0520 決定2: 人間が VM で打つのは盤面のコマンド。手順書の `limactl shell … bash -lc` は .profile だけを読み
  // (Ubuntu の .bashrc は非対話で先に return する)、対話の shell は .bashrc を読む
  it.each([".profile", ".bashrc"])("人間の shell の PATH で node と npm を盤面の node に先に解決する(%s)", (file) => {
    const user = (template.provision ?? []).find((entry) => entry.mode === "user")?.script ?? "";
    expect(user).toContain(`|| echo 'export PATH="${BOARD_NODE_DIR}/bin:$PATH"' >> "$HOME/${file}"\n`);
  });

  // 初回の起動で node や gh の取得が落ちても、次の起動で依存を入れる
  it("依存の無い checkout に npm ci を走らせる", () => {
    const user = (template.provision ?? []).find((entry) => entry.mode === "user")?.script ?? "";
    expect(user).toContain(`if [ ! -d "$HOME/tidepool/node_modules" ]; then\n`);
  });

  // ADR 0520 決定2: vm-update.sh の盤面の node の既定はテストが差し替えるので、template と同じ path であることをここで見る
  it("vm-update.sh の盤面の node の既定の置き場が template と同じ", () => {
    const script = readFileSync(join(ROOT, "scripts/vm-update.sh"), "utf8");
    expect(script).toContain(`"\${TIDEPOOL_BOARD_NODE:-${BOARD_NODE_DIR}}"`);
  });

  // ADR 0520 決定3: 版の正本は .nvmrc。sha256 のファイルはそれと同じ版を書く
  it("盤面の node の sha256 のファイルの版が .nvmrc と同じ", () => {
    const pin = readFileSync(join(ROOT, "board-node-version"), "utf8");
    expect(pin).toContain(`version=${readFileSync(join(ROOT, ".nvmrc"), "utf8").trim()}\n`);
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

// ADR 0520 決定2: 盤面の起動は PATH の node(道具立てのもの)に頼らない
describe("VM の起動の一行", () => {
  it("package.json の start を盤面の node で走らせ、PATH の npm start に頼らない", () => {
    const script = readFileSync(join(ROOT, "scripts/vm-board.sh"), "utf8");
    const start = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: { start: string } }).scripts.start;
    expect(start).toMatch(/^node /);
    expect(script).toContain(`exec ${BOARD_NODE_DIR}/bin/${start}'`);
    expect(script).not.toContain("npm start");
  });

  // `script` は util-linux と macOS で引数が違うので stub にする。端末に出たものを最後の引数(写し先)へ書く
  it.each([false, true])("端末の出力を token を伏せて board.log に追記し、終了コードを返す(rotated: %s)", async (rotated) => {
    const home = await tempDir("tidepool-vm-board-");
    const token = rotateToken(join(home, "api-token"));
    const notice = bootstrapNotice({
      token,
      tokenFile: "/home/me/.tidepool/board/api-token",
      origins: ["http://127.0.0.1:4589", "https://board.example.ts.net:8443"],
      rotated,
    });
    expect(notice).toContain(token);
    writeFileSync(join(home, "terminal"), `${notice}\n\x1b[1;31mboard error\x1b[0m\n`.replaceAll("\n", "\r\n"));
    mkdirSync(join(home, "bin"));
    writeFileSync(join(home, "bin/script"), '#!/bin/bash\n[[ " $* " == *" -e "* && " $* " == *" -f "* && " $* " == *" --inner "* ]] || exit 9\nfor log; do :; done\ncat "$HOME/terminal" > "$log"\nexit 7\n', { mode: 0o755 });
    mkdirSync(join(home, ".tidepool"));
    const log = join(home, ".tidepool/board.log");
    const run = () =>
      spawnSync("bash", [join(ROOT, "scripts/vm-board.sh")], {
        env: { HOME: home, PATH: `${join(home, "bin")}:/usr/bin:/bin` },
        encoding: "utf8",
      });

    const result = run();
    expect(result.status, result.stderr).toBe(7);
    const first = readFileSync(log, "utf8");
    expect(first).not.toContain(token);
    expect(first).toContain("token: <redacted>\n");
    expect(first).toContain("\nboard error\n");
    expect(statSync(log).mode & 0o777).toBe(0o600);

    run();
    expect(readFileSync(log, "utf8")).toBe(first + first);
  });
});

describe("Mac の初回起動手順書", () => {
  it.each([
    [
      "Mac で打つ 1 コマンド",
      "curl -fsSL https://raw.githubusercontent.com/sinano1107/tidepool/main/scripts/mac-install.sh | bash",
    ],
    ["起動の一行", "caffeinate -i -s limactl shell tidepool -- bash -lc '~/tidepool/scripts/vm-board.sh'"],
    ["盤面のログを読む一行", "limactl shell tidepool -- bash -lc 'tail -n 100 ~/.tidepool/board.log'"],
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
    [
      "host relay を入れる 1 コマンド",
      "curl -fsSL https://raw.githubusercontent.com/sinano1107/tidepool/main/scripts/host-relay-install.sh | bash",
    ],
    ["VM の中の relay に1行足す先", `>> "$TIDEPOOL_HOME/${basename(resolveBoardPlaces({}).hostRelayConfig)}"'`],
    ["VM の中の relay の URL", `http://127.0.0.1:${BOARD_RELAY_PORT}/<name>`],
  ])("%s を書いている", (_name, line) => {
    expect(guide).toContain(line);
  });

  it("廃した置き場ごとの env を使わない", () => {
    expect(guide).not.toMatch(REMOVED_KEYS);
  });
});
