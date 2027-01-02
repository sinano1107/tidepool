/** 入れ子の探索の probe(ADR 0473 決定3): Claude の Harness の封じ込めの確認 question の回答の受理時にだけ撃つ。起動時と pickup ごとには撃たない
 *  —— 探索を起こすには model のターンが要る。 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BoardCall, type CallOutput, NO_PLACE_IN_AREA, readOutput } from "./board-call.js";
import { CLAUDE_PROBE_SETTING, probeBoardCall } from "./claude-cli-auth.js";
import { claudeExitFields, claudeStreamObservation, observeClaudeLine, pairedToolResults, skillDiscoveryReason } from "./claude-stream-reader.js";
import { atSandboxedProbeDir, pinnedModelFlags, WORKER_TOOLS } from "./claude-worker.js";
import type { ProbeBoardCall } from "./cli-auth.js";
import type { ContainmentCapability } from "./containment.js";
import { git } from "./git.js";
import { parseStreamLine } from "./stream-json.js";

const PROBE_SKILL = "tidepool-nested-discovery-probe";

export type NestedDiscoveryProbeResult = ContainmentCapability & ProbeBoardCall;

// 冷えた CLI の起動と model のターン1つ(Read)が収まる幅
const LIMIT_MS = 120_000;
// stderr は CLI の起動の失敗が唯一証拠を残す面 —— 末尾だけを理由に載せる
const STDERR_TAIL_CHARS = 2000;

/** probe の出力(`null` は口が答えを返さなかった)の判定。`file` の Read が error でない結果を返した後も、実 session と同じ検出
 *  (`skillDiscovery`、ADR 0473 決定1: init の後の `commands_changed` の知らせ)が何も見なければ成立 —— 知らせは Read の結果の行より前に
 *  出るので、結果が出た後の不在が抑止の証拠で、session がターンの上限(1ターンでの普通の終わり方)で is_error に終わっても変わらない。知らせがあれば、名前が増えなくても
 *  gate が外れている不成立。どちらでもなければ、試せなかった理由を
 *  CLI の exit code と stderr の末尾ごと載せた、gate と区別できる不成立。 */
function nestedDiscoveryVerdict(output: CallOutput | null, file: string): NestedDiscoveryProbeResult {
  if (output === null) {
    return { available: false, reason: couldNotTest("the probe session did not run (a missing binary, a sandbox that failed to start, a stalled auth prompt, or a timeout)") };
  }
  const observed = claudeStreamObservation();
  const pendingReads = new Set<string>();
  let readMade = false;
  let readResult = false;
  let readError: string | null = null;
  let envelope: Record<string, unknown> | null = null;
  const probeRead = ({ name, input }: { name: unknown; input: unknown }) => {
    const hit = name === "Read" && (input as { file_path?: unknown } | null)?.file_path === file;
    readMade ||= hit;
    return hit;
  };
  for (const line of output.stdout.split("\n")) {
    const parsed = parseStreamLine(line);
    observeClaudeLine(observed, parsed);
    if (parsed?.type === "result") envelope = parsed;
    for (const { is_error, text } of pairedToolResults(pendingReads, parsed, probeRead)) {
      // error に終わった Read は sub/ の下を読んでいないので、発見の不在は抑止の証拠にならない
      if (is_error !== true) readResult = true;
      else readError ??= `its Read of ${file} failed: ${text}`;
    }
  }
  const boardCall = probeBoardCall(envelope, observed.cliAuthFailed, CLAUDE_PROBE_SETTING);
  if (observed.skillDiscovery) {
    return {
      available: false,
      reason: skillDiscoveryReason("the nested-discovery probe's session, under the board's sandbox profile,", observed.skillDiscovery),
      ...boardCall,
    };
  }
  if (readResult) return { available: true, ...boardCall };
  const cause =
    readError ??
    (readMade ? `its Read of ${file} returned no result` : (claudeExitFields(observed).reported_error ?? `the model made no Read call of ${file}`));
  const stderr = output.stderr.trim().slice(-STDERR_TAIL_CHARS);
  return {
    available: false,
    reason: couldNotTest(`${cause} (the CLI exited with code ${output.exitCode ?? "none"}${stderr ? `; stderr tail:\n${stderr}` : ""})`),
    ...boardCall,
  };
}

const couldNotTest = (cause: string) =>
  `the nested-discovery probe could not test whether the Claude CLI still suppresses nested skill discovery under the sandbox: ${cause}`;

/** 盤面が使い捨てに作る dir(git の repo —— 実測は repo の中)に `sub/.claude/skills/<probe>/SKILL.md` と `sub/file.txt` を置き、実 session と
 *  同じ sandbox の profile と、agent に依らない tool の全量(`WORKER_TOOLS`)で、`sub/file.txt` を Read させる1回の session を worker の姿勢で撃つ(#4432 仕様の補足2)。 */
export const claudeNestedDiscoveryProbeThrough =
  (call: BoardCall) => async (): Promise<NestedDiscoveryProbeResult> =>
    (await atSandboxedProbeDir(call, "tidepool-discovery-probe-", async (dir, spec) => {
      git(dir, "init", "--quiet");
      const skillDir = join(dir, "sub", ".claude", "skills", PROBE_SKILL);
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, "SKILL.md"),
        `---\nname: ${PROBE_SKILL}\ndescription: The board's nested-discovery probe. Never invoke it.\n---\nThis skill only tests whether nested skills load mid-session.\n`,
      );
      // 絶対 path: 綴り違いの Read が error に終わって試せない形を減らし、判定はこの path の Read だけを数える
      const file = join(dir, "sub", "file.txt");
      writeFileSync(file, "probe\n");
      const output = await call(
        spec({
          kind: "nested-discovery probe",
          args: [
            "-p",
            `Read the file ${file} with the Read tool, then reply with its contents.`,
            "--output-format",
            "stream-json",
            "--verbose",
            ...pinnedModelFlags(CLAUDE_PROBE_SETTING.model, CLAUDE_PROBE_SETTING.effort),
            // #4438 の実測(CLI 2.1.337): 1ターンで Read の結果が返って error_max_turns に終わり、sandbox 有り無しの判定は2ターンと同じ
            // —— 知らせは起こした Read の結果より前に出る(ADR 0473 決定3)ので、返答のターンは判定に何も足さない
            "--max-turns",
            "1",
            "--permission-mode",
            "acceptEdits",
            "--tools",
            WORKER_TOOLS.join(","),
          ],
          limitMs: LIMIT_MS,
        }),
        readOutput,
      );
      return nestedDiscoveryVerdict(output, file);
    })) ?? { available: false, reason: couldNotTest(NO_PLACE_IN_AREA) };
