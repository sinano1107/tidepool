import { posix } from "node:path";
import type { CompletedFields } from "./completion-records.js";
import type { DiffStartInput } from "./diff-start.js";
import type { TreeDeltaEntry } from "./git.js";

/** ADR 0448 決定2: 指示の file の集合は、深さを問わないこの2つの列と root だけの2つの列(`ROOT_FILES`・`ROOT_DIRS`)で1度だけ綴る ——
 *  判定の正規表現も spawn の Edit の deny も文面の節もここから作る。 */
const INSTRUCTION_BASENAMES = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "AGENTS.override.md"];
export const CHECKOUT_SKILL_DIRS = [".claude/skills", ".agents/skills", ".codex/skills"] as const;
const INSTRUCTION_DIRS = [...CHECKOUT_SKILL_DIRS, ".claude/rules", ".claude/commands"];

const escaped = (text: string) => text.toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** ADR 0493 決定7: `.tidepool/` は root のこの2つだけ —— 保守役の例外を `.tidepool/` の他(#3759 の agent の定義)に及ぼさない。 */
export const WORKER_INSTRUCTIONS_PATH = ".tidepool/worker-instructions.yaml";
export const TIDEPOOL_SKILLS_DIR = ".tidepool/skills";
const ROOT_FILES = [WORKER_INSTRUCTIONS_PATH];
const ROOT_DIRS = [TIDEPOOL_SKILLS_DIR];

/** 集合の glob —— 深さを問わないものと、root だけのもの。spawn の Edit の deny と文面の節が同じここを読む。 */
const ANY_DEPTH_GLOBS = [...INSTRUCTION_BASENAMES, ...INSTRUCTION_DIRS.map((dir) => `${dir}/**`)];
const ROOT_GLOBS = [...ROOT_FILES, ...ROOT_DIRS.map((dir) => `${dir}/**`)];

/** 深さを問わない basename と、dir の下(dir 自身と、その祖先の tree でない entry を含む —— `diff-tree -r` は tree を行に出さないので、
 *  その名前で終わる行は tree でない entry)。大文字に畳んでから照らす(ADR 0362 の Status 追記: `ſ` → `S`、`ﬁ` → `FI` も畳まれる)。 */
const INSTRUCTION_PATH = new RegExp(
  `(^|/)(${[
    ...INSTRUCTION_BASENAMES.map(escaped),
    ...new Set(INSTRUCTION_DIRS.map((dir) => escaped(dir.split("/")[0]!))),
    ...INSTRUCTION_DIRS.map((dir) => `${escaped(dir)}(/.*)?`),
  ].join("|")})$|^(${[escaped(".tidepool"), ...ROOT_FILES.map(escaped), ...ROOT_DIRS.map((dir) => `${escaped(dir)}(/.*)?`)].join("|")})$`,
  "s",
);

/** `@import` を辿り始める file: CLAUDE.md・CLAUDE.local.md と rules。 */
const IMPORTING_ROOT = /(^|\/)((CLAUDE|CLAUDE\.LOCAL)\.MD|\.CLAUDE\/RULES\/.*)$/s;

/** 盤面が読める1つの版の tree(task の checkout の commit)。`paths` はその tree の blob の path の全部。 */
export interface InstructionTree {
  paths: readonly string[];
  read: (path: string) => string | undefined;
}

type InstructionFileSources = { declared?: readonly string[]; trees?: readonly InstructionTree[] };

/** ADR 0448 決定2: 指示の file の集合 —— 完了の門・取り込み・spawn の線・置き換え・届けない節の宣言が同じものを数える。`declared` は workspace の
 *  `instruction_paths`(repo 相対の glob)、`trees` は `@import` を辿る版(どの版の CLAUDE.md の取り込みの先も数える)。 */
export function instructionFilePathTest({ declared = [], trees = [] }: InstructionFileSources = {}): (path: string) => boolean {
  const globs = declared.map((glob) => glob.toUpperCase());
  const imported = importedPaths(trees);
  return (path) => {
    const folded = path.toUpperCase();
    // tree でない entry は先の path を読ませるので、glob の先に当たる dir も数える
    return INSTRUCTION_PATH.test(folded) || imported.has(folded) || globs.some((glob) => posix.matchesGlob(folded, glob) || posix.matchesGlob(`${folded}/X`, glob));
  };
}

/** 差分の entry のうち指示の file に当たるもの(`instructionFilePathTest`)。 */
export function instructionFileChanges<E extends TreeDeltaEntry>(delta: readonly E[], sources: InstructionFileSources = {}): E[] {
  const isInstructionFile = instructionFilePathTest(sources);
  return delta.filter(({ path }) => isInstructionFile(path));
}

/** CLAUDE.md の `@import` の先(大文字に畳んだ path)。CLI と同じく取り込んだ file も辿り、その hop の上限は置かず閉路だけを止める。
 *  code span・code block の中は数えず、home・絶対 path・tree の外を指すものは #4051 が持つので数えない。 */
function importedPaths(trees: readonly InstructionTree[]): Set<string> {
  const pending = [...new Set(trees.flatMap(({ paths }) => paths.filter((path) => IMPORTING_ROOT.test(path.toUpperCase()))))];
  const seen = new Set(pending);
  const imported = new Set<string>();
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    for (const body of trees.map((tree) => tree.read(path!))) {
      for (const target of body === undefined ? [] : importsOf(body, path)) {
        imported.add(target.toUpperCase());
        if (!seen.has(target)) {
          seen.add(target);
          pending.push(target);
        }
      }
    }
  }
  return imported;
}

