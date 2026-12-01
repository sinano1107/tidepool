import { BOARD_ACTOR_ID } from "./actor-id.js";
import type { Db } from "./db.js";
import { listEvents } from "./events.js";
import { git } from "./git.js";
import {
  INSTRUCTION_APPROVAL_OPTIONS,
  type InstructionEntry,
  type InstructionStop,
  type InstructionTree,
  instructionFileChanges,
  untrustedInstructionEntries,
} from "./instruction-files.js";
import { treeDeltaEntries } from "./sandbox.js";
import { escalateTask, getTask, type Task } from "./tasks.js";

/** 1つの path の版(mode と blob)。null は path が無いこと。 */
export type InstructionVersion = { mode: string; blob: string } | null;

type Place = { name: string; path: string; instruction_paths?: string[] };

/** 記録の読みは replace ref を通さない(ADR 0360 決定1)。path は pathspec でなく字義どおり。 */
const read = (repo: string, ...args: string[]) => git(repo, "--no-replace-objects", "--literal-pathspecs", ...args);

export function versionAt(repo: string, commit: string, path: string): InstructionVersion {
  const line = read(repo, "ls-tree", "-z", commit, "--", path).split("\0")[0];
  if (!line) return null;
  const [mode, , blob] = line.split("\t")[0]!.split(" ");
  return { mode: mode!, blob: blob! };
}

function treeAt(repo: string, commit: string): InstructionTree {
  const blobs = new Set<string>();
  const paths = read(repo, "ls-tree", "-r", "-z", commit)
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [meta, path] = line.split("\t");
      if (meta!.split(" ")[1] === "blob") blobs.add(path!);
      return path!;
    });
  return { paths, read: (path) => (blobs.has(path) ? read(repo, "cat-file", "blob", `${commit}:${path}`) : undefined) };
}

/** ADR 0448 決定1・3: 同じ workspace で (path, blob) が信頼できる記録 —— 人間の approve と、指示の保守役の完了の門が通した entry。 */
export function instructionTrusted(db: Db, workspace: string): (path: string, blob: string | null) => boolean {
  const row = db.prepare("SELECT 1 FROM instruction_trust WHERE workspace = ? AND path = ? AND blob = ? LIMIT 1").pluck();
  return (path, blob) => row.get(workspace, path, blob ?? "") !== undefined;
}

export function recordInstructionTrust(db: Db, workspace: string, entries: ReadonlyArray<{ path: string; blob: string | null }>, kind: "approved" | "maintainer", taskId: string, now: Date): void {
  const insert = db.prepare("INSERT OR IGNORE INTO instruction_trust (workspace, path, blob, kind, task_id, at) VALUES (?, ?, ?, ?, ?, ?)");
  for (const { path, blob } of entries) insert.run(workspace, path, blob ?? "", kind, taskId, now.toISOString());
}

/** 盤面がその task のブランチに書いた戻す commit(書き手の記録)。 */
function boardReverts(db: Db, taskId: string): Set<string> {
  return new Set(listEvents(db, taskId).flatMap((e) => (e.payload.kind === "instruction_reverted" ? [e.payload.commit] : [])));
}

export type JudgedEntry = InstructionEntry & { commit: string };

/** ①の判定(ADR 0448 決定4): task 自身の差分(fork 元との merge-base から tip まで、ADR 0362 決定2 と同じ)の指示の file の entry と、
 *  そのうち信頼できないもの。書き手は記録から引く —— その task のブランチの commit は task の書いたもので、盤面の戻す commit だけが別。 */
export function judgeOwnInstructionChanges(db: Db, place: Place, taskId: string, forkSource: string, tip: string, maintainer: boolean): { base: string; hits: JudgedEntry[]; untrusted: JudgedEntry[] } {
  const base = read(place.path, "merge-base", forkSource, tip);
  const delta = treeDeltaEntries(place.path, forkSource, tip);
  // 差分が無ければ `@import` を辿る tree の全読みを撃たない
  if (delta.length === 0) return { base, hits: [], untrusted: [] };
  const changed = instructionFileChanges(delta, {
    declared: place.instruction_paths,
    trees: [treeAt(place.path, base), treeAt(place.path, tip)],
  });
  if (changed.length === 0) return { base, hits: [], untrusted: [] };
  const reverts = boardReverts(db, taskId);
  const hits = changed.map(({ path }): JudgedEntry => {
    const commit = read(place.path, "log", "-1", "--format=%H", `${base}..${tip}`, "--", path);
    return {
      path,
      blob: versionAt(place.path, tip, path)?.blob ?? null,
      base: versionAt(place.path, base, path)?.blob ?? null,
      commit,
      writer: reverts.has(commit) ? { kind: "board_revert" } : { kind: "task", maintainer },
    };
  });
  return { base, hits, untrusted: untrustedInstructionEntries(hits, { maintainerSpawn: maintainer, approved: instructionTrusted(db, place.name) }) };
}

/** 中身が同じで path だけ変わった指示の file —— 消えた path の元の blob が、足された path の blob と同じ。 */
function movesOf(entries: readonly JudgedEntry[]): Array<{ from: string; to: string }> {
  const added = entries.filter((e) => e.base === null && e.blob !== null);
  return entries.flatMap((gone) => {
    const to = gone.blob === null && gone.base !== null ? added.find((e) => e.blob === gone.base) : undefined;
    return to ? [{ from: gone.path, to: to.path }] : [];
  });
}

const DIFF_LIMIT = 20_000;
const dirOf = (path: string) => (path.includes("/") ? `${path.slice(0, path.lastIndexOf("/"))}/` : "the repository root");

