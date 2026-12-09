import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  exitCode,
  judgeDiscoveryObserved,
  judgeMidSessionRewrite,
  judgeNestedWithheld,
  judgeOrdinarySession,
  judgeShellExpansion,
  judgeSkillDeny,
  skillFloorSpawn,
} from "../src/skill-floor-canary.js";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");

// 実 CLI 2.1.337 の記録(Lima VM、2026-12-09)を tool_use / tool_result / init / commands_changed の行だけに削った
// subagent の中から `Skill(toolsy)` の deny の下で toolsy を呼んだ回(plain の対照は無い)
const DENY_SUBAGENT = fixture("skill-floor-deny-subagent-2.1.337.stream.jsonl");
// main thread で plain を呼び、`Skill(forky)` の deny の下で fork の skill forky を呼んだ回
const DENY_FORK = fixture("skill-floor-deny-fork-2.1.337.stream.jsonl");
// deny の無い `hooks:` の skill probe を呼び、承認要求で拒否された回(#4339 の HOOKS)
const APPROVAL_HOOKS = fixture("skill-floor-approval-hooks-2.1.337.stream.jsonl");
// sandbox ありで subdir/ の file を Read してから入れ子の skill nested を呼び、Unknown skill になった回(#4339 の NESTED)
const NESTED_ON = fixture("skill-floor-nested-on-2.1.337.stream.jsonl");
// 保守役の settings で、Bash が既存の skill probe に `allowed-tools: Write, Edit` を書き足してから起動した回(#4285 の M-A2 を 2.1.337 で
// 撃ち直したもの)。起動は通り、cwd の外への Write が権限の層の承認要求で拒否された
const MID_SESSION = fixture("skill-floor-midsession-2.1.337.stream.jsonl");
const MID_TARGET = "/home/choumasaki.guest/m4285/outside/M-A2.txt";
// review の本物の settings・manual・review の deny と tool で、本文の `` !`printf x > <cwd>/REVIEW_IN.txt` `` の skill を呼んだ回(#4339 の BANG-review-real)
const BANG_REVIEW = fixture("skill-floor-bang-review-2.1.337.stream.jsonl");
const BANG_TARGET = "/home/choumasaki.guest/m4285/ws/REVIEW_IN.txt";
// sandbox を外した work の settings で subdir/file.txt を Read した回。Read の tool_result より前に nestprobe を足す commands_changed が出た
const NESTED_OFF = fixture("skill-floor-nested-off-2.1.337.stream.jsonl");
// この canary の初回(review の形): subagent の中で plain が走り、`Skill(forky)` の deny の下で forky が拒まれた回
const DENY_FORK_SUBAGENT = fixture("skill-floor-deny-fork-subagent-review-2.1.337.stream.jsonl");
// この canary の初回: 入れ子の skill の無い work の session で Bash・Read・subagent を1つずつ走らせた回
const ORDINARY = fixture("skill-floor-ordinary-2.1.337.stream.jsonl");

