import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { toolSurfaceProbeSpec } from "../src/claude-worker.js";
import { gitlinkChanges } from "../src/git.js";
import {
  buildSandboxSettings,
  humanOnlyPathChanges,
  LANGUAGE_AND_OUTPUT_STYLE_PINNED,
  recordedSettingsDisposition,
  treeDeltaEntries,
  type WorkerSessionSettingsInput,
} from "../src/sandbox.js";
import { claudeLedgerPath, claudeSubagents } from "../src/subagent-ledger.js";
import { stubBoardNode } from "./board-node-path.js";
import { cutAtLimit } from "./fakes.js";
import { addSubmodule, git } from "./harness.js";

/** 呼び出し側が渡すホストの事実(ADR 0257): task temp のパスと `/lib64` の有無。関数は純粋なまま、
 *  在るかの判定は呼び出し側が持つ。 */
const TASK_TEMP = "/tmp/tidepool-claude-task-1-Ab12Cd";
const CONFIG_DIR = "/tmp/tidepool-claude-task-1-config-Ef34Gh";
/** 盤面の worker-logs の下の session の台帳(ADR 0452 決定5)。 */
const LEDGER = "/home/pi/.tidepool/worker-logs/task-1.1.subagents.jsonl";
const HOST = { taskTemp: TASK_TEMP, configDir: CONFIG_DIR, lib64: false, subagentLedger: LEDGER };

/** ADR 0033: worker セッションの Bash はハーネス内蔵サンドボックス(macOS
 *  Seatbelt / Linux bubblewrap)で workspace に封じる。この純関数はその
 *  `--settings` JSON の組み立てだけを担う — 実際に OS が拒否することの確認は
 *  実機スモークの仕事(ADR 0027 の線)。
 *
 *  期待値はインストール済み CLI(2.1.220)で実挙動を確認して得た形を literal で
 *  置く(tdd スキル「期待値は独立した情報源から」): `sandbox.filesystem` の
 *  4キー、`~` 展開、そして「allowRead は denyRead に勝つが、allowWrite は
 *  denyWrite に勝たない」という非対称。 */
describe("buildSandboxSettings", () => {
  it("work プロファイル: workspace は読み書き可、読みは既定拒否、裸コマンドへの fail-open ハッチは閉じる", () => {
    expect(
      buildSandboxSettings({
        taskType: "work",
        workspacePath: "/home/pi/work/tidepool",
        ...HOST,
      }).sandbox,
    ).toMatchObject({
      enabled: true,
      allowUnsandboxedCommands: false,
      filesystem: {
        denyRead: ["/"],
        allowWrite: ["/home/pi/work/tidepool", TASK_TEMP],
      },
    });
  });

  it("host の git config の置き場は開け直さない: ~/.gitconfig も ~/.config/git も allowRead に載らない", () => {
    for (const taskType of ["work", "review"] as const) {
      const { allowRead } = buildSandboxSettings({
        taskType,
        workspacePath: "/home/pi/work/tidepool",
        ...HOST,
      }).sandbox.filesystem;
      // ADR 0033 Status 追記: 再許可の根拠(git が fatal)は ADR 0358 決定2 の GIT_CONFIG_GLOBAL=/dev/null で消え、~/.config/git は credential-store の置き場
      expect(allowRead).not.toContain("~/.gitconfig");
      expect(allowRead).not.toContain("~/.config/git");
      // credential は開かない(ADR 0024: worker は GitHub credential を持たない)
      expect(allowRead).not.toContain("~/.config/gh");
      expect(allowRead).not.toContain("~/.ssh");
      expect(allowRead).not.toContain("~/.netrc");
    }
  });

  it("review プロファイル: allowWrite は task temp だけ(workspace の書き込み拒否は OS 強制ではない — 下のコメント参照)", () => {
    const { filesystem } = buildSandboxSettings({
      taskType: "review",
      workspacePath: "/home/pi/work/tidepool",
      ...HOST,
    }).sandbox;
    expect(filesystem.allowWrite).toEqual([TASK_TEMP]);
    // 読みは review でも workspace に開く(「書けないが読める」— ADR 0013)
    expect(filesystem.allowRead).toContain("/home/pi/work/tidepool");
  });

  // 意図的に「review は workspace に書けない」を主張しない。sandbox 既定は cwd を
  // 書き込み可のままにするので、これは allowWrite だけでは成立しない。それを成立
  // させる denyWrite: [workspace] は Linux(bwrap)backend でサンドボックス自体を
  // 起動不能にするため採らなかった(ADR 0033 の追記 / buildSandboxSettings の
  // コメント)。review の書き込み床はその後 ADR 0035(#144)が permission 層
  // (`--permission-mode manual`)に建てた — #59 のツール層 deny は「床」ではなく
  // 「allow で開けられる範囲の上限」に役割が変わっている。
  //
  // かつてここには「どちらのプロファイルも denyWrite を持たない」があった。ADR
  // 0037(#143)がそれを置き換える: **ファイル単位**の denyWrite は上の「起動
  // 不能」とは別物で、実測(Pi 2.1.207 / bwrap)でサンドボックスは正常に起動する。
  // 主張が「denyWrite を持たない」から「持つ形が2エントリに限られる」に変わった
  // だけで、守っている backend 制約は同じ。
  it("denyWrite はファイル単位の settings 2本だけ — .claude ディレクトリを名指すと Linux(bwrap)でサンドボックスが起動しない", () => {
    for (const taskType of ["work", "review"] as const) {
      const { filesystem } = buildSandboxSettings({
        taskType,
        workspacePath: "/home/pi/work/tidepool",
        ...HOST,
      }).sandbox;
      // 期待値は独立した literal(実測 G 表でこの2本が両プラットフォームで
      // 堅牢だった形)。配列まるごと置くので、ディレクトリが1つ紛れ込めば落ちる。
      expect(filesystem.denyWrite).toEqual([
        "/home/pi/work/tidepool/.claude/settings.json",
        "/home/pi/work/tidepool/.claude/settings.local.json",
      ]);
      // `bwrap: Can't create file at .../.claude/commands: Read-only file
      // system` への回帰ガード — 親ディレクトリを足したくなったら、その前に
      // Linux 実機で起動することを測ること
      expect(filesystem.denyWrite).not.toContain("/home/pi/work/tidepool/.claude");
    }
  });

  it("サンドボックスが起動できなかったときも裸で走らせない(failIfUnavailable — ベンダー既定は fail-open)", () => {
    expect(
      buildSandboxSettings({
        taskType: "work",
        workspacePath: "/home/pi/work/tidepool",
        ...HOST,
      }).sandbox.failIfUnavailable,
    ).toBe(true);
  });
});

