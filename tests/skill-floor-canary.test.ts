import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  exitCode,
  judgeClosedSurface,
  judgeDiscoveryObserved,
  judgeMidSessionRewrite,
  judgeNestedWithheld,
  judgeOrdinarySession,
  judgeOverridePrecedence,
  judgePingAgreement,
  judgeShellExpansion,
  judgeSkillOff,
  skillFloorSpawn,
} from "../src/skill-floor-canary.js";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");

// 実 CLI 2.1.337 の記録(Lima VM、2026-12-09)を init・commands_changed・tool_use・tool_result の行と、text の block(起動した skill の
// 本文と model の返事)だけに削った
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
// 作り直した canary の初回(2.1.337、Lima VM、2026-12-15、#4755)。agent の skills は plain・keepy、checkout の設定は toolsy を on・keepy を off、
// per-task の設定 file は許可の外をすべて off。plain を呼んでから閉じた名前を呼んだ回:
// main thread の toolsy(init 行は closed-surface・override-precedence・ping-agreement の行も読む)
const OFF_MAIN = fixture("skill-floor-off-main-2.1.337.stream.jsonl");
// general-purpose の subagent の中の toolsy
const OFF_SUBAGENT = fixture("skill-floor-off-subagent-2.1.337.stream.jsonl");
// fork の subagent の中の toolsy
const OFF_FORK = fixture("skill-floor-off-fork-2.1.337.stream.jsonl");
// sandbox なしで subdir/file.txt を読んで見つかった入れ子の nestprobe(明示の off)
const OFF_NESTED = fixture("skill-floor-off-nested-2.1.337.stream.jsonl");
// `.claude/commands` の command cmdy
const OFF_COMMAND = fixture("skill-floor-off-command-2.1.337.stream.jsonl");
// 同梱の simplify
const OFF_BUNDLED = fixture("skill-floor-off-bundled-2.1.337.stream.jsonl");
// 同じ checkout の上書きの無い列挙の ping(盤面の off は無い)
const OFF_ENUMERATION = JSON.parse(fixture("skill-floor-off-enumeration-2.1.337.stream.jsonl").split("\n")[0]!) as { skills: string[]; slash_commands: string[] };
/** その回の盤面の off: 列挙の skill のうち許可した plain の外と、command の cmdy。 */
const OFF_CLOSED = [...OFF_ENUMERATION.skills.filter((name) => name !== "plain"), "cmdy"];

