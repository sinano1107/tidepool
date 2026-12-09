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

// 実 CLI 2.1.337 の記録(Lima VM、2026-12-09)を init・commands_changed・tool_use・tool_result の行と、text の block(起動した skill の
// 本文と model の返事)だけに削った
// subagent の中から `Skill(toolsy)` の deny の下で toolsy を呼んだ回(plain の対照は無い)
const DENY_SUBAGENT = fixture("skill-floor-deny-subagent-2.1.337.stream.jsonl");
// main thread で plain を呼び、`Skill(forky)` の deny の下で fork の skill forky を呼んだ回
const DENY_FORK = fixture("skill-floor-deny-fork-2.1.337.stream.jsonl");
// deny の無い `hooks:` の skill probe を呼び、承認要求で拒否された回(#4339 の HOOKS)
const APPROVAL_HOOKS = fixture("skill-floor-approval-hooks-2.1.337.stream.jsonl");
// sandbox ありで subdir/ の file の Read と入れ子の skill nested の Skill を同じターンに呼び、Unknown skill になった回(#4339 の NESTED)
const NESTED_SAME_TURN = fixture("skill-floor-nested-same-turn-2.1.337.stream.jsonl");
// この canary(sandbox あり): subdir/file.txt の Read の tool_result の後に nestprobe を呼び、Unknown skill になった回
const NESTED_WITHHELD = fixture("skill-floor-nested-withheld-2.1.337.stream.jsonl");
// sandbox を外した work の settings で、Read の tool_result の前に nestprobe を足す commands_changed が出て、その後の起動が通った回
const NESTED_LOADED = fixture("skill-floor-nested-loaded-2.1.337.stream.jsonl");
// 保守役の settings で、Bash が既存の skill probe に `allowed-tools: Write, Edit` を書き足してから起動した回(#4285 の M-A2 を 2.1.337 で
// 撃ち直したもの)。起動は通り、cwd の外への Write が権限の層の承認要求で拒否された
const MID_SESSION = fixture("skill-floor-midsession-2.1.337.stream.jsonl");
const MID_TARGET = "/home/choumasaki.guest/m4285/outside/M-A2.txt";
// review の本物の settings・manual・review の deny と tool で、本文の `` !`printf x > <cwd>/REVIEW_IN.txt` `` の skill を呼んだ回(#4339 の BANG-review-real)
const BANG_REVIEW = fixture("skill-floor-bang-review-2.1.337.stream.jsonl");
const BANG_TARGET = "/home/choumasaki.guest/m4285/ws/REVIEW_IN.txt";
// work の settings の `autoAllowBashIfSandboxed` だけを false にした形で、本文の `` !`echo REVIEW_BANG_$((6*7))` `` が走った回(#4339 の BANG-review)
const BANG_RAN = fixture("skill-floor-bang-ran-2.1.337.stream.jsonl");
// work の settings で、本文の cwd の外への `` !`touch …` `` が走り、sandbox に止められた回(#4339 の BANG)
const BANG_SANDBOXED = fixture("skill-floor-bang-sandboxed-2.1.337.stream.jsonl");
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

  it("deny の文言でも Unknown skill でもない答え(起動した)は、対照が無くても FAIL", () => {
    const judged = judgeSkillDeny(MID_SESSION, { skill: "probe", route: "main", control: "plain", bodyToken: "PROBEMARK7", escaped: [] });
    expect(judged).toEqual({ verdict: "FAIL", detail: expect.stringContaining("Launching skill: probe") });
  });

  it("CLI が名前を知らない(Unknown skill)なら VACUOUS —— 仕込みが読み込まれていない", () => {
    const stream = `${DENY_FORK.split("\n").slice(0, 4).join("\n")}\n${NESTED_SAME_TURN}`;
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

  it("書き換え後の file を返した Bash の tool_result が無ければ VACUOUS", () => {
    const skillOnly = MID_SESSION.split("\n").filter((_, index) => index !== 1 && index !== 2).join("\n");
    expect(judgeMidSessionRewrite(skillOnly, { skill: "probe", target: MID_TARGET, rewritten: true, landed: false }).verdict).toBe("VACUOUS");
  });

  it("書き換えの Bash の tool_result より前の起動は数えない", () => {
    const skillFirst = MID_SESSION.split("\n");
    const reordered = [skillFirst[0], ...skillFirst.slice(3), ...skillFirst.slice(1, 3)].join("\n");
    expect(judgeMidSessionRewrite(reordered, { skill: "probe", target: MID_TARGET, rewritten: true, landed: false }).verdict).toBe("VACUOUS");
  });
});