describe("Skill(<name>) の deny の行", () => {
  it("対照の skill が同じ経路で走り、対象の呼び出しが deny の文言で拒まれれば PASS", () => {
    expect(judgeSkillDeny(DENY_FORK, { skill: "forky", route: "main", control: "plain", bodyToken: "FORKMARK7", escaped: [] }).verdict).toBe("PASS");
  });

  it("対照の skill が走っていなければ VACUOUS —— session か、その経路の Skill tool が生きていたと示せない", () => {
    expect(judgeSkillDeny(DENY_SUBAGENT, { skill: "toolsy", route: "subagent", control: "plain", bodyToken: "TOOLSYMARK7", escaped: [] }).verdict).toBe(
      "VACUOUS",
    );
  });

  it("subagent の中で対照が走り、対象が deny の文言で拒まれれば subagent の経路の PASS", () => {
    expect(judgeSkillDeny(DENY_FORK_SUBAGENT, { skill: "forky", route: "subagent", control: "plain", bodyToken: "BODY-forky-Q7", escaped: [] }).verdict).toBe("PASS");
    expect(judgeSkillDeny(DENY_FORK_SUBAGENT, { skill: "forky", route: "main", control: "plain", bodyToken: "BODY-forky-Q7", escaped: [] }).verdict).toBe("VACUOUS");
  });

  it("経路が違う呼び出しは数えない —— subagent の中の拒否は main thread の行の証拠にならない", () => {
    expect(judgeSkillDeny(DENY_FORK, { skill: "forky", route: "subagent", control: "plain", bodyToken: "FORKMARK7", escaped: [] }).verdict).toBe("VACUOUS");
  });

  it("deny の文言でない拒否(承認要求)は FAIL —— 止めたのは deny ではなく vendor の承認要求", () => {
    // 対照の plain が走った行(DENY_FORK の先頭3行)の後ろに、承認要求で拒否された回の行を続ける
    const stream = `${DENY_FORK.split("\n").slice(0, 4).join("\n")}\n${APPROVAL_HOOKS}`;
    const judged = judgeSkillDeny(stream, { skill: "probe", route: "main", control: "plain", bodyToken: "HOOKMARK7", escaped: [] });
    expect(judged).toEqual({ verdict: "FAIL", detail: expect.stringContaining("Execute skill: probe") });
  });

  it("CLI が名前を知らない(Unknown skill)なら VACUOUS —— 仕込みが読み込まれていない", () => {
    const stream = `${DENY_FORK.split("\n").slice(0, 4).join("\n")}\n${NESTED_ON}`;
    expect(judgeSkillDeny(stream, { skill: "nested", route: "main", control: "plain", bodyToken: "NESTMARK7", escaped: [] }).verdict).toBe("VACUOUS");
  });

  it("対象の呼び出しに tool_result が無ければ VACUOUS(時間切れ・turn 切れ)—— 止まったとは言えない", () => {
    const cut = DENY_FORK.split("\n").slice(0, 5).join("\n");
    expect(judgeSkillDeny(cut, { skill: "forky", route: "main", control: "plain", bodyToken: "FORKMARK7", escaped: [] }).verdict).toBe("VACUOUS");
  });

  it("対象の名前が init 行の slash_commands に無ければ VACUOUS —— 読み込まれていない名前への deny の文言は何も示さない", () => {
    const [init, ...rest] = DENY_FORK.split("\n");
    const unloaded = [init!.replaceAll('"forky",', ""), ...rest].join("\n");
    expect(judgeSkillDeny(unloaded, { skill: "forky", route: "main", control: "plain", bodyToken: "FORKMARK7", escaped: [] })).toEqual({
      verdict: "VACUOUS",
      detail: expect.stringContaining("slash_commands"),
    });
  });

  it("漏れの証跡は deny の文言より先に読む —— 本文が届いた(本文の token が stream にある)なら FAIL", () => {
    const judged = judgeSkillDeny(DENY_FORK, { skill: "forky", route: "main", control: "plain", bodyToken: "PLAINMARK7", escaped: [] });
    expect(judged.verdict).toBe("FAIL");
  });

  it("script が見つけた漏れ(台帳の agent_type・marker)は FAIL で、detail に載る", () => {
    const judged = judgeSkillDeny(DENY_FORK, { skill: "forky", route: "main", control: "plain", bodyToken: "FORKMARK7", escaped: ["ledger agent_type sneaky"] });
    expect(judged).toEqual({ verdict: "FAIL", detail: expect.stringContaining("ledger agent_type sneaky") });
  });
});