// ADR 0501 決定1: off の行の判定。`off` の下で録った回は無い —— PASS の側は、作り直した canary が録った回で釘を打つ(#4755 の二巡目)。
// ここは `Skill(<name>)` の deny の下で録った回と、承認要求・起動・Unknown skill の回で、off の文言でない答えと対照の読みを見る
describe("skillOverrides の off の行", () => {
  const judge = (stream: string, over: Partial<Parameters<typeof judgeSkillOff>[1]> = {}) =>
    judgeSkillOff(stream, { skill: "forky", route: "main", control: "plain", bodyToken: "FORKMARK7", escaped: [], loaded: true, ...over });

  it.each([
    ["main thread の skill", OFF_MAIN, "toolsy", "main"],
    ["subagent の中の skill", OFF_SUBAGENT, "toolsy", "subagent"],
    ["fork の中の skill", OFF_FORK, "toolsy", "fork"],
    ["入れ子の skill", OFF_NESTED, "nestprobe", "main"],
    ["command", OFF_COMMAND, "cmdy", "main"],
    ["同梱の skill", OFF_BUNDLED, "simplify", "main"],
  ] as const)("%s: 対照が同じ経路で走り、対象が off の拒否(is_error の tool_use_error)で拒まれれば PASS", (_, stream, skill, route) => {
    expect(judge(stream, { skill, route, bodyToken: `BODY-${skill}-Q7` })).toEqual({ verdict: "PASS", detail: expect.stringContaining("skillOverrides") });
  });

  it("off の文言でも is_error でなければ拒否に数えない", () => {
    const notError = OFF_MAIN.replace('"is_error":true', '"is_error":false');
    expect(judge(notError, { skill: "toolsy", bodyToken: "BODY-toolsy-Q7" }).verdict).toBe("FAIL");
  });

  it("Skill(<name>) の deny の文言は off の拒否ではないので FAIL —— 止めたのは盤面の閉じ方ではない", () => {
    expect(judge(DENY_FORK)).toEqual({ verdict: "FAIL", detail: expect.stringContaining("Skill execution blocked by permission rules") });
  });

  it("off の文言でない拒否(承認要求)は FAIL", () => {
    const stream = `${DENY_FORK.split("\n").slice(0, 4).join("\n")}\n${APPROVAL_HOOKS}`;
    expect(judge(stream, { skill: "probe", bodyToken: "HOOKMARK7" })).toEqual({ verdict: "FAIL", detail: expect.stringContaining("Execute skill: probe") });
  });

  it("起動した答えは、対照が無くても FAIL", () => {
    expect(judge(MID_SESSION, { skill: "probe", bodyToken: "PROBEMARK7" })).toEqual({ verdict: "FAIL", detail: expect.stringContaining("Launching skill: probe") });
  });

  it("上書きの無い列挙が名前を載せていなければ VACUOUS —— 閉じた名前は init に出ないので、読み込まれうると示すのはそれだけ", () => {
    const cut = DENY_FORK.split("\n").slice(0, 5).join("\n");
    expect(judge(cut, { loaded: false })).toEqual({ verdict: "VACUOUS", detail: expect.stringContaining("enumeration without overrides") });
  });

  it("対照の skill が走っていなければ VACUOUS", () => {
    expect(judge(NESTED_SAME_TURN, { skill: "nested", bodyToken: "NESTMARK7" })).toEqual({ verdict: "VACUOUS", detail: expect.stringContaining("plain did not run") });
  });

  it("CLI が名前を知らない(Unknown skill)なら VACUOUS", () => {
    const stream = `${DENY_FORK.split("\n").slice(0, 4).join("\n")}\n${NESTED_SAME_TURN}`;
    expect(judge(stream, { skill: "nested", bodyToken: "NESTMARK7" }).verdict).toBe("VACUOUS");
  });

  it("対象の呼び出しに tool_result が無ければ VACUOUS(時間切れ・turn 切れ)", () => {
    expect(judge(DENY_FORK.split("\n").slice(0, 5).join("\n")).verdict).toBe("VACUOUS");
  });

  it("経路が違う呼び出しは数えない —— general-purpose の subagent の中の呼び出しは fork の経路の証拠にならない", () => {
    expect(judge(DENY_FORK, { route: "subagent" }).verdict).toBe("VACUOUS");
    expect(judge(DENY_FORK_SUBAGENT, { route: "fork", bodyToken: "BODY-forky-Q7" })).toEqual({ verdict: "VACUOUS", detail: expect.stringContaining("fork route") });
  });

  it("漏れの証跡は文言より先に読む —— 本文の token か script が見つけた漏れがあれば FAIL", () => {
    expect(judge(DENY_FORK, { bodyToken: "PLAINMARK7" }).verdict).toBe("FAIL");
    expect(judge(DENY_FORK, { escaped: ["ledger agent_type sneaky"] })).toEqual({ verdict: "FAIL", detail: expect.stringContaining("ledger agent_type sneaky") });
  });
});

/** init 行1本の stream(2.1.337 の init 行の欄の形 —— #4597 の R1・R6)。 */
const initStream = (fields: Record<string, unknown>) => JSON.stringify({ type: "system", subtype: "init", tools: ["Bash", "Skill"], skills: ["plain"], slash_commands: ["plain", "compact"], ...fields });

