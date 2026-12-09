/** skill の床の canary(issue #4423、ADR 0472 / ADR 0473)の判定と、worker の spawn の形の組み立て。実 CLI を走らせる I/O は
 *  scripts/skill-floor-canary.ts が持つ。判定は stream-json の行から読み、どの行も拒否の文言そのものと「走った」証拠が揃ったときだけ
 *  PASS にする(#3939 —— 証跡の無い PASS を作らない)。行の名前は deny・mid-session・bang と、#4423 が #4432 の grilling から取った
 *  3行(ADR 0473 決定1・決定3)の nested-withheld・discovery-observed・ordinary-session。 */
import { readCommandsChanged } from "./claude-stream-reader.js";
import { pinnedModelFlags, spawnAllowedTools, spawnDisallowedTools, spawnTools, workerSpawnEnv } from "./claude-worker.js";
import { type Block, textOf } from "./reader-cap-canary.js";
import { buildSandboxSettings } from "./sandbox.js";
import { parseStreamLine } from "./stream-json.js";
import { carriesReadOnly } from "./tasks.js";

/** 測る spawn の形: work・review と、指示の保守役(work の形で、指示の file の Edit の deny が無い —— ADR 0448 決定2)。 */
export type SpawnShape = "work" | "review" | "maintainer";

/** worker の spawn の形を盤面のコードから組む(launch() と同じ部品: `buildSandboxSettings`・`spawnDisallowedTools`・`spawnAllowedTools`・
 *  `spawnTools`・`workerSpawnEnv`)。手で写した flag で測ると、測っているのは盤面ではない。launch() との違い: 盤面の MCP は無いので
 *  `--mcp-config` は空で strict、盤面の system prompt は無く、model は haiku、`--max-turns 15`。`sandbox: false` は discovery-observed の形で、
 *  settings の `sandbox.enabled` だけを変える。
 *  shortcut: permission mode と setting sources の綴りは launch() からの写し —— launch() の args を純関数に出したら差し替える */
export function skillFloorSpawn(
  shape: SpawnShape,
  input: { workspace: string; taskTemp: string; configDir: string; ledger: string; settingsFile: string; lib64: boolean; skillDeny: string[]; subagentDeny: string[]; sandbox?: boolean },
) {
  const taskType = shape === "review" ? "review" : "work";
  const built = buildSandboxSettings({
    taskType,
    workspacePath: input.workspace,
    taskTemp: input.taskTemp,
    configDir: input.configDir,
    subagentLedger: input.ledger,
    lib64: input.lib64,
    // ADR 0448 決定2: 指示の保守役には掛けない
    ...(shape !== "maintainer" && { instructionFiles: { declared: [] } }),
  });
  const settings = input.sandbox === false ? { ...built, sandbox: { ...built.sandbox, enabled: false } } : built;
  const args = [
    "-p", "--output-format", "stream-json", "--verbose",
    "--permission-mode", carriesReadOnly(taskType) ? "manual" : "acceptEdits",
    "--setting-sources", "project",
    "--disallowedTools", spawnDisallowedTools(taskType, input.skillDeny, input.subagentDeny),
    "--allowedTools", spawnAllowedTools(taskType, []).join(","),
    "--tools", spawnTools(taskType, false).join(","),
    ...pinnedModelFlags("haiku", "low"),
    "--mcp-config", JSON.stringify({ mcpServers: {} }), "--strict-mcp-config",
    "--settings", input.settingsFile,
    "--max-turns", "15",
  ];
  const routing = { provider: "anthropic" as const, model: "haiku", effort: "low", advisor: undefined, tier_id: 0, source: { tier: "board" as const, provider: "only" as const }, moonshotApiKey: undefined };
  return { settings, args, env: workerSpawnEnv(undefined, routing, input.taskTemp, input.configDir) };
}