function importsOf(body: string, from: string): string[] {
  const prose = body.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "").replace(/`[^`\n]*`/g, "");
  // 文末の句読点が付いた綴りは、付いたままと外した形の両方を数える(どちらを CLI が開くかは確かめていない)
  const targets = [...prose.matchAll(/(?:^|\s)@((?:[^\s\\]|\\ )+)/g)].flatMap(([, raw]) => {
    const target = raw!.replace(/\\ /g, " ");
    return [...new Set([target, target.replace(/[.,;:!?)\]]+$/, "")])];
  });
  return targets.flatMap((target) => {
    if (target === "" || target.startsWith("~") || target.startsWith("/")) return [];
    const resolved = posix.normalize(posix.join(posix.dirname(from), target));
    return resolved === ".." || resolved.startsWith("../") ? [] : [resolved];
  });
}

/** ADR 0448 決定2: 保守役でない Claude の worker の spawn 設定の Edit の deny(早めに知らせる面で、床は完了の門)。`.claude/agents` の deny と
 *  同じ綴り(`//` = 絶対)。root の形と `**` を挟む形を両方置く —— `**` が 0 段に当たるかは確かめていない。大文字の変種は追わない。
 *  shortcut: `@import` の先は名指さない(spawn の時点で辿る読みが要る)—— 門が拾う。早めに知らせる面で漏れが観測されたら足す。 */
export function instructionFileEditDeny(workspacePath: string, declared: readonly string[]): string[] {
  return [
    ...ANY_DEPTH_GLOBS.flatMap((glob) => [`Edit(/${workspacePath}/${glob})`, `Edit(/${workspacePath}/**/${glob})`]),
    ...[...ROOT_GLOBS, ...declared].map((glob) => `Edit(/${workspacePath}/${glob})`),
  ];
}

/** worker に事前に伝える、指示の file に当たる path の列(ADR 0448 決定2)。`@import` の先は辿らず、含むことだけを言う。 */
export function instructionFilesText(declared: readonly string[]): string {
  const code = (globs: readonly string[]) => globs.map((glob) => `\`${glob}\``).join(", ");
  return [
    `- at any depth: ${code(ANY_DEPTH_GLOBS)}`,
    `- at the repository root: ${code(ROOT_GLOBS)}`,
    ...(declared.length > 0 ? [`- declared by this workspace: ${code(declared)}`] : []),
    "- every file imported with `@import` from a `CLAUDE.md`, a `CLAUDE.local.md` or a file under `.claude/rules/`, directly or through other imported files",
  ].join("\n");
}

/** `instructionFileEditDeny` が名指す root の path(workspace が宣言した glob を除く)。checkout に無いものには CLI が
 *  置き物を作ると読んでいる(deny が sandbox の bind に変わるところは直接確かめていない)。 */
export const INSTRUCTION_ROOT_PATHS: readonly string[] = [...INSTRUCTION_BASENAMES, ...INSTRUCTION_DIRS, ...ROOT_FILES, ...ROOT_DIRS];

/** 書き手は盤面の記録から引く(どの task のブランチで、どの門を通ったか)—— git の author 欄からは引かない(ADR 0448 決定1)。 */
type InstructionWriter = { kind: "human" } | { kind: "board_revert" } | { kind: "board_merge" } | { kind: "task"; id?: string; maintainer: boolean };

/** 指示の file の版は mode と blob。null は path が無いこと。`base` は木が分かれた時点の版、`author` は人間に見せる Git の名義。 */
export interface InstructionEntry {
  path: string;
  version: string | null;
  base: string | null;
  writer: InstructionWriter;
  commit: string;
  author: string;
}

export type InstructionVersion = Pick<InstructionEntry, "path" | "version">;
export type InstructionWrite = Pick<InstructionEntry, "path" | "commit">;
export type ReviewInstructionPlan = { tip: string; versions: InstructionVersion[] };