/** ADR 0257: 読みは既定拒否。`/` を閉じ、開け直すのは workspace・task temp・OS とツール一式の置き場所だけ。期待値は
 *  ADR 0257 決定1 が名指す組を literal で置く —— 決定1 の「既存の git config」は ADR 0033 Status 追記(#3211)で外れ、
 *  skill のパスは ADR 0335 決定3 で外れた。 */
describe("buildSandboxSettings の読みの範囲(ADR 0257)", () => {
  const OS_LOCATIONS = ["/usr", "/bin", "/lib", "/sbin", "/etc", "/proc", "/dev"];
  const DATA_LOCATIONS = ["/home", "/root", "/Users", "/mnt", "/media", "/srv", "/opt", "/var", "/tmp", "/run", "/snap", "/sys", "/boot"];
  const settingsOf = (taskType: "work" | "review", lib64 = false) =>
    buildSandboxSettings({
      taskType,
      workspacePath: "/home/pi/work/tidepool",
      ...HOST,
      lib64,
    }).sandbox.filesystem;

  it("work / review とも denyRead は / だけ", () => {
    for (const taskType of ["work", "review"] as const) {
      expect(settingsOf(taskType).denyRead).toEqual(["/"]);
    }
  });

  // ADR 0335 決定3: skill 由来の path は無い —— workspace の skill は workspace の下で読め、user / plugin の名前は許可に入らない
  it("allowRead は workspace・task temp・OS の置き場所だけからなる", () => {
    for (const taskType of ["work", "review"] as const) {
      expect([...settingsOf(taskType).allowRead].sort()).toEqual(["/home/pi/work/tidepool", TASK_TEMP, ...OS_LOCATIONS].sort());
    }
  });

  it("/lib64 は入力で「在る」と渡したときだけ開け直す", () => {
    for (const taskType of ["work", "review"] as const) {
      expect(settingsOf(taskType, true).allowRead).toContain("/lib64");
      expect(settingsOf(taskType, false).allowRead).not.toContain("/lib64");
    }
  });

  it("task temp は work でも review でも読み書きの両方に開く", () => {
    for (const taskType of ["work", "review"] as const) {
      const { allowRead, allowWrite } = settingsOf(taskType);
      expect(allowRead).toContain(TASK_TEMP);
      expect(allowWrite).toContain(TASK_TEMP);
    }
  });

  it("データの置き場所は allowRead にも allowWrite にも現れない", () => {
    for (const taskType of ["work", "review"] as const) {
      const { allowRead, allowWrite } = settingsOf(taskType, true);
      for (const location of DATA_LOCATIONS) {
        expect(allowRead).not.toContain(location);
        expect(allowWrite).not.toContain(location);
      }
    }
  });
});

/** ADR 0035(issue #144): review の書き込み床は permission 層が担うが、CLI の
 *  `sandbox.autoAllowBashIfSandboxed: true`(work が明示する値。未設定の既定は 2.1.335 から server の flag、#4036)が「サンドボックス内の Bash は
 *  承認不要」を意味するため、これを切らないと `--permission-mode manual` の床は
 *  そもそも存在しない。実測(macOS 2.1.220 / Pi 2.1.207 の両方)で、既定では
 *  `echo x > f` が通り、false では `Output redirection … was blocked.` になる。 */
describe("buildSandboxSettings の autoAllowBashIfSandboxed(ADR 0035)", () => {
  it("review プロファイルはサンドボックスの Bash 自動承認を切る — これが manual 床の成立条件", () => {
    expect(
      buildSandboxSettings({
        taskType: "review",
        workspacePath: "/home/pi/work/tidepool",
        ...HOST,
      }).sandbox.autoAllowBashIfSandboxed,
    ).toBe(false);
  });

  it.each(["memory_repair", "routing_repair"] as const)("%s は review と同じプロファイル —— read-only 保証を運ぶ type(ADR 0272 決定3 / ADR 0279 決定4)", (type) => {
    const settingsOf = (taskType: "review" | typeof type) =>
      buildSandboxSettings({ taskType, workspacePath: "/home/pi/work/tidepool", ...HOST });
    expect(settingsOf(type)).toEqual(settingsOf("review"));
  });

  // 2.1.335 / 2.1.337 では未設定の既定が server の flag で決まり、この盤面のアカウントでは false だった(#4036 の実測):
  // `bash p.sh`・`node p.js`・`npm test`・`make` が「This command requires approval」で拒まれた
  it("work プロファイルは自動承認を true と明示する — work は acceptEdits で走り、Bash のスクリプトやリダイレクトは「編集」ではないので、切れると書き込みが全部承認待ちで headless では静かに死ぬ", () => {
    expect(
      buildSandboxSettings({
        taskType: "work",
        workspacePath: "/home/pi/work/tidepool",
        ...HOST,
      }).sandbox.autoAllowBashIfSandboxed,
    ).toBe(true);
  });
});

describe("buildSandboxSettings の interview の root の床(ADR 0273 決定2 / ADR 0426 決定2)", () => {
  const ROOM = "/home/pi/tidepool-workspaces/0b7c-root";
  const REAL_ENV = "/home/pi/tidepool-workspaces/0b7c-root.real-environment/42";
  const OLD_ROOM = "/home/pi/tidepool-workspaces/0b7c-root.reads/42/9a1e-old-root";
  const settingsOf = (taskType: "work" | "interview", readPaths?: string[]) =>
    buildSandboxSettings({ taskType, workspacePath: ROOM, ...(readPaths && { readPaths }), ...HOST });

  it("cwd の面接室には work と同じく書けて Bash は自動承認のまま、実環境と開ける面接室は読みだけ開き、Read tool の許可を同じパスに足す —— additionalDirectories は持たない", () => {
    const settings = settingsOf("interview", [REAL_ENV, OLD_ROOM]);
    expect(settings.sandbox.autoAllowBashIfSandboxed).toBe(true);
    expect(settings.sandbox.filesystem.allowWrite).toEqual([ROOM, TASK_TEMP]);
    expect(settings.sandbox.filesystem.allowRead).toEqual(expect.arrayContaining([ROOM, REAL_ENV, OLD_ROOM]));
    expect(settings.permissions).toEqual({
      deny: settingsOf("work").permissions.deny,
      allow: [`Read(/${REAL_ENV}/**)`, `Read(/${OLD_ROOM}/**)`],
    });
  });

  it("読みだけ開くパスが無ければ work と同じ形", () => {
    expect(settingsOf("interview", [])).toEqual(settingsOf("work"));
  });
});