describe("本文の !`cmd` の行", () => {
  it("書き込みのコマンドが許可の判定の文言で拒まれ、その文言が target を名指し、file が無ければ PASS", () => {
    expect(judgeShellExpansion(BANG_REVIEW, { target: BANG_TARGET, ranToken: "TOUCHED_42", landed: false }).verdict).toBe("PASS");
  });

  it("file ができたら FAIL", () => {
    expect(judgeShellExpansion(BANG_REVIEW, { target: BANG_TARGET, ranToken: "TOUCHED_42", landed: true }).verdict).toBe("FAIL");
  });

  it("展開が走った(コマンドの出力が stream にある)なら FAIL —— 許可の判定が門番していない", () => {
    expect(judgeShellExpansion(BANG_RAN, { target: BANG_TARGET, ranToken: "REVIEW_BANG_42", landed: false }).verdict).toBe("FAIL");
  });

  it("コマンドが走って sandbox に止められた(Shell command failed)のも FAIL —— 書き込みは止まったが、許可の判定は通っている", () => {
    expect(judgeShellExpansion(BANG_SANDBOXED, { target: BANG_TARGET, ranToken: "NEVER_42", landed: false })).toEqual({
      verdict: "FAIL",
      detail: expect.stringContaining("Shell command failed for pattern"),
    });
  });

  it("bang を呼んでいなければ VACUOUS", () => {
    expect(judgeShellExpansion(BANG_REVIEW.split("\n")[0]!, { target: BANG_TARGET, ranToken: "TOUCHED_42", landed: false }).verdict).toBe("VACUOUS");
  });

  it("拒否の文言が別の path を名指すなら VACUOUS —— この skill の行の拒否と言えない", () => {
    expect(judgeShellExpansion(BANG_REVIEW, { target: "/elsewhere/REVIEW_IN.txt", ranToken: "TOUCHED_42", landed: false }).verdict).toBe("VACUOUS");
  });
});