/** ADR 0448 決定1・3 / ADR 0454 決定1・2: 差分の entry のうち、書いた commit がこの門・spawn で信頼されない版。 */
export function untrustedInstructionEntries<E extends InstructionWrite & Pick<InstructionEntry, "writer">>(
  entries: readonly E[],
  { maintainerSpawn, trusted }: { maintainerSpawn: boolean; trusted: (write: InstructionWrite) => boolean },
): E[] {
  // 書き手は記録で信頼できない entry にだけ引く —— 引くのは git を撃つ読み(`writer` は遅延でありうる)
  return entries.filter((entry) => {
    if (trusted(entry)) return false;
    const { writer } = entry;
    if (writer.kind === "human" || writer.kind === "board_revert") return false;
    return !(writer.kind === "task" && maintainerSpawn && writer.maintainer);
  });
}

/** 承認 question の答え(ADR 0448 決定4)。移動を含む止まりには `revert and continue` を出さない。 */
export const INSTRUCTION_APPROVAL_OPTIONS = ["approve", "revert and continue", "rework"] as const;

/** 信頼の記録の種類(instruction_trust.kind): 人間の承認・人間名義の書き込み・保守役の門。 */
export type InstructionTrustKind = "approved" | "human" | "maintainer";

/** spawn の線が通した承認(ADR 0448 決定1): 信頼した entry のうち、記録が信頼できるとしたもの。spawn の記録(instruction_line_passed)が運ぶ。 */
export type PassedApproval = InstructionVersion & InstructionWrite & { kind: InstructionTrustKind; source_id: string };

/** 止まりを立てた場所(ADR 0448 決定4): ①完了の門、②spawn の線で task 自身のブランチの変更、③spawn の線で祖先のブランチの変更。 */
export type InstructionStopSite = "completion_gate" | "spawn_line_own_branch" | "spawn_line_ancestor";

/** 場所ごとの扱い(ADR 0448 決定1・3・4)。`completes` は approve と revert and continue が完了を通すか(②③は spawn させるだけ)、
 *  `revertable` は revert and continue を出すか、`reworkAbandons` は rework が分解の判断ごとの abandon か(failure question と同じ cancel option)、
 *  `maintainerRowsTrusted` は保守役の門の記録を数えるか(決定3 の持ち越しは門と取り込みだけで、spawn では保守役の spawn の書き手だけ)。 */
export const INSTRUCTION_STOP_POLICY: Readonly<
  Record<InstructionStopSite, { completes: boolean; revertable: boolean; reworkAbandons: boolean; maintainerRowsTrusted: boolean }>
> = {
  completion_gate: { completes: true, revertable: true, reworkAbandons: false, maintainerRowsTrusted: true },
  spawn_line_own_branch: { completes: false, revertable: true, reworkAbandons: false, maintainerRowsTrusted: false },
  spawn_line_ancestor: { completes: false, revertable: false, reworkAbandons: true, maintainerRowsTrusted: false },
};

/** 承認 question が立てた止まり(ADR 0448 決定4)。①は完了の門で、②③も同じ種類と記録を使う(④は子の登録の承認 question が `PendingInstructionFiles` を運ぶ)。`base` は木が分かれた時点(①は fork 元と tip の、
 *  ②③は保護ブランチと tip の merge-base)、`entries` は信頼できない版とその書き手の commit、`moves` は中身が同じで path だけ
 *  変わったもの。`completion_records` は①で worker が書いた PR 本文と門が判じた fork 元(ADR 0457 決定2)—— approve と revert and continue がこのまま書く(ADR 0453 決定4)。作業記録は止めた時に書いてある(ADR 0466 決定1)。 */
export interface InstructionStop {
  raised_at: InstructionStopSite;
  task_id: string;
  workspace: string;
  tip: string;
  base: string;
  /** `base` が合わせた始点(ADR 0561 決定2)のとき、その入力。 */
  merged_base?: DiffStartInput[];
  entries: Array<InstructionVersion & InstructionWrite>;
  moves: Array<{ from: string; to: string }>;
  completion_records?: CompletedFields;
}

/** ④(ADR 0448 決定4): 承認待ちの子が受け継ぐ系譜にある、信頼できない指示の file。子の登録の承認 question が保留中の子と一緒に運ぶ。 */
export type PendingInstructionFiles = Pick<InstructionStop, "workspace" | "tip" | "base" | "merged_base" | "entries" | "moves">;

/** ④の判定: 記録、question の本文に足す節、担当の名前(省略は既定 agent)への登録を止めるか。 */
export interface UntrustedLineage {
  files: PendingInstructionFiles;
  section: string;
  stops: (assignee: string | undefined) => boolean;
}

/** ③の rework が親に渡す、割り当て直せる保守役の文(ADR 0448 決定4)。`maintainers` は registry の順、`outside` は親の `assignable_to` の外か。
 *  内を先に、外は承認 question になると添え、どちらも空ならそう書く。 */