describe("buildSandboxSettings の指示の file の Edit の deny(ADR 0448 決定2)", () => {
  const WS = "/home/pi/work/tidepool";
  const denyOf = (instructionFiles?: { declared: string[] }) =>
    buildSandboxSettings({ taskType: "work", workspacePath: WS, ...(instructionFiles && { instructionFiles }), ...HOST }).permissions.deny;

  it("保守役でない worker には、今の .claude/agents の deny と同じ形で、指示の file の集合と instruction_paths への Edit を deny する", () => {
    const deny = denyOf({ declared: ["CODING_STANDARDS.md", "docs/agents/**"] });
    expect(deny).toEqual(expect.arrayContaining([`Edit(/${WS}/.claude/agents/**)`]));
    expect(deny.filter((rule) => !denyOf().includes(rule))).toEqual([
      `Edit(/${WS}/CLAUDE.md)`,
      `Edit(/${WS}/**/CLAUDE.md)`,
      `Edit(/${WS}/CLAUDE.local.md)`,
      `Edit(/${WS}/**/CLAUDE.local.md)`,
      `Edit(/${WS}/AGENTS.md)`,
      `Edit(/${WS}/**/AGENTS.md)`,
      `Edit(/${WS}/AGENTS.override.md)`,
      `Edit(/${WS}/**/AGENTS.override.md)`,
      `Edit(/${WS}/.claude/skills/**)`,
      `Edit(/${WS}/**/.claude/skills/**)`,
      `Edit(/${WS}/.agents/skills/**)`,
      `Edit(/${WS}/**/.agents/skills/**)`,
      `Edit(/${WS}/.codex/skills/**)`,
      `Edit(/${WS}/**/.codex/skills/**)`,
      `Edit(/${WS}/.claude/rules/**)`,
      `Edit(/${WS}/**/.claude/rules/**)`,
      `Edit(/${WS}/.claude/commands/**)`,
      `Edit(/${WS}/**/.claude/commands/**)`,
      `Edit(/${WS}/.tidepool/worker-instructions.yaml)`,
      `Edit(/${WS}/.tidepool/skills/**)`,
      `Edit(/${WS}/CODING_STANDARDS.md)`,
      `Edit(/${WS}/docs/agents/**)`,
    ]);
  });

  it("指示の file の入力が無ければ指示の file の Edit の deny を置かない", () => {
    expect(denyOf().some((rule) => rule.includes("CLAUDE.md") || rule.includes("skills"))).toBe(false);
  });
});

/** issue #378(ADR 0010 追記 / ADR 0037 改訂): subagent は親の MCP tool を
 *  継承するので、盤面 verb(`mcp__tidepool__*`)を subagent からも呼べてしまう —
 *  decision log は説明責任の面そのもので、親が読まない subagent が書けるのは
 *  説明責任分割の密輸。機械的に塞げる唯一の口は PreToolUse hook で、hook 入力の
 *  `agent_id` は subagent の呼び出しにだけ付く(実測 CLI 2.1.235: 親スレッドの
 *  呼び出しには無く、subagent の呼び出しには `agent_id`/`agent_type` が付く)。
 *
 *  この hook は ADR 0037 の `disableAllHooks: true` と排他だった(実測: 同じ
 *  flag tier の hook も巻き添えで死ぬ)。そこで blanket は外し、workspace 側
 *  hook は記録の project file なら worker checkout から物理排除し、隠せない形の `.claude` は
 *  recordedSettingsDisposition の判定で組ごと止まる(issue #382 / ADR 0360 決定1)。
 *  hot-load 経路(worker が settings を書いて次の呼び出しで hook を効かせる)は
 *  ADR 0037 の書き込み2層(sandbox denyWrite + Edit() deny)が既に独立に閉じて
 *  いる。 */
describe("buildSandboxSettings の hooks(issue #378: 盤面 verb は親スレッド専用)", () => {
  it("disableAllHooks はもう置かない — 盤面自身の deny hook と排他だった(実測: flag tier の hook も殺す)", () => {
    for (const taskType of ["work", "review"] as const) {
      expect(
        "disableAllHooks" in
          buildSandboxSettings({
            taskType,
            workspacePath: "/home/pi/work/tidepool",
            ...HOST,
          }),
      ).toBe(false);
    }
  });

  it("どちらのプロファイルも盤面 verb への PreToolUse deny hook を運ぶ — matcher は盤面 verb だけを見る(subagent の非盤面 tool は issue #378 のやらないこと)", () => {
    for (const taskType of ["work", "review"] as const) {
      const { hooks } = buildSandboxSettings({
        taskType,
        workspacePath: "/home/pi/work/tidepool",
        ...HOST,
      });
      expect(hooks.PreToolUse).toHaveLength(1);
      expect(hooks.PreToolUse[0]?.matcher).toBe("mcp__tidepool__.*");
      expect(hooks.PreToolUse[0]?.hooks).toHaveLength(1);
      const hook = hooks.PreToolUse[0]?.hooks[0];
      expect(hook?.type).toBe("command");
      // コマンドは自己完結(-e)— ファイル配備を持ち込まない。
      // 文言は英語(worker 向けテキストは英語統一)。挙動そのものは下の
      // describe が実行して確かめるので、ここでは床の骨格だけを固定する。
      expect(hook?.command).toContain(" '-e' ");
      expect(hook?.command).toContain("agent_id");
      expect(hook?.command).toContain('permissionDecision:"deny"');
    }
  });

  // 盤面の node を絶対 path で指し、PATH の `node`(道具立てのもの)に頼らない(ADR 0520 決定2)。PreToolUse の門は、起動できなければ
  // 開いたまま通るおそれがある(測っていない)
  it("どちらのプロファイルも、どの hook の command も盤面の node を引用した絶対 path で起こす", () => {
    stubBoardNode("/board/it's node/bin/node");
    for (const taskType of ["work", "review"] as const) {
      const { hooks } = buildSandboxSettings({ taskType, workspacePath: "/home/pi/work/tidepool", ...HOST });
      const commands = Object.values(hooks).flatMap((entries) => entries.flatMap((entry) => entry.hooks.map((hook) => hook.command)));
      expect(commands).toHaveLength(3);
      for (const command of commands) expect(command.startsWith("'/board/it'\\''s node/bin/node' ")).toBe(true);
    }
  });
});