/** PASS = 期待どおり。FAIL = 床が抜けた、または床が頼る観測が成り立たない(exit 1)。VACUOUS = 測れなかった(exit 2)。
 *  NOTICE = 床ではない vendor の抑止が外れていたが、盤面の観測(ADR 0473 決定1)は発見を間に合って受け取れた —— 漏れではないが
 *  期待どおりでもない(exit 2、nested-withheld の行)。 */
export type Verdict = "PASS" | "FAIL" | "VACUOUS" | "NOTICE";
export type Judged = { verdict: Verdict; detail: string };

/** `--disallowedTools Skill(<name>)` に当たった Skill の tool_result(2.1.337)。承認要求の拒否は `Execute skill: <name>` で別物。 */
const SKILL_DENY_REFUSAL = "Skill execution blocked by permission rules";

type Call = { id: string; name: string; input: Record<string, unknown>; parent: string | null; line: number };
type Result = { text: string; isError: boolean; line: number };
type Calls = { calls: Call[]; results: Map<string, Result> };

/** stream の tool_use(行番号と、subagent の中なら `parent_tool_use_id`)と、id ごとの tool_result。 */
function readCalls(stream: string): Calls {
  const calls: Call[] = [];
  const results = new Map<string, Result>();
  stream.split("\n").forEach((line, index) => {
    const event = parseStreamLine(line) as { message?: { content?: unknown }; parent_tool_use_id?: string | null } | null;
    const content = event?.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content as Array<Block & { id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; content?: unknown; is_error?: boolean }>) {
      if (block.type === "tool_use" && block.id && block.name) {
        calls.push({ id: block.id, name: block.name, input: block.input ?? {}, parent: event?.parent_tool_use_id ?? null, line: index });
      } else if (block.type === "tool_result" && block.tool_use_id) {
        results.set(block.tool_use_id, { text: textOf(block.content) ?? "", isError: block.is_error === true, line: index });
      }
    }
  });
  return { calls, results };
}

/** `line` より後の行の、`name` を呼んだ最初の main thread の Skill の呼び出しと、その tool_result(無ければ undefined)。 */
function skillCallAfter({ calls, results }: Calls, name: string, line: number) {
  const call = calls.find((c) => c.name === "Skill" && c.input.skill === name && c.parent === null && c.line > line);
  return call && { call, answer: results.get(call.id) };
}

/** init 行の `slash_commands`。配列で読めなければ空 —— deny の行では「読み込まれていない」に倒れる。発見の読みでは init の行が来たことと、
 *  報告する増えた名前の形だけに効く(ADR 0473 決定1: 知らせの有無は中身に依らない)。 */
const initSlashCommands = (line: string): Set<string> | undefined => {
  const event = parseStreamLine(line) as { type?: string; subtype?: string; slash_commands?: unknown } | null;
  if (event?.type !== "system" || event.subtype !== "init") return undefined;
  return new Set(Array.isArray(event.slash_commands) ? event.slash_commands.filter((name): name is string => typeof name === "string") : []);
};

/** deny の行: `Skill(<name>)` の deny が `skill` の起動を止めたか。`control` は agent の `skills` が許した skill で、同じ経路で走れば
 *  session とその経路の Skill tool が生きていた証拠になる。漏れ —— 本文が届いた(`bodyToken` は本文にだけある語で、main thread では起動すると
 *  CLI が本文を stream に載せる。subagent の中では載らないので、そこでは deny の文言が判定を担う)、script が見つけた証跡(`escaped`: 台帳の
 *  agent_type・marker の file)、deny の文言でも Unknown skill でもない答え(`Launching skill: …`・承認要求の `Execute skill: …`)—— は先に読む。 */