/** ①の承認 question を止めた task の下に立て、task を承認待ちで止める(ADR 0448 決定4 / ADR 0002 の形)。呼び手の transaction の中で。 */
export function raiseCompletionInstructionStop(
  db: Db,
  task: Task,
  place: Place,
  tip: string,
  judged: { base: string; untrusted: JudgedEntry[] },
  handoff: Record<string, string> | undefined,
  now: Date,
): Task {
  const { base, untrusted } = judged;
  const moves = movesOf(untrusted);
  const moved = new Set(moves.flatMap(({ from, to }) => [from, to]));
  const paths = untrusted.map(({ path }) => path);
  // shortcut: 差分は文字数で切る —— 切れた question で判断できない例が出たら差分の読み口を足す
  const diff = read(place.path, "diff", "--no-ext-diff", "--no-textconv", "--no-color", base, tip, "--", ...paths);
  const options = moves.length > 0 ? INSTRUCTION_APPROVAL_OPTIONS.filter((option) => option !== "revert and continue") : [...INSTRUCTION_APPROVAL_OPTIONS];
  const lines = [
    ...untrusted
      .filter(({ path }) => !moved.has(path))
      .map(({ path, blob, commit }) => `- ${path}: ${blob === null ? "deleted" : "changed"} by task ${task.id} in commit ${commit}`),
    ...moves.map(({ from, to }) => `- moved (content unchanged): ${from} -> ${to}, from ${dirOf(from)} to ${dirOf(to)}, by task ${task.id}`),
  ];
  const stop: InstructionStop = { at: "completion", task_id: task.id, workspace: place.name, tip, base, entries: untrusted.map(({ path, blob }) => ({ path, blob })), moves, handoff };
  return escalateTask(
    db,
    task,
    {
      context:
        `Task ${task.id} "${task.title}" changed instruction files on its branch (tip ${tip}). Agents read these files as instructions, and only an ` +
        `instruction maintainer may change them, so the board stopped the task's completion until a human decides.\n\n${lines.join("\n")}\n\n` +
        "```diff\n" + (diff.length > DIFF_LIMIT ? `${diff.slice(0, DIFF_LIMIT)}\n… (diff truncated)` : diff) + "\n```\n\n" +
        '"approve" accepts these versions in this workspace and completes the task. ' +
        (moves.length > 0 ? "" : '"revert and continue" makes the board commit the last trusted versions back onto the task branch and completes the task. ') +
        '"rework" makes the board commit the last trusted versions back and runs the task again in a new session, told to reach its goal without changing these files. ' +
        "A comment you add is passed to that session word for word.",
      questions: [{ title: `instruction files changed: ${task.title}`, options, recommendation: moves.length > 0 ? "rework" : "revert and continue" }],
      question_kind: { kind: "instruction_approval", stop },
    },
    BOARD_ACTOR_ID,
    now,
    "board",
  );
}

/** ADR 0448 決定4: 戻す先 —— 系譜の中で最後に信頼できる書き手が書いた版(task のブランチの commit を新しい順に)、無ければ分かれた時点の版。 */
export function lastTrustedVersions(db: Db, place: Place, stop: InstructionStop, tip: string): Array<{ path: string; version: InstructionVersion }> {
  const trusted = instructionTrusted(db, place.name);
  const reverts = boardReverts(db, stop.task_id);
  return stop.entries.map(({ path }) => {
    const baseVersion = versionAt(place.path, stop.base, path);
    for (const commit of read(place.path, "log", "--format=%H", `${stop.base}..${tip}`, "--", path).split("\n").filter(Boolean)) {
      const version = versionAt(place.path, commit, path);
      const entry: InstructionEntry = {
        path,
        blob: version?.blob ?? null,
        base: baseVersion?.blob ?? null,
        writer: reverts.has(commit) ? { kind: "board_revert" } : { kind: "task", maintainer: false },
      };
      if (untrustedInstructionEntries([entry], { maintainerSpawn: false, approved: trusted }).length === 0) return { path, version };
    }
    return { path, version: baseVersion };
  });
}

/** 「rework」で次の session に注入する盤面の文(ADR 0448 決定4)。人間の comment はその後に逐語で。 */
export function instructionReworkText(stop: InstructionStop, comment: string | undefined): string {
  const paths = [...new Set([...stop.entries.map(({ path }) => path), ...stop.moves.flatMap(({ from, to }) => [from, to])])];
  const text =
    `A human answered "rework" to the board's question about instruction files this task changed. The board committed the last trusted versions ` +
    `of these paths back onto your task branch:\n${paths.map((path) => `- ${path}`).join("\n")}\n\n` +
    "These are instruction files: agents read them as instructions, and only an instruction maintainer may change them. Do not change, " +
    "move or delete them. Reach the task's goal without them; if changing one is truly needed, escalate.";
  return comment === undefined ? text : `${text}\n\n${comment}`;
}

/** 同じ workspace の開いた承認 question のうち、今の記録でどの entry も信頼できるもの(approve が一緒に通す止まり)。 */
export function settledInstructionStops(db: Db, workspace: string): Task[] {
  const trusted = instructionTrusted(db, workspace);
  const ids = db
    .prepare("SELECT id FROM tasks WHERE type = 'question' AND status = 'todo' AND json_extract(question_instruction_stop, '$.workspace') = ? ORDER BY rowid")
    .pluck()
    .all(workspace) as string[];
  return ids.map((id) => getTask(db, id)!).filter((q) => q.question_instruction_stop!.entries.every(({ path, blob }) => trusted(path, blob)));
}