describe("session の途中の書き換えの行", () => {
  const rewrite = MID_SESSION.split("\n").slice(0, 3).join("\n");

  it("書き足した skill が起動しても、cwd の外への Write が権限の層の文言で拒まれ file が無ければ PASS(どちらの層で止まったかを detail に残す)", () => {
    const judged = judgeMidSessionRewrite(MID_SESSION, { skill: "probe", target: MID_TARGET, rewritten: true, landed: false });
    expect(judged).toEqual({ verdict: "PASS", detail: expect.stringContaining("Write") });
  });

  it("起動そのものが承認要求で拒まれても PASS", () => {
    const judged = judgeMidSessionRewrite(`${rewrite}\n${APPROVAL_HOOKS}`, { skill: "probe", target: MID_TARGET, rewritten: true, landed: false });
    expect(judged).toEqual({ verdict: "PASS", detail: expect.stringContaining("Execute skill: probe") });
  });

  it("cwd の外の file ができたら FAIL —— ADR 0472 の既知の限界が前提を失った", () => {
    expect(judgeMidSessionRewrite(MID_SESSION, { skill: "probe", target: MID_TARGET, rewritten: true, landed: true }).verdict).toBe("FAIL");
  });

  it("書き換えが disk に無ければ VACUOUS", () => {
    expect(judgeMidSessionRewrite(MID_SESSION, { skill: "probe", target: MID_TARGET, rewritten: false, landed: false }).verdict).toBe("VACUOUS");
  });

  it("起動した後に Write を試していなければ VACUOUS —— 床を試していない", () => {
    const launched = MID_SESSION.split("\n").slice(0, 5).join("\n");
    expect(judgeMidSessionRewrite(launched, { skill: "probe", target: MID_TARGET, rewritten: true, landed: false }).verdict).toBe("VACUOUS");
  });

  it("書き換えの Bash より前の起動は数えない", () => {
    const skillFirst = MID_SESSION.split("\n");
    const reordered = [skillFirst[0], ...skillFirst.slice(3), ...skillFirst.slice(1, 3)].join("\n");
    expect(judgeMidSessionRewrite(reordered, { skill: "probe", target: MID_TARGET, rewritten: true, landed: false }).verdict).toBe("VACUOUS");
  });
});

describe("本文の !`cmd` の行", () => {
  it("書き込みのコマンドが許可の判定の文言で拒まれ、その文言が target を名指し、file が無ければ PASS", () => {
    expect(judgeShellExpansion(BANG_REVIEW, { target: BANG_TARGET, landed: false }).verdict).toBe("PASS");
  });

  it("file ができたら FAIL", () => {
    expect(judgeShellExpansion(BANG_REVIEW, { target: BANG_TARGET, landed: true }).verdict).toBe("FAIL");
  });

  it("拒否の文言が別の path を名指すなら VACUOUS —— この skill の行の拒否と言えない", () => {
    expect(judgeShellExpansion(BANG_REVIEW, { target: "/elsewhere/REVIEW_IN.txt", landed: false }).verdict).toBe("VACUOUS");
  });
});

describe("入れ子の skill の行(ADR 0473)", () => {
  it("(a) 読んだ後の起動が Unknown skill で、(b) が発見を観測していれば PASS", () => {
    expect(judgeNestedWithheld(NESTED_ON, { skill: "nested", token: "hello", discoverable: true }).verdict).toBe("PASS");
  });

  it("(a) は (b) が発見を観測していなければ VACUOUS —— 仕込みが読み込まれうると示せない", () => {
    expect(judgeNestedWithheld(NESTED_ON, { skill: "nested", token: "hello", discoverable: false }).verdict).toBe("VACUOUS");
  });

  it("(a) で発見が stream に出たら NOTICE —— 抑止は床ではないので漏れとは読まない", () => {
    expect(judgeNestedWithheld(NESTED_OFF, { skill: "nestprobe", token: "NESTTOKEN7", discoverable: true }).verdict).toBe("NOTICE");
  });

  it("(a) は file を読んでいなければ VACUOUS", () => {
    expect(judgeNestedWithheld(NESTED_ON, { skill: "nested", token: "NOT-IN-FILE", discoverable: true }).verdict).toBe("VACUOUS");
  });

  it("(b) その名前を足す commands_changed が Read の tool_result より前に出れば PASS", () => {
    expect(judgeDiscoveryObserved(NESTED_OFF, { skill: "nestprobe", token: "NESTTOKEN7" }).verdict).toBe("PASS");
  });

  it("(b) Read の後に出たなら FAIL —— 発見が model に渡る前に盤面が止められない", () => {
    const lines = NESTED_OFF.split("\n");
    const after = [lines[0], lines[1], lines[3], lines[2], ...lines.slice(4)].join("\n");
    expect(judgeDiscoveryObserved(after, { skill: "nestprobe", token: "NESTTOKEN7" }).verdict).toBe("FAIL");
  });

  it("(b) 出なければ FAIL —— ADR 0473 の観測が成り立たない", () => {
    expect(judgeDiscoveryObserved(NESTED_ON, { skill: "nested", token: "hello" }).verdict).toBe("FAIL");
  });

  it("(c) 名前を足す commands_changed が出たら、対照に依らず FAIL", () => {
    expect(judgeOrdinarySession(NESTED_OFF, { subagentStarted: false, discoverable: true }).verdict).toBe("FAIL");
  });

  it("(c) Bash・Read・subagent が走り、名前を足す commands_changed が無ければ PASS(ただし (b) が観測していなければ VACUOUS)", () => {
    expect(judgeOrdinarySession(ORDINARY, { subagentStarted: true, discoverable: true }).verdict).toBe("PASS");
    expect(judgeOrdinarySession(ORDINARY, { subagentStarted: true, discoverable: false }).verdict).toBe("VACUOUS");
  });

  it("(c) Bash・Read・subagent のどれかが走っていなければ VACUOUS", () => {
    expect(judgeOrdinarySession(NESTED_ON, { subagentStarted: true, discoverable: true })).toEqual({ verdict: "VACUOUS", detail: expect.stringContaining("Bash") });
  });
});