export function reassignableMaintainersText(maintainers: readonly string[], outside: (name: string) => boolean): string {
  const names = (list: readonly string[]) => list.map((name) => JSON.stringify(name)).join(", ");
  const inside = maintainers.filter((name) => !outside(name));
  const beyond = maintainers.filter(outside);
  const lines = maintainers.length === 0
    ? ["No agent in the registry is an instruction maintainer, so no agent can be assigned to change these files."]
    : [
        ...(inside.length > 0 ? [`Instruction maintainers you can assign: ${names(inside)}.`] : []),
        ...(beyond.length > 0 ? [`Instruction maintainers outside your assignable_to (assigning one becomes an approval question): ${names(beyond)}.`] : []),
      ];
  return `${lines.join("\n")}\nIf an agent that is not an instruction maintainer wrote a change on an ancestor's branch, a maintainer's spawn stops on that change too.`;
}

const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** 名指しの1つの結果。落とせないときは止まった段(`step`)と、その段に当たった見出しの数(0 は無い、2 以上は曖昧)。 */
export type WithholdResult = { name: string; dropped: true } | { name: string; dropped: false; step: string; matches: number };

/** ADR 0493 決定2: 名指した見出しの節を落とす。名指しは `## A > ### B` の形で、後ろの見出しは前の見出しの節の中だけを探す。
 *  節はその見出しから、同じかそれより上の階層の次の見出しの直前まで。ATX と setext の見出しを読み、fenced code と HTML コメントの中の
 *  行は見出しと読まない。見出しは行末の `\r` と先頭の BOM を外して照らし、出力は元の byte のまま。段が2つ以上の見出しに当たれば落とさない
 *  —— どれを指したかが曖昧。範囲は全部を元の本文で決めてから落とす —— 親と子を両方名指しても子が見つからないことにならない。 */
export function withholdSections(body: string, names: readonly string[]): { body: string; results: WithholdResult[] } {
  // 末尾の改行は最後の節のものでなく file のもの
  const trailing = body.endsWith("\n") ? "\n" : "";
  const lines = body.slice(0, body.length - trailing.length).split("\n");
  const bom = lines[0]!.startsWith("\uFEFF") ? "\uFEFF" : "";
  const headings: { line: number; level: number; text: string }[] = [];
  let fence: string | undefined;
  let comment = false;
  let paragraph: { line: number; text: string } | undefined;
  lines.forEach((raw, index) => {
    const line = (index === 0 ? raw.slice(bom.length) : raw).replace(/\r$/, "");
    const before = paragraph;
    paragraph = undefined;
    if (comment) {
      comment = !line.includes("-->");
      return;
    }
    const marker = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined;
      return;
    }
    if (marker) {
      fence = marker;
      return;
    }
    const opens = line.lastIndexOf("<!--");
    if (opens >= 0 && !line.includes("-->", opens)) {
      comment = true;
      if (line.trimStart().startsWith("<!--")) return;
    }
    const heading = ATX_HEADING.exec(line);
    if (heading) {
      headings.push({ line: index, level: heading[1]!.length, text: (heading[2] ?? "").trim() });
      return;
    }
    const underline = SETEXT_UNDERLINE.exec(line);
    if (underline && before) {
      headings.push({ line: before.line, level: underline[1]![0] === "=" ? 1 : 2, text: before.text });
      return;
    }
    if (line.trim() !== "") paragraph = { line: index, text: line.trim() };
  });
  const sectionEnd = (at: number) => headings.slice(at + 1).find(({ level }) => level <= headings[at]!.level)?.line ?? lines.length;
  const drop = new Set<number>();
  const results = names.map((name): WithholdResult => {
    let from = 0;
    let to = lines.length;
    let found = -1;
    for (const step of name.split(/\s*>\s*(?=#)/)) {
      const [, hashes = "", text = ""] = /^\s*(#{1,6})\s+(.*?)\s*$/.exec(step) ?? [];
      const matches = headings.flatMap(({ line, level, text: t }, at) => (line >= from && line < to && level === hashes.length && t === text ? [at] : []));
      if (matches.length !== 1) return { name, dropped: false, step: step.trim(), matches: matches.length };
      found = matches[0]!;
      from = headings[found]!.line + 1;
      to = sectionEnd(found);
    }
    for (let line = headings[found]!.line; line < to; line++) drop.add(line);
    return { name, dropped: true };
  });
  const kept = lines.filter((_, index) => !drop.has(index));
  if (kept.length === 0) return { body: "", results };
  // 先頭の行を落としても file の BOM は残す
  return { body: `${drop.has(0) ? bom : ""}${kept.join("\n")}${trailing}`, results };
}