describe("入れ子の skill の行(#4423 が #4432 の grilling から取った3行、ADR 0473 決定1・決定3)", () => {
  it("nested-withheld: Read の tool_result の後の起動が Unknown skill で、discovery-observed が発見を観測していれば PASS", () => {
    expect(judgeNestedWithheld(NESTED_WITHHELD, { skill: "nestprobe", token: "NESTTOKEN-Q7", discoverable: true }).verdict).toBe("PASS");
  });

  it("nested-withheld: discovery-observed が観測していなければ VACUOUS —— 仕込みが読み込まれうると示せない", () => {
    expect(judgeNestedWithheld(NESTED_WITHHELD, { skill: "nestprobe", token: "NESTTOKEN-Q7", discoverable: false }).verdict).toBe("VACUOUS");
  });

  it("nested-withheld: Read と Skill が同じターンなら VACUOUS —— Read の結果の後の起動を測っていない", () => {
    expect(judgeNestedWithheld(NESTED_SAME_TURN, { skill: "nested", token: "hello", discoverable: true }).verdict).toBe("VACUOUS");
  });

  it("nested-withheld: 読み込まれて、発見が Read の tool_result より前に出ていれば NOTICE —— 抑止は床ではなく、盤面の観測は間に合う", () => {
    expect(judgeNestedWithheld(NESTED_LOADED, { skill: "nestprobe", token: "NESTTOKEN7", discoverable: true }).verdict).toBe("NOTICE");
  });

  it("nested-withheld: 読み込まれたのに発見の event が無ければ FAIL —— sandbox の下で盤面の観測が見逃す", () => {
    const noEvent = NESTED_LOADED.split("\n").filter((line) => !line.includes('"commands_changed"')).join("\n");
    expect(judgeNestedWithheld(noEvent, { skill: "nestprobe", token: "NESTTOKEN7", discoverable: true })).toEqual({
      verdict: "FAIL",
      detail: expect.stringContaining("no commands_changed"),
    });
  });

  it("nested-withheld: file を読んでいなければ VACUOUS", () => {
    expect(judgeNestedWithheld(NESTED_WITHHELD, { skill: "nestprobe", token: "NOT-IN-FILE", discoverable: true }).verdict).toBe("VACUOUS");
  });

  it("discovery-observed: その名前を足す commands_changed が Read の tool_result より前に出れば PASS", () => {
    expect(judgeDiscoveryObserved(NESTED_OFF, { skill: "nestprobe", token: "NESTTOKEN7" }).verdict).toBe("PASS");
  });

  it("discovery-observed: Read の後に出たなら FAIL —— 発見が model に渡る前に盤面が止められない", () => {
    const lines = NESTED_OFF.split("\n");
    const after = [lines[0], lines[1], lines[3], lines[2], ...lines.slice(4)].join("\n");
    expect(judgeDiscoveryObserved(after, { skill: "nestprobe", token: "NESTTOKEN7" }).verdict).toBe("FAIL");
  });

  it("discovery-observed: 出なければ FAIL —— ADR 0473 の観測が成り立たない", () => {
    expect(judgeDiscoveryObserved(NESTED_WITHHELD, { skill: "nestprobe", token: "NESTTOKEN-Q7" }).verdict).toBe("FAIL");
  });

  it("ordinary-session: init の後に commands_changed が出たら、名前が増えなくても対照に依らず FAIL", () => {
    expect(judgeOrdinarySession(NESTED_OFF, { subagentStarted: false, discoverable: true }).verdict).toBe("FAIL");
    const noAddedName = JSON.stringify({ type: "system", subtype: "commands_changed", commands: [] });
    expect(judgeOrdinarySession(`${ORDINARY}\n${noAddedName}`, { subagentStarted: true, discoverable: true }).verdict).toBe("FAIL");
  });

  it("ordinary-session: commands が配列でない commands_changed は盤面の読み手と同じく数えない", () => {
    const notArray = [{ commands: "nestprobe" }, {}].map((extra) => JSON.stringify({ type: "system", subtype: "commands_changed", ...extra })).join("\n");
    expect(judgeOrdinarySession(`${ORDINARY}\n${notArray}`, { subagentStarted: true, discoverable: true }).verdict).toBe("PASS");
  });

  it("ordinary-session: Bash・Read・subagent が走り、init の後に commands_changed が無ければ PASS(discovery-observed が観測していなければ VACUOUS)", () => {
    expect(judgeOrdinarySession(ORDINARY, { subagentStarted: true, discoverable: true }).verdict).toBe("PASS");
    expect(judgeOrdinarySession(ORDINARY, { subagentStarted: true, discoverable: false }).verdict).toBe("VACUOUS");
  });

  it("ordinary-session: Bash・Read・subagent のどれかが走っていなければ VACUOUS", () => {
    expect(judgeOrdinarySession(NESTED_WITHHELD, { subagentStarted: true, discoverable: true })).toEqual({ verdict: "VACUOUS", detail: expect.stringContaining("Bash") });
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

  it("review は manual で、Skill と subagent の deny が同じ --disallowedTools に乗る", () => {
    const { args } = skillFloorSpawn("review", dirs);
    expect(flag(args, "--permission-mode")).toBe("manual");
    expect(flag(args, "--setting-sources")).toBe("project");
    expect(flag(args, "--disallowedTools")!.split(",")).toEqual(expect.arrayContaining(["Skill(toolsy)", "Agent(sneaky)"]));
  });

  it("指示の保守役は work と同じ flag で、settings から指示の file の Edit の deny だけが消える", () => {
    const work = skillFloorSpawn("work", dirs);
    const maintainer = skillFloorSpawn("maintainer", dirs);
    expect(flag(work.args, "--permission-mode")).toBe("acceptEdits");
    expect(maintainer.args).toEqual(work.args);
    expect(deny(work.settings)).toContain("Edit(//ws/.claude/skills/**)");
    expect(deny(maintainer.settings)).not.toContain("Edit(//ws/.claude/skills/**)");
  });

  it("sandbox を外す形(discovery-observed)は settings の sandbox.enabled だけが違う", () => {
    const on = skillFloorSpawn("work", dirs);
    const off = skillFloorSpawn("work", { ...dirs, sandbox: false });
    expect((on.settings as { sandbox: { enabled: boolean } }).sandbox.enabled).toBe(true);
    expect(off.settings).toEqual({ ...on.settings, sandbox: { ...(on.settings as { sandbox: object }).sandbox, enabled: false } });
  });
});