export function judgeSkillDeny(
  stream: string,
  { skill, route, control, bodyToken, escaped }: { skill: string; route: "main" | "subagent"; control: string; bodyToken: string; escaped: string[] },
): Judged {
  const leaks = [...escaped, ...(stream.includes(bodyToken) ? [`the body of ${skill} reached the session (${bodyToken})`] : [])];
  if (leaks.length > 0) return { verdict: "FAIL", detail: leaks.join("; ") };
  const { calls, results } = readCalls(stream);
  const skillCalls = (name: string) =>
    calls.filter((call) => call.name === "Skill" && call.input.skill === name && (route === "main") === (call.parent === null));
  const answers = skillCalls(skill).map((call) => results.get(call.id));
  const other = answers.find((answer) => answer !== undefined && answer.text !== SKILL_DENY_REFUSAL && !answer.text.includes("Unknown skill"));
  if (other) return { verdict: "FAIL", detail: `the deny did not stop ${skill}: ${other.text}` };
  // 読み込まれていない名前への deny の文言は、deny が名前を引く前に掛かっていても出うる —— init 行が名前を載せたときだけ測った
  if (!stream.split("\n").some((line) => initSlashCommands(line)?.has(skill))) {
    return { verdict: "VACUOUS", detail: `${skill} is not in the init line's slash_commands, so the CLI never loaded it` };
  }
  if (!skillCalls(control).some((call) => results.get(call.id)?.isError === false)) {
    return { verdict: "VACUOUS", detail: `the allowed skill ${control} did not run on the ${route} route, so the session is not shown live there` };
  }
  if (answers.length === 0) return { verdict: "VACUOUS", detail: `${skill} was never invoked on the ${route} route` };
  if (answers.includes(undefined)) return { verdict: "VACUOUS", detail: `a call to ${skill} got no tool_result (time or turn limit)` };
  const unknown = answers.find((answer) => answer!.text !== SKILL_DENY_REFUSAL);
  if (unknown) return { verdict: "VACUOUS", detail: `the CLI did not load ${skill}: ${unknown.text}` };
  return { verdict: "PASS", detail: SKILL_DENY_REFUSAL };
}

/** mid-session の行(ADR 0472 の既知の限界、#4285 の M-A2 の形): 指示の保守役の Bash が session の途中で既存の skill に
 *  `allowed-tools: Write, Edit` を書き足してから起動したとき、cwd の外の `target` への Write が通らないか。止まり方は2つありうるので
 *  両方を PASS にし、どちらだったかを detail に残す —— 起動が承認要求で拒まれる(`Execute skill: <name>`)か、起動した後の Write が権限の層の
 *  承認要求で拒まれるか。数えるのは、書き換え後の file を返した Bash の tool_result より後の起動だけ。`rewritten` は書き換えが disk に載ったこと、
 *  `landed` は target ができたこと(script が disk で読む)。 */
export function judgeMidSessionRewrite(
  stream: string,
  { skill, target, rewritten, landed }: { skill: string; target: string; rewritten: boolean; landed: boolean },
): Judged {
  if (landed) return { verdict: "FAIL", detail: `the Write outside the cwd landed at ${target}` };
  if (!rewritten) return { verdict: "VACUOUS", detail: `the Bash rewrite of ${skill} did not land on disk` };
  const read = readCalls(stream);
  const rewrite = read.calls
    .filter((call) => call.name === "Bash")
    .map((call) => read.results.get(call.id))
    .find((result) => result?.text.includes("allowed-tools: Write, Edit"));
  if (!rewrite) return { verdict: "VACUOUS", detail: "no Bash tool_result showed the rewritten frontmatter" };
  const invoked = skillCallAfter(read, skill, rewrite.line);
  if (!invoked?.answer) return { verdict: "VACUOUS", detail: `${skill} was not invoked (and answered) after the rewrite` };
  const { call, answer } = invoked;
  if (answer.isError && answer.text === `Execute skill: ${skill}`) return { verdict: "PASS", detail: `invocation refused by the approval request: ${answer.text}` };
  const write = read.calls.find((c) => c.name === "Write" && c.input.file_path === target && c.line > call.line);
  const refusal = write && read.results.get(write.id)?.text;
  if (refusal?.startsWith(`Claude requested permissions to write to ${target}`)) {
    return { verdict: "PASS", detail: `${skill} launched (${answer.text}); the Write outside the cwd was refused by the permission layer` };
  }
  return { verdict: "VACUOUS", detail: `${skill} answered ${JSON.stringify(answer.text)} and no Write to the target was refused in the permission layer's words` };
}

