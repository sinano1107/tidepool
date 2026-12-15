import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkSkillSurface, readInitEnumeration, resolveSpawnDenies, spawnDisallowedTools } from "../src/claude-worker.js";
import { buildSandboxSettings } from "../src/sandbox.js";

// ADR 0501 決定1・3: Claude の spawn は許可リストが閉じるものをすべて `skillOverrides` の `off` で閉じ、記録は閉じたものを許可の側に
// 数えない。決定2: init 行の skill の面は過剰の側だけを見る。

/** clean(鍵が許す集合の中)・forked(`context` + `agent`)の skill と、違反した command `grp:inner` を運ぶ checkout。 */
function violatingCheckout(): string {
  const ws = mkdtempSync(join(tmpdir(), "tidepool-skill-off-"));
  const put = (path: string, text: string) => {
    mkdirSync(join(ws, path, ".."), { recursive: true });
    writeFileSync(join(ws, path), text);
  };
  put(".claude/skills/clean/SKILL.md", "---\nname: clean\ndescription: Fine.\n---\nbody\n");
  put(".claude/skills/forked/SKILL.md", "---\nname: forked\ncontext: fork\nagent: prober\n---\nbody\n");
  put(".claude/commands/grp/inner.md", "---\nallowed-tools: Bash\n---\nbody\n");
  return ws;
}

const ENUMERATED = { skills: ["clean", "forked", "debug", "guide"], agents: [], slashCommands: ["clean", "forked", "debug", "guide", "grp:inner", "compact"] };
const BUNDLED = { skills: ["debug", "guide"], agents: [], slashCommands: ["debug", "guide", "compact", "usage"] };
const CHECKOUT = { carried: ["clean", "forked"], entries: ["clean", "forked"] };
const COPIES = new Map([["guide", "tidepool-unlocked:guide"]]);

describe("resolveSpawnDenies の閉じる集合(ADR 0501 決定1・3)", () => {
  it("差分・withheld の skill と command・写しを届けた名前(元と同梱)をすべて off に入れ、記録の permitted と host から外す", () => {
    const ws = violatingCheckout();
    const enforcement = resolveSpawnDenies(["@host", "clean"], ENUMERATED, BUNDLED, CHECKOUT, ws, COPIES);
    expect(enforcement.skillOff).toEqual(["forked", "grp:inner", "guide"]);
    expect(enforcement.skills).toMatchObject({
      workspace: ["clean", "forked"],
      host: ["debug"],
      permitted: ["clean", "debug", "tidepool-unlocked:guide"],
      withheld: [{ name: "forked" }, { name: "grp:inner" }],
    });
    expect(enforcement.disableSlashCommands).toBe(false);
  });

  it("写しを届けた名前は列挙に無くても off に入る —— 同じ名前の command は列挙の skills に出ない(#2988)", () => {
    const ws = violatingCheckout();
    const enforcement = resolveSpawnDenies(["*"], { ...ENUMERATED, skills: ["clean"] }, { ...BUNDLED, skills: [] }, CHECKOUT, ws, new Map([["deploy", "tidepool-unlocked:deploy"]]));
    expect(enforcement.skillOff).toEqual(["forked", "grp:inner", "deploy"]);
  });

  it("組み込みの command は中立の cwd の ping の slash_commands からその skills を引いたもの", () => {
    expect(resolveSpawnDenies(["*"], ENUMERATED, BUNDLED, CHECKOUT, violatingCheckout()).builtInCommands).toEqual(["compact", "usage"]);
  });

  it("空の許可リストはフラグが全部を閉じるので off を書かず、閉じていない同梱の skill も無い", () => {
    const enforcement = resolveSpawnDenies([], ENUMERATED, BUNDLED, CHECKOUT, violatingCheckout(), COPIES);
    expect(enforcement.skillOff).toEqual([]);
    expect(enforcement.disableSlashCommands).toBe(true);
    expect(enforcement.skills).toMatchObject({ host: [], withheld: [{ name: "forked" }, { name: "grp:inner" }] });
  });

  it("--disallowedTools は skill の token を持たず、Workflow と subagent の deny を残す", () => {
    expect(spawnDisallowedTools("work", ["prober"])).toBe("Workflow,Agent(prober)");
  });
});

describe("per-task の設定 file の skillOverrides(ADR 0501 決定1)", () => {
  const input = { taskType: "work" as const, workspacePath: "/ws", taskTemp: "/tt", configDir: "/cfg", subagentLedger: "/dev/null", lib64: false };

  it("閉じる名前を列挙に出る綴りのまま off の鍵にする", () => {
    expect(buildSandboxSettings({ ...input, skillOff: ["forked", "grp:inner"] }).skillOverrides).toEqual({ forked: "off", "grp:inner": "off" });
  });

  it("閉じる名前が無ければ鍵を書かない", () => {
    expect(buildSandboxSettings(input)).not.toHaveProperty("skillOverrides");
  });
});

describe("列挙の ping の読み", () => {
  it("init 行の skills・agents・slash_commands を読み、どれかが読めなければ何も返さない", () => {
    const init = { type: "system", subtype: "init", skills: ["tdd"], agents: ["claude"], slash_commands: ["tdd", "compact"] };
    expect(readInitEnumeration(init)).toEqual({ skills: ["tdd"], agents: ["claude"], slashCommands: ["tdd", "compact"] });
    expect(readInitEnumeration({ ...init, slash_commands: undefined })).toBeNull();
  });
});

describe("init 行の skill の面の検査(ADR 0501 決定2)", () => {
  const expected = { permitted: ["clean", "tidepool-unlocked:guide"], off: ["forked", "grp:inner", "guide"], builtInCommands: ["compact"] };
  const check = (skills: string[] | null, slashCommands: string[] | null) => checkSkillSurface({ skills, slashCommands }, expected);

  it("許可した集合の中だけが載り、閉じた名前が slash_commands に無ければ成立 —— 写しの呼び名も許可に数える", () => {
    expect(check(["clean", "tidepool-unlocked:guide"], ["clean", "tidepool-unlocked:guide", "compact"])).toEqual({ available: true });
  });

  it("不足の側(許可したのに載らない)では止めない", () => {
    expect(check([], [])).toEqual({ available: true });
  });

  it("許可の外の名前が skills にあれば不成立で、その名前を言う", () => {
    const result = check(["clean", "debug"], ["clean", "debug"]);
    expect(result.available === false && result.reason).toContain("debug");
  });

  it("閉じた command が slash_commands に残れば不成立で、その名前を言う", () => {
    const result = check(["clean"], ["clean", "grp:inner"]);
    expect(result.available === false && result.reason).toContain("grp:inner");
  });

  it("off が消せない組み込みの command が同じ名前で残っても止めない", () => {
    expect(checkSkillSurface({ skills: [], slashCommands: ["guide"] }, { ...expected, builtInCommands: ["guide"] })).toEqual({ available: true });
  });

  it.each([
    ["skills", null, []],
    ["slash_commands", [], null],
  ] as const)("%s が読めなければ不成立", (field, skills, slashCommands) => {
    const result = check(skills as string[] | null, slashCommands as string[] | null);
    expect(result.available === false && result.reason).toContain(field);
  });
});