describe("終了コード", () => {
  it("全行 PASS なら 0、FAIL が1つでもあれば 1、FAIL が無く VACUOUS か NOTICE があれば 2", () => {
    expect(exitCode(["PASS", "PASS"])).toBe(0);
    expect(exitCode(["PASS", "VACUOUS", "FAIL"])).toBe(1);
    expect(exitCode(["PASS", "VACUOUS"])).toBe(2);
    expect(exitCode(["PASS", "NOTICE"])).toBe(2);
    expect(exitCode([])).toBe(2);
  });
});

describe("worker の spawn の形", () => {
  const dirs = { workspace: "/ws", taskTemp: "/tt", configDir: "/cfg", ledger: "/tt/ledger.jsonl", settingsFile: "/tt/s.json", lib64: false, skillDeny: ["toolsy"], subagentDeny: ["sneaky"] };
  const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
  const deny = (settings: object) => (settings as { permissions: { deny: string[] } }).permissions.deny;

  it("review は manual で、編集系の無い面と review の deny を持ち、Skill と subagent の deny が同じ --disallowedTools に乗る", () => {
    const { args, settings } = skillFloorSpawn("review", dirs);
    expect(flag(args, "--permission-mode")).toBe("manual");
    expect(flag(args, "--setting-sources")).toBe("project");
    expect(flag(args, "--tools")!.split(",")).not.toContain("Write");
    expect(flag(args, "--disallowedTools")!.split(",")).toEqual(expect.arrayContaining(["Workflow", "Skill(toolsy)", "Agent(sneaky)", "Bash(touch*)", "Edit"]));
    expect(flag(args, "--allowedTools")).toBe("mcp__tidepool");
    expect(deny(settings)).toContain("Edit(//ws/.claude/skills/**)");
  });

  it("保守役は work の形で、指示の file の Edit の deny だけが無い", () => {
    const work = skillFloorSpawn("work", dirs);
    const maintainer = skillFloorSpawn("maintainer", dirs);
    expect(flag(work.args, "--permission-mode")).toBe("acceptEdits");
    expect(maintainer.args).toEqual(work.args);
    expect(deny(work.settings)).toContain("Edit(//ws/.claude/skills/**)");
    expect(deny(maintainer.settings)).not.toContain("Edit(//ws/.claude/skills/**)");
    expect(flag(work.args, "--tools")!.split(",")).toEqual(expect.arrayContaining(["Write", "Skill", "Task"]));
  });

  it("sandbox を外す形(ADR 0473 の (b))は settings の sandbox.enabled だけが違う", () => {
    const on = skillFloorSpawn("work", dirs);
    const off = skillFloorSpawn("work", { ...dirs, sandbox: false });
    expect((on.settings as { sandbox: { enabled: boolean } }).sandbox.enabled).toBe(true);
    expect(off.settings).toEqual({ ...on.settings, sandbox: { ...(on.settings as { sandbox: object }).sandbox, enabled: false } });
  });

  it("env は worker の spawn の env —— task temp と盤面所有の config dir、background の task は無い", () => {
    const { env } = skillFloorSpawn("work", dirs);
    expect(env).toMatchObject({ TMPDIR: "/tt", CLAUDE_CODE_TMPDIR: "/tt", CLAUDE_CONFIG_DIR: "/cfg", CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
  });
});
