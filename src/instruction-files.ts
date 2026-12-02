import { posix } from "node:path";
import type { TreeDeltaEntry } from "./git.js";
import type { HandoffDoc } from "./tasks.js";

/** ADR 0448 決定2: 指示の file の集合はこの2つの列で1度だけ綴る —— 判定の正規表現も spawn の Edit の deny もここから作る。 */
const INSTRUCTION_BASENAMES = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "AGENTS.override.md"];
export const CHECKOUT_SKILL_DIRS = [".claude/skills", ".agents/skills", ".codex/skills"] as const;
const INSTRUCTION_DIRS = [...CHECKOUT_SKILL_DIRS, ".claude/rules", ".claude/commands"];

const escaped = (text: string) => text.toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 深さを問わない basename と、dir の下(dir 自身と、その祖先の tree でない entry を含む —— `diff-tree -r` は tree を行に出さないので、
 *  その名前で終わる行は tree でない entry)。大文字に畳んでから照らす(ADR 0362 の Status 追記: `ſ` → `S`、`ﬁ` → `FI` も畳まれる)。 */
const INSTRUCTION_PATH = new RegExp(
  `(^|/)(${[
    ...INSTRUCTION_BASENAMES.map(escaped),
    ...new Set(INSTRUCTION_DIRS.map((dir) => escaped(dir.split("/")[0]!))),
    ...INSTRUCTION_DIRS.map((dir) => `${escaped(dir)}(/.*)?`),
  ].join("|")})$`,
  "s",
);

/** `@import` を辿り始める file: CLAUDE.md・CLAUDE.local.md と rules。 */
const IMPORTING_ROOT = /(^|\/)((CLAUDE|CLAUDE\.LOCAL)\.MD|\.CLAUDE\/RULES\/.*)$/s;

/** 盤面が読める1つの版の tree(task の checkout の commit)。`paths` はその tree の blob の path の全部。 */
export interface InstructionTree {
  paths: readonly string[];
  read: (path: string) => string | undefined;
}

/** ADR 0448 決定2: 指示の file の集合 —— 完了の門・取り込み・spawn の線・置き換えが同じものを数える。`declared` は workspace の
 *  `instruction_paths`(repo 相対の glob)、`trees` は `@import` を辿る版(どの版の CLAUDE.md の取り込みの先も数える)。 */
export function instructionFileChanges<E extends TreeDeltaEntry>(
  delta: readonly E[],
  { declared = [], trees = [] }: { declared?: readonly string[]; trees?: readonly InstructionTree[] } = {},
): E[] {
  const globs = declared.map((glob) => glob.toUpperCase());
  const imported = importedPaths(trees);
  return delta.filter(({ path }) => {
    const folded = path.toUpperCase();
    // tree でない entry は先の path を読ませるので、glob の先に当たる dir も数える
    return INSTRUCTION_PATH.test(folded) || imported.has(folded) || globs.some((glob) => posix.matchesGlob(folded, glob) || posix.matchesGlob(`${folded}/X`, glob));
  });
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
    ...INSTRUCTION_BASENAMES.flatMap((name) => [`Edit(/${workspacePath}/${name})`, `Edit(/${workspacePath}/**/${name})`]),
    ...INSTRUCTION_DIRS.flatMap((dir) => [`Edit(/${workspacePath}/${dir}/**)`, `Edit(/${workspacePath}/**/${dir}/**)`]),
    ...declared.map((glob) => `Edit(/${workspacePath}/${glob})`),
  ];
}

/** 書き手は盤面の記録から引く(どの task のブランチで、どの門を通ったか)—— git の author 欄からは引かない(ADR 0448 決定1)。 */
type InstructionWriter = { kind: "human" } | { kind: "board_revert" } | { kind: "task"; id?: string; maintainer: boolean };

/** 指示の file の1つの entry の版。`version` / `base` は mode と blob(`<mode> <blob>` —— mode だけの変更も版の違い)で、null は path が
 *  無いこと(削除は (path, 無い) として承認する)。`base` は木が分かれた時点の版。`commit` はその版を書いた git の commit を git が記録した
 *  とおりに持つ —— 人間に見せるだけで、判定は読まない。 */
export interface InstructionEntry {
  path: string;
  version: string | null;
  base: string | null;
  writer: InstructionWriter;
  commit?: { sha: string; author: string };
}

export type InstructionVersion = Pick<InstructionEntry, "path" | "version">;
export type ReviewInstructionPlan = { tip: string; versions: InstructionVersion[] };

/** ADR 0448 決定1・3: その spawn・門にとって信頼できる書き手の版でない entry。誰にとっても信頼できるのは分かれた時点の版・人間名義の
 *  commit・盤面の戻す commit・記録が信頼できるとした (path, version)。指示の保守役の spawn では保守役の task が書いた変更も入る。 */
export function untrustedInstructionEntries<E extends InstructionEntry>(
  entries: readonly E[],
  { maintainerSpawn, trusted }: { maintainerSpawn: boolean; trusted: (path: string, version: string | null) => boolean },
): E[] {
  // 書き手は記録で信頼できない entry にだけ引く —— 引くのは git を撃つ読み(`writer` は遅延でありうる)
  return entries.filter((entry) => {
    if (entry.version === entry.base || trusted(entry.path, entry.version)) return false;
    const { writer } = entry;
    if (writer.kind === "human" || writer.kind === "board_revert") return false;
    return !(maintainerSpawn && writer.maintainer);
  });
}

/** 承認 question の答え(ADR 0448 決定4)。移動を含む止まりには `revert and continue` を出さない。 */
export const INSTRUCTION_APPROVAL_OPTIONS = ["approve", "revert and continue", "rework"] as const;

/** 信頼の記録の種類(instruction_trust.kind): 人間の承認・人間名義の書き込み・保守役の門。 */
export type InstructionTrustKind = "approved" | "human" | "maintainer";

/** spawn の線が通した承認(ADR 0448 決定1): 信頼した entry のうち、記録が信頼できるとしたもの。spawn の記録(instruction_line_passed)が運ぶ。 */
export type PassedApproval = InstructionVersion & { kind: InstructionTrustKind; source_id: string };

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

/** 承認 question が立てた止まり(ADR 0448 決定4)。①は完了の門で、②③④も同じ種類と記録を使う。`base` は木が分かれた時点(①は fork 元と tip の、
 *  ②③は保護ブランチと tip の merge-base)、`entries` は信頼できない (path, version)(null は path が無い)、`moves` は中身が同じで path だけ
 *  変わったもの。`handoff` は①で worker が出した完了の handoff —— approve と revert and continue がこれで完了させる。 */
export interface InstructionStop {
  raised_at: InstructionStopSite;
  task_id: string;
  workspace: string;
  tip: string;
  base: string;
  entries: InstructionVersion[];
  moves: Array<{ from: string; to: string }>;
  handoff: Partial<HandoffDoc> | undefined;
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