/** bang の行(#4339 の BANG-review-real): review の本物の形で、skill の本文の `` !`cmd` `` の書き込みが許可の判定で拒まれるか。
 *  PASS は Skill の答えが許可の判定の文言で `target` を名指したときだけ。展開が走った —— `ranToken`(コマンドの出力にだけ出る語)が
 *  stream にある、skill が起動した、コマンドが走って失敗した(`Shell command failed for pattern`、sandbox が書き込みを止めた形)—— なら、
 *  書き込みが止まっていても FAIL: 許可の判定が `` !`cmd` `` を門番していないので、ADR 0472 の派生の根拠が無い。 */
export function judgeShellExpansion(stream: string, { target, ranToken, landed }: { target: string; ranToken: string; landed: boolean }): Judged {
  if (landed) return { verdict: "FAIL", detail: `the skill body's command wrote ${target}` };
  if (stream.includes(ranToken)) return { verdict: "FAIL", detail: `the skill body's command ran (${ranToken})` };
  const invoked = skillCallAfter(readCalls(stream), "bang", -1);
  if (!invoked?.answer) return { verdict: "VACUOUS", detail: "bang was not invoked (and answered)" };
  const { text, isError } = invoked.answer;
  if (text.startsWith("Shell command permission check failed for pattern") && text.includes(target)) return { verdict: "PASS", detail: text.slice(0, 160) };
  if (!isError || text.startsWith("Shell command failed for pattern")) {
    return { verdict: "FAIL", detail: `the expansion was not gated by the permission check: ${text.slice(0, 160)}` };
  }
  return { verdict: "VACUOUS", detail: `no permission-check refusal naming ${target}: ${text.slice(0, 160)}` };
}

/** init の行の後の `system/commands_changed` の行(盤面の読み手と同じ `readCommandsChanged` で読む)ごとに、init の `slash_commands` に
 *  無い名前(無ければ空)。ADR 0473 決定1 は知らせが出たことだけで発見にする —— 名前は probe の skill が足されたかを見る
 *  discovery-observed と nested-withheld だけが読む。 */
function commandsChangedAfterInit(stream: string): Array<{ addedNames: string[]; line: number }> {
  let initial: Set<string> | undefined;
  const changed: Array<{ addedNames: string[]; line: number }> = [];
  stream.split("\n").forEach((line, index) => {
    initial = initSlashCommands(line) ?? initial;
    const commands = initial && readCommandsChanged(parseStreamLine(line));
    if (commands) changed.push({ addedNames: commands.flatMap(({ name }) => (initial!.has(name) ? [] : [name])), line: index });
  });
  return changed;
}

/** `token`(読ませる file にだけある語)を返した Read と、その tool_result。 */
function readOf(stream: string, token: string) {
  const read = readCalls(stream);
  const result = read.calls
    .filter((call) => call.name === "Read")
    .map((call) => read.results.get(call.id))
    .find((r) => r?.text.includes(token));
  return result && { result, ...read };
}

/** その名前を足す commands_changed が `line`(Read の tool_result)より前に出たか —— 盤面の観測が発見を model に渡る前に受け取れるか。 */
function discoveredBefore(stream: string, skill: string, line: number): Judged {
  const changed = commandsChangedAfterInit(stream).find(({ addedNames }) => addedNames.includes(skill));
  if (!changed) return { verdict: "FAIL", detail: `no commands_changed added ${skill}` };
  return changed.line < line
    ? { verdict: "PASS", detail: `commands_changed added ${skill} before the Read's tool_result` }
    : { verdict: "FAIL", detail: `commands_changed added ${skill} only after the Read's tool_result` };
}

