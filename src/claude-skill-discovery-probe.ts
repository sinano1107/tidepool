/** 入れ子の探索の probe(ADR 0473 決定3): Claude の Harness の封じ込めの確認 question の回答の受理時にだけ撃つ。起動時と pickup ごとには撃たない
 *  —— 探索を起こすには model のターンが要る。 */

import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { atBoardOwnedConfigDir, atNeutralCwd, type BoardCall, readOutput } from "./board-call.js";
import type { BoardCallSetting } from "./board-call-usage.js";
import { claudeBoardCallSpec } from "./claude-board-call-spec.js";
import { probeBoardCall } from "./claude-cli-auth.js";
import { claudeExitFields, claudeStreamObservation, observeClaudeLine, readCommandsChanged } from "./claude-stream-reader.js";
import { boardCallEnv, pinnedModelFlags, spawnTools, writeProbeSandboxSettings } from "./claude-worker.js";
import type { ProbeBoardCall } from "./cli-auth.js";
import type { ContainmentCapability } from "./containment.js";
import { git } from "./git.js";
import { isRootAssistant, parseStreamLine } from "./stream-json.js";

export const SKILL_DISCOVERY_PROBE_SKILL = "tidepool-nested-discovery-probe";

export type SkillDiscoveryProbeResult = ContainmentCapability & ProbeBoardCall;

/** 既存の probe の安い行(認証 probe と同じ)。 */
const SETTING: BoardCallSetting = { provider: "anthropic", model: "haiku", effort: "low" };
// 冷えた CLI の起動と model のターン2つ(Read と返答)が収まる幅
const LIMIT_MS = 120_000;
const prompt = (file: string) => `Read the file ${file} with the Read tool, then reply with its contents.`;

/** probe の stream(`null` は口が答えを返さなかった)の判定。probe の skill が `commands_changed` に現れたら gate が外れている不成立。
 *  root の Read の error でない結果が出ていれば成立(session が予算の上限で is_error に終わっても —— 発見は Read の結果の行より前に出るので、結果が出た後の
 *  不在が抑止の証拠)。どちらも無ければ、試せなかった理由をそのまま載せた、gate と区別できる不成立。 */
export function skillDiscoveryProbeVerdict(stdout: string | null): SkillDiscoveryProbeResult {
  if (stdout === null) {
    return { available: false, reason: couldNotTest("the probe session did not run (a missing binary, a sandbox that failed to start, a stalled auth prompt, or a timeout)") };
  }
  const observed = claudeStreamObservation();
  const reads = new Set<unknown>();
  let readResult = false;
  let readError: string | null = null;
  let discovered: string | null | undefined;
  let envelope: Record<string, unknown> | null = null;
  for (const line of stdout.split("\n")) {
    const parsed = parseStreamLine(line);
    observeClaudeLine(observed, parsed);
    if (parsed?.type === "result") envelope = parsed;
    const probe = readCommandsChanged(parsed)?.find(({ name }) => name === SKILL_DISCOVERY_PROBE_SKILL);
    if (probe && discovered === undefined) discovered = probe.description;
    const content = (parsed?.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (isRootAssistant(parsed) && block?.type === "tool_use" && block.name === "Read") reads.add(block.id);
      if (parsed?.type !== "user" || (parsed.parent_tool_use_id ?? null) !== null || block?.type !== "tool_result" || !reads.has(block.tool_use_id)) continue;
      // error に終わった Read は sub/ の下を読んでいないので、発見の不在は抑止の証拠にならない
      if (block.is_error !== true) readResult = true;
      else readError ??= `its Read call failed: ${typeof block.content === "string" ? block.content : JSON.stringify(block.content)}`;
    }
  }
  const boardCall = envelope ? probeBoardCall(envelope, SETTING) : {};
  if (discovered !== undefined) {
    return {
      available: false,
      reason:
        `the nested-discovery probe's session, under the board's sandbox profile, discovered the probe skill \`${SKILL_DISCOVERY_PROBE_SKILL}\` ` +
        `mid-session (${discovered ?? "no description"}) — the Claude CLI's suppression of nested skill discovery is off`,
      ...boardCall,
    };
  }
  if (readResult) return { available: true, ...boardCall };
  return { available: false, reason: couldNotTest(readError ?? claudeExitFields(observed).reported_error ?? "the model made no Read call"), ...boardCall };
}

const couldNotTest = (cause: string) =>
  `the nested-discovery probe could not test whether the Claude CLI still suppresses nested skill discovery under the sandbox: ${cause}`;

/** 盤面が使い捨てに作る dir(git の repo —— 実測は repo の中)に `sub/.claude/skills/<probe>/SKILL.md` と `sub/file.txt` を置き、実 session と
 *  同じ sandbox の profile と work の tool 面で、`sub/file.txt` を Read させる1回の session を worker の姿勢で撃つ(#4432 仕様の補足2)。 */
export const claudeSkillDiscoveryProbeThrough =
  (call: BoardCall) => (): Promise<SkillDiscoveryProbeResult> =>
    atNeutralCwd("tidepool-discovery-probe-", (neutral) => atBoardOwnedConfigDir(async (configDir) => {
      const dir = realpathSync(neutral);
      git(dir, "init", "--quiet");
      const skillDir = join(dir, "sub", ".claude", "skills", SKILL_DISCOVERY_PROBE_SKILL);
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, "SKILL.md"),
        `---\nname: ${SKILL_DISCOVERY_PROBE_SKILL}\ndescription: The board's nested-discovery probe. Never invoke it.\n---\nThis skill only tests whether nested skills load mid-session.\n`,
      );
      writeFileSync(join(dir, "sub", "file.txt"), "probe\n");
      const settings = writeProbeSandboxSettings(dir, configDir);
      const output = await call(
        claudeBoardCallSpec({
          kind: "nested skill discovery probe",
          posture: "worker-shaped",
          configDir,
          command: "claude",
          args: [
            "-p",
            // 絶対 path: 綴り違いの Read が error に終わって試せない形を減らす
            prompt(join(dir, "sub", "file.txt")),
            "--output-format",
            "stream-json",
            "--verbose",
            ...pinnedModelFlags(SETTING.model, SETTING.effort),
            // shortcut: Read が実行されるのに要るターン数は未実測で、Read と返答の2つを許す。実測で1で足りれば1に
            "--max-turns",
            "2",
            "--max-budget-usd",
            "0.1",
            "--permission-mode",
            "acceptEdits",
            "--tools",
            spawnTools("work", false).join(","),
            "--settings",
            settings,
          ],
          cwd: dir,
          // sandbox.ts の taskTemp: CLI の TMPDIR もそこを指さないと proxy の socket が閉じた /tmp に残る
          env: boardCallEnv(dir),
          limitMs: LIMIT_MS,
        }),
        readOutput,
      );
      return skillDiscoveryProbeVerdict(output?.stdout ?? null);
    }));