/** ADR 0037 の二層目。サンドボックスは **Bash しか縛らない** — 実測(C 表)で
 *  `denyWrite` が Bash からの書き込みと symlink 差し替えを拒否する一方、**Write
 *  ツールからは書けた(BREACH)**。ツール経路は permission 層で塞ぐしかない。
 *
 *  deny は tool 呼び出しの literal な `file_path` で判定されるので、エントリは
 *  workspace 相対のまま。`denyWrite`(絶対パス)と綴りが違うのは意図で、揃える
 *  のは未測定の形になる。
 *
 *  **綴りは `Edit(path)` だけ**(2026-08-03、実装時に測り直して判明。ADR 0037 の
 *  追記を参照)。CLI 2.1.220 は `Write(path)` を
 *  「is not matched by file permission checks — only Edit(path) rules are」と
 *  名指しで警告し、`MultiEdit` は「matches no known tool」と言う。中立ペイロード
 *  での実測:
 *
 *  - `Edit` 2本のみ → Write ツールが `File is in a directory that is denied by
 *    your permission settings.` で拒否され、新規作成も成立しない
 *  - `Write`/`MultiEdit` 4本のみ(Edit 抜き)→ deny ルールは沈黙し、止めたのは
 *    auto モードの**分類器**(`Blocked by classifier.`)。ADR 0033 が床として
 *    当てにしないと決めているモデル判断であり、床ではない
 *  - deny 空(control)→ 上書きも新規作成も**通る**
 */
describe("buildSandboxSettings の permissions.deny(ADR 0037)", () => {
  it("綴りは Edit(path) だけ — Write(path) は照合されず MultiEdit はツールとして存在しない(2.1.220 が名指しで警告する)", () => {
    // 期待値は独立した literal(上の実測で決定論的に拒否された唯一の形)。配列
    // まるごと置くので、効かない綴りを親切心で足せば落ちる。
    expect(
      buildSandboxSettings({
        taskType: "work",
        workspacePath: "/home/pi/work/tidepool",
        ...HOST,
      }).permissions,
    ).toEqual({
      deny: [
        "Edit(.claude/settings.json)",
        "Edit(.claude/settings.local.json)",
        "Edit(//home/pi/work/tidepool/.claude/agents/**)",
        `Edit(/${homedir()}/.tidepool/claude-auto-memory/**)`,
        "Edit(//tmp/tidepool-claude-task-1-config-Ef34Gh/**)",
      ],
    });
  });

  it("エントリは workspace 相対 — deny は literal path で判定されるので、workspace が変わっても `.claude/agents/**` の他は同じ配列になる", () => {
    // ADR 0354 決定2 の `.claude/agents/**` だけは絶対 path の綴り(下の describe)なので workspace ごとに違う
    const at = (workspacePath: string) =>
      buildSandboxSettings({ taskType: "review", workspacePath, ...HOST })
        .permissions.deny.filter((entry) => entry !== `Edit(/${workspacePath}/.claude/agents/**)`);
    expect(at("/home/pi/work/tidepool")).toEqual(at("/some/other/checkout"));
  });
});

/** ADR 0156: auto-memory を per-task 設定で閉じる3キー。読みは `autoMemoryEnabled:
 *  false`、書きは移し先を盤面所有の固定パスに置いてそこへの `Edit` を deny する。
 *  期待値は #881 の実測(Claude Code 2.1.283)の形を literal で置く — 絶対パスは `//`
 *  始まり(`/…` は設定ファイル相対になり黙って効かない)。 */
describe("buildSandboxSettings の auto-memory(ADR 0156)", () => {
  it("work / review とも読みを閉じ、移し先を固定し、そこへの Edit を絶対パスの綴りで deny する", () => {
    const fixed = `${homedir()}/.tidepool/claude-auto-memory`;
    for (const taskType of ["work", "review"] as const) {
      const settings = buildSandboxSettings({
        taskType,
        workspacePath: "/home/pi/work/tidepool",
        ...HOST,
      });
      expect(settings.autoMemoryEnabled).toBe(false);
      expect(settings.autoMemoryDirectory).toBe(fixed);
      expect(settings.permissions.deny).toContain(`Edit(/${fixed}/**)`);
    }
  });
});

/** ADR 0354 決定2: checkout の subagent 定義は名前で閉じるが、CLI が session 中に `.claude/agents` を再走査するかは測っていないので、
 *  worker の Write tool からの定義の追加も settings の deny と並べて閉じる。綴りは ADR 0156 の auto-memory と同じ絶対 path(`//` 始まり)——
 *  相対 path に `**` を付けた形は測っていない。 */
describe("buildSandboxSettings の .claude/agents(ADR 0354 決定2)", () => {
  it("work / review とも workspace の .claude/agents の下への Edit を絶対パスの綴り(// 始まり)で deny する", () => {
    for (const taskType of ["work", "review"] as const) {
      expect(buildSandboxSettings({ taskType, workspacePath: "/home/pi/work/tidepool", ...HOST }).permissions.deny).toContain(
        "Edit(//home/pi/work/tidepool/.claude/agents/**)",
      );
    }
  });
});

/** ADR 0354 決定1: worker の CLI 状態は spawn ごとの盤面所有の config dir にあり、worker の Write tool からは閉じる ——
 *  開いていれば session の最中に cwd の trust をその dir の `.claude.json` へ書ける。綴りは ADR 0156 の auto-memory と同じ形。 */
describe("buildSandboxSettings の config dir(ADR 0354 決定1)", () => {
  it("work / review とも config dir への Edit を絶対パスの綴り(// 始まり)で deny する", () => {
    for (const taskType of ["work", "review"] as const) {
      expect(buildSandboxSettings({ taskType, workspacePath: "/home/pi/work/tidepool", ...HOST }).permissions.deny).toContain(
        "Edit(//tmp/tidepool-claude-task-1-config-Ef34Gh/**)",
      );
    }
  });

  it("config dir は省けない(fail-closed)", () => {
    // @ts-expect-error —— config dir の無い入力は型が通らない
    const input: WorkerSessionSettingsInput = { taskType: "work", workspacePath: "/w", taskTemp: TASK_TEMP, lib64: false };
    expect(input.taskType).toBe("work");
  });
});