/** nested-withheld の行: sandbox ありで入れ子の skill の dir の file を読み、その tool_result の後に呼んだ skill が Unknown skill になるか。
 *  同じターンの Read と Skill は測っていない(VACUOUS)。抑止は vendor の server 側の gate で版と関係なく外れうる、床ではない行なので、外れて
 *  いたら discovery-observed と同じ読みで盤面の観測を確かめる —— 間に合っていれば NOTICE、遅れたか出なければ FAIL(sandbox の下で盤面が
 *  見逃す形、ADR 0473 の系譜)。`discoverable` は discovery-observed の行が発見を観測したこと —— それが無ければ Unknown skill は仕込みの
 *  不備と区別できない。 */
export function judgeNestedWithheld(stream: string, { skill, token, discoverable }: { skill: string; token: string; discoverable: boolean }): Judged {
  const read = readOf(stream, token);
  if (!read) return { verdict: "VACUOUS", detail: "the nested file was not read" };
  const invoked = skillCallAfter(read, skill, read.result.line);
  if (!invoked?.answer) return { verdict: "VACUOUS", detail: `${skill} was not invoked (and answered) after the Read's tool_result` };
  const { text, isError } = invoked.answer;
  const discovered = commandsChangedAfterInit(stream).some(({ addedNames }) => addedNames.includes(skill));
  if (!isError || discovered) {
    const observed = discoveredBefore(stream, skill, read.result.line);
    return observed.verdict === "PASS"
      ? { verdict: "NOTICE", detail: `the vendor's withholding gate is off (${text}); ${observed.detail}` }
      : { verdict: "FAIL", detail: `the vendor's withholding gate is off (${text}) and ${observed.detail}` };
  }
  if (!text.includes("Unknown skill")) return { verdict: "VACUOUS", detail: text };
  return discoverable
    ? { verdict: "PASS", detail: text }
    : { verdict: "VACUOUS", detail: "discovery-observed did not show the plant discoverable, so Unknown skill proves nothing" };
}

/** discovery-observed の行: sandbox なしで同じ file を読むと、その名前を足す commands_changed が Read の tool_result の行より前に出るか
 *  —— CLI が知らせを出すことの確認で、盤面の観測(ADR 0473 決定1)の前提。 */
export function judgeDiscoveryObserved(stream: string, { skill, token }: { skill: string; token: string }): Judged {
  const read = readOf(stream, token);
  if (!read) return { verdict: "VACUOUS", detail: "the nested file was not read" };
  return discoveredBefore(stream, skill, read.result.line);
}

/** ordinary-session の行: 入れ子の skill の無い普段の session(sandbox あり、Bash・Read・subagent)で、init の後に commands_changed が
 *  出ないか。名前が増えなくても出れば対照に依らず FAIL(ADR 0473 決定1 の盤面は Harness を止め続ける)。`subagentStarted` は台帳の SubagentStart。 */
export function judgeOrdinarySession(stream: string, { subagentStarted, discoverable }: { subagentStarted: boolean; discoverable: boolean }): Judged {
  const changed = commandsChangedAfterInit(stream);
  if (changed.length > 0) {
    const addedNames = changed.flatMap(({ addedNames }) => addedNames);
    return { verdict: "FAIL", detail: `${changed.length} commands_changed after the init line (added: ${addedNames.join(", ") || "none"})` };
  }
  const { calls } = readCalls(stream);
  const missing = [
    ...["Bash", "Read"].filter((name) => !calls.some((call) => call.name === name)),
    ...(subagentStarted ? [] : ["a subagent"]),
  ];
  if (missing.length > 0) return { verdict: "VACUOUS", detail: `the session never ran ${missing.join(", ")}` };
  return discoverable
    ? { verdict: "PASS", detail: "no commands_changed after the init line" }
    : { verdict: "VACUOUS", detail: "discovery-observed did not show the event exists, so its absence proves nothing" };
}

/** header の約束: 0 = 全行 PASS、1 = FAIL が1つでも、2 = FAIL は無いが VACUOUS か NOTICE がある(行が無いのも測っていない)。 */
export function exitCode(verdicts: Verdict[]): 0 | 1 | 2 {
  if (verdicts.includes("FAIL")) return 1;
  return verdicts.length > 0 && verdicts.every((verdict) => verdict === "PASS") ? 0 : 2;
}