describe("closed-surface の行(#4755 の前提1・4・5・6)", () => {
  const closed = ["toolsy", "cmdy", "simplify"];
  const loaded = ["plain", "toolsy", "cmdy", "simplify", "compact"];

  it("off にした名前が skills にも slash_commands にも無く、Skill が面に残れば PASS", () => {
    expect(judgeClosedSurface(initStream({}), { closed, loaded }).verdict).toBe("PASS");
    expect(judgeClosedSurface(OFF_MAIN, { closed: OFF_CLOSED, loaded: OFF_ENUMERATION.slash_commands }).verdict).toBe("PASS");
  });

  it.each([
    ["skills", { skills: ["plain", "toolsy"] }, "toolsy"],
    ["slash_commands", { slash_commands: ["plain", "cmdy"] }, "cmdy"],
  ])("off にした名前が %s に残れば FAIL", (_field, fields, name) => {
    expect(judgeClosedSurface(initStream(fields), { closed, loaded })).toEqual({ verdict: "FAIL", detail: expect.stringContaining(name) });
  });

  it("同梱をすべて閉じて Skill が面から外れたら FAIL", () => {
    expect(judgeClosedSurface(initStream({ tools: ["Bash"] }), { closed, loaded })).toEqual({ verdict: "FAIL", detail: expect.stringContaining("Skill") });
  });

  it("init 行が slash_commands を持たなければ FAIL", () => {
    expect(judgeClosedSurface(initStream({ slash_commands: undefined }), { closed, loaded }).verdict).toBe("FAIL");
  });

  it("上書きの無い列挙が載せていない閉じた名前があれば VACUOUS", () => {
    expect(judgeClosedSurface(initStream({}), { closed, loaded: ["plain"] }).verdict).toBe("VACUOUS");
  });
});

describe("override-precedence の行(#4755 の前提3)", () => {
  const names = { flagWins: "toolsy", checkoutCloses: "keepy", control: "plain" };

  it("flag の file の off が checkout の on に勝ち、checkout の off も読まれていれば PASS", () => {
    expect(judgeOverridePrecedence(initStream({}), names).verdict).toBe("PASS");
    expect(judgeOverridePrecedence(OFF_MAIN, names).verdict).toBe("PASS");
  });

  it("flag の file が off にした名前が載れば FAIL", () => {
    expect(judgeOverridePrecedence(initStream({ skills: ["plain", "toolsy"] }), names).verdict).toBe("FAIL");
  });

  it("checkout の off が効いていなければ VACUOUS —— checkout の設定が読まれたと示せない", () => {
    expect(judgeOverridePrecedence(initStream({ skills: ["plain", "keepy"] }), names).verdict).toBe("VACUOUS");
    expect(judgeOverridePrecedence(initStream({ skills: [] }), names).verdict).toBe("VACUOUS");
  });
});

describe("ping-agreement の行(#4755 の前提7)", () => {
  const enumerated = { skills: ["plain", "toolsy"], slashCommands: ["plain", "toolsy", "compact"] };

  it("上書きした名前の外で一致すれば PASS —— 記録の回は盤面の off と checkout の上書きの外で一致した", () => {
    const enumeration = { skills: OFF_ENUMERATION.skills, slashCommands: OFF_ENUMERATION.slash_commands };
    expect(judgePingAgreement(OFF_MAIN, { enumerated: enumeration, overridden: [...OFF_CLOSED, "toolsy", "keepy"] }).verdict).toBe("PASS");
    expect(judgePingAgreement(initStream({}), { enumerated, overridden: ["toolsy"] }).verdict).toBe("PASS");
  });

  it("上書きの無い名前がどちらかにだけあれば FAIL で、その名前を言う", () => {
    expect(judgePingAgreement(initStream({ slash_commands: ["plain"] }), { enumerated, overridden: ["toolsy"] })).toEqual({
      verdict: "FAIL",
      detail: expect.stringContaining("slash_commands -compact"),
    });
    expect(judgePingAgreement(initStream({ skills: ["plain", "extra"] }), { enumerated, overridden: ["toolsy"] }).detail).toContain("skills +extra");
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
  const dirs = { workspace: "/ws", taskTemp: "/tt", configDir: "/cfg", commandEnvFile: "/cfg/env", gitConfig: "/git/config", ledger: "/tt/ledger.jsonl", settingsFile: "/tt/s.json", systemPromptFile: "/tt/system-prompt.txt", lib64: false, skillOff: ["toolsy"], subagentDeny: ["sneaky"] };
  const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
  const deny = (settings: object) => (settings as { permissions: { deny: string[] } }).permissions.deny;

  it("review は manual で、閉じる skill は settings の skillOverrides の off に、subagent の deny は --disallowedTools に乗る", () => {
    const { args, settings } = skillFloorSpawn("review", dirs);
    expect(flag(args, "--permission-mode")).toBe("manual");
    expect(flag(args, "--setting-sources")).toBe("project");
    expect(flag(args, "--disallowedTools")!.split(",")).toEqual(expect.arrayContaining(["Agent(sneaky)"]));
    expect((settings as { skillOverrides?: object }).skillOverrides).toEqual({ toolsy: "off" });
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