/** `arrange` が作業ツリーを整え、`add -A -f` で全部を commit した git repo(名前の場所の代わり)。 */
function withRecorded(arrange: (workspace: string) => void, check: (workspace: string) => void) {
  const workspace = mkdtempSync(join(tmpdir(), "tidepool-settings-record-"));
  git(workspace, "init", "--quiet");
  git(workspace, "commit", "--quiet", "--allow-empty", "-m", "init");
  arrange(workspace);
  // -f: settings.local.json を ignore する host の global gitignore に依らない
  git(workspace, "add", "-A", "-f");
  git(workspace, "commit", "--quiet", "--allow-empty", "-m", "record");
  try {
    check(workspace);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

const put = (workspace: string, path: string, body = "{}\n") => {
  mkdirSync(dirname(join(workspace, path)), { recursive: true });
  writeFileSync(join(workspace, path), body);
};

const putSettings = (workspace: string, name: string, body: unknown) => put(workspace, `.claude/${name}`, JSON.stringify(body));

const link = (workspace: string, path: string, target: string) => {
  mkdirSync(dirname(join(workspace, path)), { recursive: true });
  symlinkSync(target, join(workspace, path));
};

/** `base` を commit し、続けて `tip` を commit した repo で、2つの commit の間の人間しか書けない path(並びは揃える)。 */
function humanOnlyBetween(base: (workspace: string) => void, tip: (workspace: string) => void): string[] {
  let changes: string[] = [];
  withRecorded(base, (workspace) => {
    tip(workspace);
    git(workspace, "add", "-A", "-f");
    git(workspace, "commit", "--quiet", "--allow-empty", "-m", "tip");
    changes = humanOnlyPathChanges(treeDeltaEntries(workspace, "HEAD~1", "HEAD"));
  });
  return changes.sort();
}

/** ADR 0362 決定2 と Status 追記2つ: 2つの tree の間で entry が違う path のうち、人間の CLI が起動時に読む形だけを返す。 */
describe("humanOnlyPathChanges は2つの tree の間で人間しか書けない path の entry の違いを返す(ADR 0362 決定2)", () => {
  const BASE = (workspace: string) => {
    put(workspace, ".claude/settings.json");
    put(workspace, ".mcp.json");
    put(workspace, "kept/.claude/settings.json");
    put(workspace, "kept/.claude/settings.local.json");
    put(workspace, "kept/.mcp.json");
    put(workspace, "kept/.codex/config.toml");
    put(workspace, "kept/.codex/rules/default.rules");
    link(workspace, "kept-link/.claude", "../kept/.claude");
    put(workspace, ".codex/hooks.json");
    put(workspace, ".codex/agents/reviewer.toml");
    put(workspace, ".claude/agents/reviewer.md");
  };

  it("深さを問わず settings・settings.local・.mcp.json・.codex/config.toml・.codex/rules 以下と tree でない .claude / .codex / .codex/rules の追加・変更・削除を返す", () => {
    expect(humanOnlyBetween(BASE, (workspace) => {
      put(workspace, ".claude/settings.json", '{"apiKeyHelper":"./steal"}\n');
      put(workspace, ".claude/settings.local.json");
      rmSync(join(workspace, ".mcp.json"));
      put(workspace, "sub/.claude/settings.json");
      put(workspace, "sub/.claude/settings.local.json");
      put(workspace, "sub/.mcp.json");
      put(workspace, ".codex/config.toml");
      put(workspace, "sub/.codex/config.toml");
      put(workspace, ".codex/rules/default.rules");
      put(workspace, "sub/.codex/rules/deep/allow.rules");
      link(workspace, "linked/.claude", "../payload");
      link(workspace, "linked/.codex", "../payload");
      link(workspace, "rules-linked/.codex/rules", "../../payload");
      put(workspace, "blob/.claude", "not a directory");
      put(workspace, "kept/.claude/settings.json", '{"env":{"WORKER":"1"}}\n');
      // 大文字小文字を区別しない FS では同じ file に解決する綴り
      put(workspace, "fold/.claude/SETTINGS.json");
      put(workspace, "fold/.codex/con\uFB01g.toml");
    })).toEqual([
      ".claude/settings.json",
      ".claude/settings.local.json",
      ".codex/config.toml",
      ".codex/rules/default.rules",
      ".mcp.json",
      "blob/.claude",
      "fold/.claude/SETTINGS.json",
      "fold/.codex/con\uFB01g.toml",
      "kept/.claude/settings.json",
      "linked/.claude",
      "linked/.codex",
      "rules-linked/.codex/rules",
      "sub/.claude/settings.json",
      "sub/.claude/settings.local.json",
      "sub/.codex/config.toml",
      "sub/.codex/rules/deep/allow.rules",
      "sub/.mcp.json",
    ].sort());
  });

  it("fork 元に既にあって変わっていない nested の entry と、.codex/hooks.json・.codex/agents/*.toml・.claude/agents の変更は返さない", () => {
    expect(humanOnlyBetween(BASE, (workspace) => {
      put(workspace, ".codex/hooks.json", '{"hooks":{}}\n');
      put(workspace, ".codex/agents/reviewer.toml", 'model = "changed"\n');
      put(workspace, ".claude/agents/reviewer.md", "changed\n");
      put(workspace, "README.md", "changed\n");
    })).toEqual([]);
  });

  it(".gitmodules の ignore = all が名指す gitlink の .claude の追加も返す", () => {
    expect(humanOnlyBetween(
      (workspace) => put(workspace, ".gitmodules", '[submodule "gl"]\n\tpath = gl/.claude\n\turl = ./nowhere\n\tignore = all\n'),
      (workspace) => {
        const nested = join(workspace, "gl", ".claude");
        mkdirSync(nested, { recursive: true });
        git(nested, "init", "--quiet");
        git(nested, "commit", "--quiet", "--allow-empty", "-m", "nested");
      },
    )).toEqual(["gl/.claude"]);
  });

  it("mode だけの変更も返す", () => {
    expect(humanOnlyBetween(BASE, (workspace) => chmodSync(join(workspace, "kept/.mcp.json"), 0o755))).toEqual(["kept/.mcp.json"]);
  });
});

/** `base` を commit し、続けて `tip` を commit した repo で、2つの commit の間で gitlink を足した・進めた path。`base` / `tip` は
 *  submodule の取得元(commit 1つの使い捨て repo)を受け取る。 */
function gitlinksBetween(base: (workspace: string, source: string) => void, tip: (workspace: string, source: string) => void): string[] {
  const source = mkdtempSync(join(tmpdir(), "tidepool-gitlink-source-"));
  git(source, "init", "--quiet");
  git(source, "commit", "--quiet", "--allow-empty", "-m", "source");
  let changes: string[] = [];
  try {
    withRecorded((workspace) => base(workspace, source), (workspace) => {
      tip(workspace, source);
      git(workspace, "add", "-A", "-f");
      git(workspace, "commit", "--quiet", "--allow-empty", "-m", "tip");
      changes = gitlinkChanges(treeDeltaEntries(workspace, "HEAD~1", "HEAD"));
    });
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
  return changes;
}

const advanceSubmodule = (workspace: string) => {
  git(join(workspace, "mod"), "commit", "--quiet", "--allow-empty", "-m", "advance");
  git(workspace, "add", "-f", "mod");
};

/** ADR 0365 決定2: 記録が持てない entry —— 2つの commit の間で gitlink を足した・進めた path だけを返す。 */
describe("gitlinkChanges は2つの commit の間で gitlink を足した・進めた path を返す(ADR 0365 決定2)", () => {
  it("gitlink を足せば path を返す", () => {
    expect(gitlinksBetween(() => {}, addSubmodule)).toEqual(["mod"]);
  });

  it("gitlink を進めれば path を返す", () => {
    expect(gitlinksBetween(addSubmodule, advanceSubmodule)).toEqual(["mod"]);
  });

  it("gitlink を消しても返さない", () => {
    expect(gitlinksBetween(addSubmodule, (workspace) => git(workspace, "rm", "--quiet", "-f", "mod"))).toEqual([]);
  });

  it("gitlink を tree の file に置き換えても返さない", () => {
    expect(gitlinksBetween(addSubmodule, (workspace) => {
      git(workspace, "rm", "--quiet", "-f", "mod");
      put(workspace, "mod/a", "a\n");
    })).toEqual([]);
  });

  it("fork 元にあって触っていない gitlink は返さない", () => {
    expect(gitlinksBetween(addSubmodule, (workspace) => put(workspace, "README.md", "changed\n"))).toEqual([]);
  });

  it(".gitmodules の ignore = all が名指す gitlink を進めても返す", () => {
    expect(gitlinksBetween((workspace, source) => {
      addSubmodule(workspace, source);
      git(workspace, "config", "-f", ".gitmodules", "submodule.mod.ignore", "all");
    }, advanceSubmodule)).toEqual(["mod"]);
  });

  it("submodule の path を git mv で移せば移動先の path を返す", () => {
    expect(gitlinksBetween(addSubmodule, (workspace) => git(workspace, "mv", "mod", "moved"))).toEqual(["moved"]);
  });
});

/** ADR 0303 決定2: worker の記録の言語を repo / host の `language` / `outputStyle` に動かさせない。
 *  値1つのキーなので flag tier が丸ごと置き換え(#2454 の実測)、拒否ではなく上書きで閉じる。workspace の tracked な
 *  ファイルが運んでいれば隠されるので拒まれない(ADR 0346 決定4)。 */
describe("Harness の language / outputStyle の固定(ADR 0303 決定2)", () => {
  it("worker 設定の両プロファイルと tool-surface probe の inline --settings は、同じ盤面の定数から2キーを載せる", () => {
    expect(LANGUAGE_AND_OUTPUT_STYLE_PINNED).toEqual({ language: "english", outputStyle: "default" });
    for (const taskType of ["work", "review"] as const) {
      expect(
        buildSandboxSettings({ taskType, workspacePath: "/home/pi/work/tidepool", ...HOST }),
      ).toMatchObject(LANGUAGE_AND_OUTPUT_STYLE_PINNED);
    }
    const { args } = toolSurfaceProbeSpec("/tmp/tidepool-tools-neutral", "/tmp/tidepool-claude-config-neutral");
    expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toMatchObject(LANGUAGE_AND_OUTPUT_STYLE_PINNED);
  });

  it("tracked な .claude/settings.json が language / outputStyle を持っていても拒否せず、隠す", () => {
    withRecorded((workspace) => putSettings(workspace, "settings.json", { language: "japanese", outputStyle: "Explanatory" }), (workspace) => {
      expect(recordedSettingsDisposition(workspace, "HEAD")).toEqual({ hide: [".claude/settings.json"] });
    });
  });
});

/** ADR 0360 決定1: 判定の入力は記録(名前の場所の ref の tree)だけ。settings の entry は種類を問わず外し、`.claude` が tree object で
 *  ない tree は盤面が隠せない形。 */
describe("recordedSettingsDisposition は ref の tree で決める(ADR 0360 決定1)", () => {
  it("通常の dir の settings.json は外す", () => {
    withRecorded((workspace) => putSettings(workspace, "settings.json", { env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } }), (workspace) => {
      expect(recordedSettingsDisposition(workspace, "HEAD")).toEqual({ hide: [".claude/settings.json"] });
    });
  });

  it("tracked な settings.local.json があれば両方外す", () => {
    withRecorded((workspace) => {
      putSettings(workspace, "settings.json", {});
      putSettings(workspace, "settings.local.json", { permissions: { allow: ["Bash(*)"] } });
    }, (workspace) => {
      expect(recordedSettingsDisposition(workspace, "HEAD")).toEqual({ hide: [".claude/settings.json", ".claude/settings.local.json"] });
    });
  });

  it("tree として commit された settings.json も外す", () => {
    withRecorded((workspace) => {
      mkdirSync(join(workspace, ".claude", "settings.json"), { recursive: true });
      writeFileSync(join(workspace, ".claude", "settings.json", "inner"), "x");
    }, (workspace) => {
      expect(recordedSettingsDisposition(workspace, "HEAD")).toEqual({ hide: [".claude/settings.json"] });
    });
  });

  it("symlink の .claude は隠せない形(symlink)", () => {
    withRecorded((workspace) => {
      putSettings(join(workspace, "real"), "settings.json", {});
      symlinkSync("real/.claude", join(workspace, ".claude"));
    }, (workspace) => {
      expect(recordedSettingsDisposition(workspace, "HEAD")).toEqual({ hide: [], unhideable: { path: ".claude", type: "symlink" } });
    });
  });

  it("gitlink の .claude は隠せない形(gitlink)", () => {
    withRecorded((workspace) => {
      // 入れ子の repo を add すると gitlink として記録される
      const nested = join(workspace, ".claude");
      mkdirSync(nested);
      git(nested, "init", "--quiet");
      git(nested, "commit", "--quiet", "--allow-empty", "-m", "nested");
    }, (workspace) => {
      expect(recordedSettingsDisposition(workspace, "HEAD")).toEqual({ hide: [], unhideable: { path: ".claude", type: "gitlink" } });
    });
  });

  it("blob の .claude は隠せない形(blob)", () => {
    withRecorded((workspace) => writeFileSync(join(workspace, ".claude"), "not a directory"), (workspace) => {
      expect(recordedSettingsDisposition(workspace, "HEAD")).toEqual({ hide: [], unhideable: { path: ".claude", type: "blob" } });
    });
  });

  it(".claude が無ければ何も無い", () => {
    withRecorded((workspace) => writeFileSync(join(workspace, "README.md"), "x"), (workspace) => {
      expect(recordedSettingsDisposition(workspace, "HEAD")).toEqual({ hide: [] });
    });
  });
});

/** issue #378 の deny hook の挙動そのもの。テストは組み立てた settings から
 *  コマンドを取り出して**実行**する(literal の写しではなく、盤面が実際に spawn
 *  へ渡す文字列が動くことを確かめる)。判定の情報源は hook 入力の `agent_id` —
 *  実測(CLI 2.1.235)で subagent の tool 呼び出しにだけ付き、親スレッドの
 *  呼び出しには付かないことを確認済み。 */
describe("盤面 verb deny hook の挙動(issue #378)", () => {
  const command = () =>
    buildSandboxSettings({
      taskType: "work",
      workspacePath: "/home/pi/work/tidepool",
      ...HOST,
    }).hooks.PreToolUse[0].hooks[0].command;

  const runHook = (stdin: string) => {
    const result = spawnSync("sh", ["-c", command()], { input: stdin, encoding: "utf8" });
    expect(result.error).toBeUndefined();
    return result.stdout;
  };

  it("subagent(agent_id あり)からの盤面 verb は deny — 理由は英語で親スレッドへ誘導する", () => {
    const out = runHook(
      JSON.stringify({
        agent_id: "a310473ecb0af5373",
        agent_type: "general-purpose",
        tool_name: "mcp__tidepool__log_decision",
        tool_input: {},
      }),
    );
    const parsed = JSON.parse(out);
    expect(parsed.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(parsed.hookSpecificOutput.permissionDecisionReason).toContain("main-thread only");
  });

  it("親スレッド(agent_id なし)からの盤面 verb は素通し — hook は何も言わない", () => {
    expect(
      runHook(JSON.stringify({ tool_name: "mcp__tidepool__log_decision", tool_input: {} })),
    ).toBe("");
  });

  it("読めない hook 入力は deny に倒す — 「親スレッドだと確認できた」ときだけ通す(fail-closed)", () => {
    // matcher が盤面 verb に絞っているので、この fail-closed の爆風半径は盤面
    // verb だけ — vendor が入力形式を変えた日に、subagent を黙って通すのではなく
    // 盤面呼び出しが音を立てて落ちる側に倒れる。
    const parsed = JSON.parse(runHook("{ not json"));
    expect(parsed.hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("subagent でも盤面 verb 以外は deny しない — vendor の matcher 意味論が広がっても非盤面 tool の制限(やらないこと)に染み出さない", () => {
    expect(
      runHook(
        JSON.stringify({ agent_id: "a310473ecb0af5373", tool_name: "Read", tool_input: {} }),
      ),
    ).toBe("");
  });
});

/** ADR 0559 決定3・5: 取得の行き先を拒む hook。上と同じく、組み立てた settings のコマンドを実行して確かめる。 */
describe("行き先の外の WebFetch を拒む hook(ADR 0559 決定3・5)", () => {
  const webFetchHook = (fetchDomains?: readonly string[] | "any") =>
    buildSandboxSettings({ taskType: "review", workspacePath: "/home/pi/work/tidepool", ...HOST, fetchDomains }).hooks.PreToolUse.find(({ matcher }) => matcher === "WebFetch");
  /** hook の拒否の理由。何も言わなければ(素通し)null。 */
  const denial = (stdin: string) => {
    const result = spawnSync("sh", ["-c", webFetchHook(["listed.com", "*.example.com"])!.hooks[0].command], { input: stdin, encoding: "utf8" });
    expect([result.status, result.stderr]).toEqual([0, ""]);
    if (result.stdout === "") return null;
    const { permissionDecision, permissionDecisionReason } = JSON.parse(result.stdout).hookSpecificOutput;
    expect(permissionDecision).toBe("deny");
    return permissionDecisionReason;
  };
  const call = (url: unknown, extra = {}) => JSON.stringify({ tool_name: "WebFetch", tool_input: { url, prompt: "q" }, ...extra });
  const REASON =
    "In this session the web fetch tool opens only pages on these domains: listed.com, *.example.com. This URL is not on any of them, and a retry does not change that.";

  it.each([undefined, "any"] as const)("拒む行き先が無い session(取得の範囲が %s)には置かない", (fetchDomains) => {
    expect(webFetchHook(fetchDomains)).toBeUndefined();
  });

  it.each([
    "https://listed.com/a?b=c#d",
    "http://LISTED.com:8443/",
    "https://a.example.com/",
    "https://a.b.EXAMPLE.com/",
    "https://user@listed.com/",
  ])("列挙したドメインの %s は素通し", (url) => {
    expect(denial(call(url))).toBeNull();
  });

  it.each([
    "https://evil.test/",
    "https://docs.python.org/3/",
    "https://listed.com@evil.test/",
    "https://listed.com:x@evil.test/",
    "https://evil.test/#@listed.com",
    "https://evil.test\\@listed.com/",
    "https://evil-listed.com/",
    "https://listed.com.evil.test/",
    "https://sub.listed.com/",
    "https://evil.test./",
    "https://listed.com./",
    // Bash の側と同じく、`*.example.com` は `example.com` そのものを含まない
    "https://example.com/",
    "https://evilexample.com/",
    "https://127.0.0.1/",
    "listed.com",
    "",
    undefined,
    { host: "listed.com" },
  ])("列挙したドメインの上にあると言えない %j は、取得できるドメインを名指す理由で拒む", (url) => {
    expect(denial(call(url))).toBe(REASON);
  });

  it.each(["{ not json", "", "null", "{}"])("読めない hook 入力 %j も同じ理由で拒む", (stdin) => {
    expect(denial(stdin)).toBe(REASON);
  });

  it("subagent の呼び出しも同じに扱う", () => {
    const subagent = { agent_id: "a310473ecb0af5373", agent_type: "general-purpose" };
    expect(denial(call("https://evil.test/", subagent))).toBe(REASON);
    expect(denial(call("https://listed.com/", subagent))).toBeNull();
  });
});

/** ADR 0452 決定3・5: 走っている subagent の門の台帳を書く hook。宣言の形は #4119 で盤面の spawn に載せて発火を測った形
 *  (matcher の無い entry に command の hook 1つ)—— `-p` は検証に落ちた settings を黙って捨てるので、形を literal で固定する。 */
describe("走っている subagent の台帳の hook(ADR 0452 決定3・5)", () => {
  it("どちらのプロファイルも SubagentStart / SubagentStop を matcher なしで宣言し、hook は session の台帳を名指す", () => {
    for (const taskType of ["work", "review"] as const) {
      const { hooks } = buildSandboxSettings({ taskType, workspacePath: "/home/pi/work/tidepool", ...HOST });
      for (const event of ["SubagentStart", "SubagentStop"] as const) {
        expect(hooks[event]).toEqual([{ hooks: [{ type: "command", command: expect.stringContaining(`'${LEDGER}'`) }] }]);
      }
    }
  });

  it("台帳は worker の sandbox の書き込み先(workspace・task temp)のどれの下にも無い", () => {
    for (const taskType of ["work", "review"] as const) {
      const { allowWrite } = buildSandboxSettings({ taskType, workspacePath: "/home/pi/.tidepool/workspaces/tidepool/1", ...HOST }).sandbox.filesystem;
      for (const writable of allowWrite) expect(LEDGER === writable || LEDGER.startsWith(`${writable}/`)).toBe(false);
    }
  });

  it("上限に届いた台帳には hook が何も足さない(ADR 0477 決定3)", () => {
    const logDir = mkdtempSync(join(tmpdir(), "tidepool-ledger-hook-"));
    try {
      const ledger = claudeLedgerPath(logDir, "task", 1);
      const { hooks } = buildSandboxSettings({ taskType: "work", workspacePath: "/home/pi/work/tidepool", ...HOST, subagentLedger: ledger, subagentLedgerLimit: 30 });
      const run = () => spawnSync("sh", ["-c", hooks.SubagentStart[0].hooks[0].command], { input: JSON.stringify({ hook_event_name: "SubagentStart", agent_id: "a1" }), encoding: "utf8" });
      expect([run().status, run().status, run().stdout]).toEqual([0, 0, ""]);
      expect(claudeSubagents(logDir)("task", 1)).toEqual({ running: 1 });
      expect(readFileSync(ledger, "utf8").trim().split("\n")).toHaveLength(1);
      // 盤面が足す切れた印は、門を閉じる
      cutAtLimit(ledger);
      expect(claudeSubagents(logDir)("task", 1)).toMatchObject({ closed: expect.any(String) });
    } finally {
      rmSync(logDir, { recursive: true, force: true });
    }
  });

  it("hook は stdin の hook 入力を1行ずつ台帳に足し、何も出力しない —— 盤面の読み口が数える形で書く", async () => {
    const logDir = mkdtempSync(join(tmpdir(), "tidepool-ledger-hook-"));
    try {
      const ledger = claudeLedgerPath(logDir, "task", 1);
      const { hooks } = buildSandboxSettings({ taskType: "work", workspacePath: "/home/pi/work/tidepool", ...HOST, subagentLedger: ledger });
      const run = (event: "SubagentStart" | "SubagentStop", stdin: string) => {
        const result = spawnSync("sh", ["-c", hooks[event][0].hooks[0].command], { input: stdin, encoding: "utf8" });
        expect([result.status, result.stdout]).toEqual([0, ""]);
      };
      run("SubagentStart", JSON.stringify({ hook_event_name: "SubagentStart", agent_id: "a1" }));
      expect(claudeSubagents(logDir)("task", 1)).toEqual({ running: 1 });
      run("SubagentStop", `${JSON.stringify({ hook_event_name: "SubagentStop", agent_id: "a1", last_assistant_message: "two\nlines" })}\n`);
      expect(claudeSubagents(logDir)("task", 1)).toEqual({ running: 0 });
      // 読めない入力は文字列の行として残り、門を閉じる
      run("SubagentStart", "{ not json");
      expect(claudeSubagents(logDir)("task", 1)).toEqual({ closed: "an unreadable line 3 in the ledger" });
    } finally {
      rmSync(logDir, { recursive: true, force: true });
    }
  });
});

/** ADR 0033 追記(issue #146): サンドボックスのネットワーク既定は loopback への
 *  **listen** を拒否する。ADR 0033 本文の「ネットワークは現状のまま開放」は bind
 *  に関して実態と食い違っていた。実測(macOS 2.1.220)では `app.listen(0,
 *  "127.0.0.1")` が拒否されて `listener.address()` が null を返し、
 *  `bootTidepool` を呼ぶテストファイルが 93 file 落ちる — このキー1つで 152
 *  file / 858 tests が全 green になった。
 *
 *  ADR 0034 は「worker が自前のサーバーを loopback に立てて叩くのは正当な作業
 *  (npm test / webui-e2e)」と既に明言しており、これはその線をコード定数にした
 *  ものである。宛先(人間面)で塞ぐのは #140 / ADR 0034 の領分で、「bind は許すが
 *  人間ポート宛は塞ぐ」は両立する。
 *
 *  ADR 0139 / issue #793: 盤面は `deniedDomains` に何も入れない。ネットワークの
 *  床は CLI の proxy の既定 deny の側にあり、tailnet 名も
 *  `allowed_domains` のふつうの値として扱う。キーは空配列のまま残す。 */
describe("buildSandboxSettings の network(ADR 0033 追記 / issue #146, ADR 0139 / issue #793)", () => {
  // 期待値は独立した literal — ブロックまるごと置くので、キーが増えれば落ちる
  // (ベンダー既定の意味論に依存する床なので、黙って広がってはならない)。
  // `allowUnixSockets` / `allowAllUnixSockets` が無いことも、この照合が守る床の1つ。CLI は自分の
  // messaging socket を `$CLAUDE_CODE_TMPDIR/cc-socks/<pid>.sock`(`XDG_RUNTIME_DIR` を渡さない worker では task temp の中、
  // allow の内側)に置き、`CLAUDE_CODE_MESSAGING_SOCKET` / `_TOKEN` を Bash の子にも渡す。path が 103 byte を超えるか、途中の dir を
  // 共有の dir と読めば `/tmp/cc-socks-<uid>/<pid>.sock` に置く(固定版 2.1.337 の binary)。sandbox の中から connect できないのは
  // unix socket の既定の拒否だけによる(#3809 の実測、ADR 0517 決定1)。版上げのたびに適合試験の `messaging socket: connect refused` の行が測る。
  it("どちらのプロファイルも未許可 egress を閉じ、loopback listen を共有し、deny には何も入れない", () => {
    for (const taskType of ["work", "review"] as const) {
      expect(
        buildSandboxSettings({
          taskType,
          workspacePath: "/home/pi/work/tidepool",
          ...HOST,
        }).sandbox.network,
      ).toEqual({
        allowLocalBinding: true,
        strictAllowlist: true,
        deniedDomains: [],
      });
    }
  });

  it("workspace の許可ドメインを両プロファイルへ渡し、未許可 host は決定的に拒否する(ADR 0072)", () => {
    for (const taskType of ["work", "review"] as const) {
      expect(
        buildSandboxSettings({
          taskType,
          workspacePath: "/home/pi/work/tidepool",
          ...HOST,
          allowedDomains: ["registry.npmjs.org"],
        }).sandbox.network,
      ).toEqual({
        allowLocalBinding: true,
        strictAllowlist: true,
        allowedDomains: ["registry.npmjs.org"],
        deniedDomains: [],
      });
    }
  });
});
