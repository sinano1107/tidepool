import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "./actor-id.js";
import type { Db } from "./db.js";
import { latestEventOfTask, listEvents } from "./events.js";
import { diffTreeEntries, GitToolError, gitWithoutHistoryOverrides, isAncestor, resolvedCommit, type TreeDeltaEntry, workerRepoGit } from "./git.js";
import {
  INSTRUCTION_APPROVAL_OPTIONS,
  type InstructionEntry,
  type InstructionGate,
  type InstructionStop,
  type InstructionTree,
  type InstructionVersion,
  instructionFileChanges,
  untrustedInstructionEntries,
} from "./instruction-files.js";
import { exactProtectedBranchRef, taskIdOfBranch } from "./pickup-predicates.js";
import { treeDeltaEntries } from "./sandbox.js";
import { abandonConsequence, escalateTask, getTask, type HandoffDoc, subtreeSql, type Task } from "./tasks.js";
import type { WorkspaceConfig } from "./workspace.js";

type Place = { name: string; path: string; instruction_paths?: string[] };

/** ADR 0360 決定1 / ADR 0369 決定7: 記録の読みでは履歴の差し替えを通さず、path を字義どおりに読む。 */
const boardGit = (repo: string, ...args: string[]) => gitWithoutHistoryOverrides(repo, "--literal-pathspecs", ...args);
const workbenchGit = (repo: string, ...args: string[]) => workerRepoGit(repo, "--no-replace-objects", "--literal-pathspecs", ...args);

/** path の版 —— mode と blob(`<mode> <sha>`)。無い path と tree の entry(dir)は null —— 戻すときは消す。 */
function versionAt(repo: string, commit: string, path: string, read = boardGit): string | null {
  const line = read(repo, "ls-tree", "-z", commit, "--", path).split("\0")[0];
  if (!line) return null;
  const [mode, type, sha] = line.split("\t")[0]!.split(" ");
  return type === "tree" ? null : `${mode} ${sha}`;
}

function treeAt(repo: string, commit: string, read: typeof boardGit): InstructionTree {
  const blobs = new Set<string>();
  const paths = read(repo, "ls-tree", "-r", "-z", commit)
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const separator = line.indexOf("\t");
      const path = line.slice(separator + 1);
      if (line.slice(0, separator).split(" ")[1] === "blob") blobs.add(path);
      return path;
    });
  return { paths, read: (path) => (blobs.has(path) ? read(repo, "cat-file", "blob", `${commit}:${path}`) : undefined) };
}

/** 比較する tree のどれかで指示の file に当たる差分の entry。 */
export function changedInstructionFiles(place: Place, delta: readonly TreeDeltaEntry[], commits: readonly string[]): TreeDeltaEntry[] {
  // 差分が無ければ `@import` を辿る tree の全読みを撃たない
  if (delta.length === 0) return [];
  return instructionFileChanges(delta, { declared: place.instruction_paths, trees: [...new Set(commits)].map((commit) => treeAt(place.path, commit, boardGit)) });
}

/** ADR 0448 決定1・3: (path, version) が信頼できる記録。保守役の門を通った版はその task と祖先の門で効く。 */
function trustRowAt(db: Db, workspace: string, gate: string): (path: string, version: string | null) => { kind: string; source_id: string } | undefined {
  const row = db.prepare(
    `${subtreeSql("@gate")} SELECT kind, source_id FROM instruction_trust WHERE workspace = @workspace AND path = @path AND version = @version ` +
      "AND (kind <> 'maintainer' OR source_id IN (SELECT id FROM subtree)) ORDER BY rowid LIMIT 1",
  );
  return (path, version) => row.get({ gate, workspace, path, version: version ?? "" }) as { kind: string; source_id: string } | undefined;
}

function trustedAt(db: Db, workspace: string, gate: string): (path: string, version: string | null) => boolean {
  const row = trustRowAt(db, workspace, gate);
  return (path, version) => row(path, version) !== undefined;
}

/** `source` は approve なら答えた question、人間の書き込みならその task か取り込みの question、保守役ならその task。 */
export function recordInstructionTrust(db: Db, workspace: string, entries: readonly InstructionVersion[], kind: "approved" | "maintainer" | "human", source: string, now: Date): void {
  const insert = db.prepare("INSERT OR IGNORE INTO instruction_trust (workspace, path, version, kind, source_id, at) VALUES (?, ?, ?, ?, ?, ?)");
  for (const { path, version } of entries) insert.run(workspace, path, version ?? "", kind, source, now.toISOString());
}

/** ADR 0448 決定3: 保守役の門を通った版は、同じ entry を書いた commit がその門の branch に残る間だけ運べる。 */
function maintainerWrote(db: Db, place: Place, source: string, { path, version }: InstructionVersion, commit: string): boolean {
  const fork = latestEventOfTask(db, source, "task_branch_created")?.payload.sha;
  const tip = fork && resolvedCommit(place, `refs/heads/task/${source}`, boardGit);
  return Boolean(tip && versionAt(place.path, tip, path) === version &&
    boardGit(place.path, "log", "-1", "--format=%H", `${fork}..${tip}`, "--", path) === commit);
}

/** ADR 0448 決定1 / ADR 0382 決定4: 作業台で受けた commit が task に由来するのは、その task が分かれた後に書いた commit だけ。 */
function onWorkerBranch(db: Db, place: Place, commit: string): boolean {
  if (!resolvedCommit(place, commit, boardGit)) return false;
  const branches = boardGit(place.path, "for-each-ref", "--format=%(refname:strip=2)", `--contains=${commit}`, "refs/heads/task/");
  return branches.split("\n").some((branch) => {
    if (!branch) return false;
    const task = getTask(db, taskIdOfBranch(branch));
    if (!task || task.assignee === HUMAN_ACTOR_ID) return false;
    const fork = latestEventOfTask(db, task.id, "task_branch_created")?.payload.sha;
    return !fork || !isAncestor(place, commit, fork, boardGit);
  });
}

/** ADR 0448 決定3 / ADR 0371 決定5: purely-local の取り込みは門を通った版を通す。人間自身の作業台でも、task の branch から
 *  運んだ版は人間が書いたことにしない。 */
export function judgeIntakeInstructions(
  db: Db,
  named: Place,
  verified: string,
  tip: string,
  inputs: readonly string[],
  differing: readonly TreeDeltaEntry[],
  humanWorkbench: boolean,
): { untrusted: string[]; human: InstructionVersion[] } {
  const untrusted: string[] = [];
  const human: InstructionVersion[] = [];
  if (differing.length === 0) return { untrusted, human };
  // ADR 0423 決定2〜4: 記録済みの tree は名前の場所から読み、候補の tree と候補を含む履歴は検証済みの写しから有界で読む。
  const readInput = (repo: string, ...args: string[]) => {
    try {
      return boardGit(repo, ...args);
    } catch (cause) {
      if (!(cause instanceof GitToolError) || cause.status !== 128) throw cause;
      // ADR 0425 決定1: 同じ入力を検証済みの写しで読めれば検査を続け、名前の場所の損傷はその後の運ぶ段で直す。
      try {
        return workbenchGit(verified, ...args);
      } catch (fallback) {
        if (fallback instanceof GitToolError && fallback.status === 128) throw cause;
        throw fallback;
      }
    }
  };
  const trees = [...new Set(inputs)].map((input) => treeAt(named.path, input, readInput));
  trees.push(treeAt(verified, tip, workbenchGit));
  const entries = instructionFileChanges(differing, { declared: named.instruction_paths, trees });
  if (entries.length === 0) return { untrusted, human };
  const trust = db.prepare("SELECT kind, source_id FROM instruction_trust WHERE workspace = ? AND path = ? AND version = ?");
  for (const { path } of entries) {
    const version = versionAt(verified, tip, path, workbenchGit);
    const recorded = trust.all(named.name, path, version ?? "") as Array<{ kind: string; source_id: string }>;
    const humanTrusted = recorded.some(({ kind }) => kind !== "maintainer");
    const commit = humanWorkbench || (!humanTrusted && recorded.length > 0)
      ? workbenchGit(verified, "log", "-1", "--format=%H", tip, ...inputs.map((sha) => `^${sha}`), "--", path)
      : "";
    if (humanWorkbench && commit && !onWorkerBranch(db, named, commit)) {
      human.push({ path, version });
      continue;
    }
    if (humanTrusted || (commit && recorded.some(({ source_id }) => maintainerWrote(db, named, source_id, { path, version }, commit)))) continue;
    untrusted.push(path);
  }
  return { untrusted, human };
}

/** ADR 0448 決定1: 人間名義の書き込みが `from` から `to` へ運んだ指示の file の版のうち、`humanWrote` が人間の書いた commit とするものを、人間の
 *  書いた版として記録する。 */
function recordHumanInstructionChanges(db: Db, place: Place, from: string, to: string, source: string, now: Date, humanWrote: (commit: string) => boolean): void {
  if (from === to) return;
  const base = boardGit(place.path, "merge-base", from, to);
  const written = changedInstructionFiles(place, diffTreeEntries(place.path, from, to, { mergeBase: true }), [base, to]).filter(({ path }) =>
    humanWrote(boardGit(place.path, "log", "-1", "--format=%H", `${base}..${to}`, "--", path)),
  );
  recordInstructionTrust(db, place.name, written.map(({ path }) => ({ path, version: versionAt(place.path, to, path) })), "human", source, now);
}

/** 人間担当の task のタスクブランチ(切った sha から今の値まで)の指示の file のうち、書き手が人間 —— その task 自身か人間担当の子孫 —— の版だけを
 *  人間の書いた版として記録する(完了と作業台の取り込みの後に)。agent の子孫が merge back・escalate・退避で運んだ版は記録しない。 */
export function recordHumanTaskInstructions(db: Db, place: Place, taskId: string, now: Date): void {
  const fork = latestEventOfTask(db, taskId, "task_branch_created")?.payload.sha;
  if (!fork) return;
  const task = getTask(db, taskId)!;
  const writerOf = writerRecords(db, place, task, "", new Set());
  const humanWrote = (commit: string) => {
    const writer = writerOf(commit);
    return writer.kind === "human" || (writer.kind === "task" && writer.id === taskId);
  };
  recordHumanInstructionChanges(db, place, fork, boardGit(place.path, "rev-parse", "--verify", `refs/heads/task/${taskId}`), taskId, now, humanWrote);
}

/** registry の agent 一覧から指示の保守役の名前(ADR 0448 決定3)。 */
export const maintainerNames = (agents: ReadonlyArray<{ name: string; instructionMaintainer?: true }>): ReadonlySet<string> =>
  new Set(agents.filter((agent) => agent.instructionMaintainer).map(({ name }) => name));

/** その task を走らせた agent —— 盤面の記録(最後の spawn)から引く。 */
export const agentOf = (db: Db, task: Task): string => latestEventOfTask(db, task.id, "worker_spawned")?.actor_id ?? task.assignee ?? "";

/** 書き手を引く記録(ADR 0448 決定1): 盤面の戻す commit と、止めた task の根の木のブランチ(分かれた sha から tip まで)。spawn の線の base は
 *  祖先のブランチの commit も含むので、祖先と、祖先へ merge back した兄弟のブランチも引く —— 深い順に当て、merge back で上の段にも届いた commit は
 *  書いた段に帰する。どのブランチにも無い commit は止めた task に帰する。git の author 欄は読まない。 */
function writerRecords(db: Db, place: Place, stopped: Task, agent: string, maintainers: ReadonlySet<string>) {
  const depth = (task: Task): number => (task.parent_id === null ? 0 : 1 + depth(getTask(db, task.parent_id)!));
  let root = stopped;
  while (root.parent_id !== null) root = getTask(db, root.parent_id)!;
  const ids = db.prepare(`${subtreeSql("?")} SELECT id FROM subtree`).pluck().all(root.id) as string[];
  const reverts = new Set(ids.flatMap((id) => listEvents(db, id).flatMap((e) => (e.payload.kind === "instruction_reverted" ? [e.payload.commit] : []))));
  const lineage = ids
    .map((id) => getTask(db, id)!)
    .flatMap((task) => {
      const fork = latestEventOfTask(db, task.id, "task_branch_created")?.payload.sha;
      const tip = fork && resolvedCommit(place, `refs/heads/task/${task.id}`, boardGit);
      return tip ? [{ task, fork, tip, depth: depth(task) }] : [];
    })
    .sort((a, b) => b.depth - a.depth);
  return (commit: string): InstructionEntry["writer"] => {
    if (reverts.has(commit)) return { kind: "board_revert" };
    const owner = lineage.find(({ fork, tip }) => isAncestor(place, commit, tip, boardGit) && !isAncestor(place, commit, fork, boardGit))?.task;
    if (owner?.assignee === HUMAN_ACTOR_ID) return { kind: "human" };
    const id = owner?.id ?? stopped.id;
    return { kind: "task", id, maintainer: maintainers.has(owner ? agentOf(db, owner) : agent) };
  };
}

type JudgedEntry = InstructionEntry & { commit: { sha: string; author: string } };

/** 門が読んだ tip(ADR 0362 決定2 と同じく fork 元との merge-base `base` から `tip` までの `delta`)。 */
export interface JudgedTip {
  base: string;
  tip: string;
  delta: readonly TreeDeltaEntry[];
}

/** fork 元から `tip` までの差分を名前の場所の記録で読む(門は記録した tip の検査が読んだものを渡す)。 */
export function judgedTip(place: Place, forkSource: string, tip: string): JudgedTip {
  return { base: boardGit(place.path, "merge-base", forkSource, tip), tip, delta: treeDeltaEntries(place.path, forkSource, tip) };
}

/** ①の判定(ADR 0448 決定4): task 自身の差分の指示の file の entry と、そのうち信頼できないもの。当たりが無ければ registry を読まない
 *  (`maintainers` は当たりがあるときだけ呼ぶ)。`maintainer` は task を走らせた agent が指示の保守役か。 */
export function judgeOwnInstructionChanges(
  db: Db,
  place: Place,
  task: Task,
  agent: string,
  { base, tip, delta }: JudgedTip,
  maintainers: () => ReadonlySet<string>,
): { base: string; tip: string; hits: JudgedEntry[]; untrusted: JudgedEntry[]; maintainer: boolean } {
  const changed = changedInstructionFiles(place, delta, [base, tip]);
  if (changed.length === 0) return { base, tip, hits: [], untrusted: [], maintainer: false };
  const names = maintainers();
  const writerOf = writerRecords(db, place, task, agent, names);
  const hits = changed.map(({ path }): JudgedEntry => {
    const [sha, author] = boardGit(place.path, "log", "-1", "--format=%H%x00%an <%ae>", `${base}..${tip}`, "--", path).split("\0") as [string, string];
    return { path, version: versionAt(place.path, tip, path), base: versionAt(place.path, base, path), commit: { sha, author }, writer: writerOf(sha) };
  });
  const maintainer = names.has(agent);
  return { base, tip, hits, maintainer, untrusted: untrustedInstructionEntries(hits, { maintainerSpawn: maintainer, trusted: trustedAt(db, place.name, task.id) }) };
}

/** spawn の線が通した承認(ADR 0448 決定1): 信頼した entry のうち、記録(instruction_trust)が信頼できるとしたもの。 */
export type PassedApproval = InstructionVersion & { kind: string; source_id: string };

/** spawn の線の判定(ADR 0448 決定1・4): task の tip と保護ブランチの tip の merge-base からの差分の指示の file を、spawn する `agent` にとって
 *  信頼できる書き手の版かで判じる。止まりは、止めた変更のどれかが task の分かれた sha に届いていれば祖先のブランチのもの(③)、
 *  そうでなければ task のブランチのもの(②)—— 両方なら③で、選択肢は少ない側(戻す対象が task のブランチに無い変更を含む)。 */
export function judgeSpawnLine(db: Db, place: WorkspaceConfig, task: Task, agent: string, maintainers: () => ReadonlySet<string>) {
  const tip = boardGit(place.path, "rev-parse", "--verify", `refs/heads/task/${task.id}^{commit}`);
  const judged = judgeOwnInstructionChanges(db, place, task, agent, judgedTip(place, exactProtectedBranchRef(place), tip), maintainers);
  const fork = latestEventOfTask(db, task.id, "task_branch_created")?.payload.sha;
  const ancestral = judged.untrusted.some(({ commit }) => fork !== undefined && isAncestor(place, commit.sha, fork, boardGit));
  const trusted = trustRowAt(db, place.name, task.id);
  const approvals = judged.hits.filter((hit) => !judged.untrusted.includes(hit) && hit.version !== hit.base).flatMap(({ path, version }): PassedApproval[] => {
    const row = trusted(path, version);
    return row ? [{ path, version, ...row }] : [];
  });
  return { ...judged, gate: ancestral ? ("spawn_ancestor" as const) : ("spawn_own" as const), approvals };
}

/** 中身が同じで path だけ変わった指示の file —— 消えた path の元の版が、足された path の版と同じ。 */
function movesOf(entries: readonly JudgedEntry[]): Array<{ from: JudgedEntry; to: JudgedEntry }> {
  const added = entries.filter((e) => e.base === null && e.version !== null);
  return entries.flatMap((gone) => {
    const to = gone.version === null && gone.base !== null ? added.find((e) => e.version === gone.base) : undefined;
    return to ? [{ from: gone, to }] : [];
  });
}

const DIFF_LIMIT = 20_000;
const dirOf = (path: string) => JSON.stringify(path.includes("/") ? `${path.slice(0, path.lastIndexOf("/"))}/` : "./");
const byWriter = ({ writer, commit }: JudgedEntry) =>
  `by ${writer.kind === "task" ? `task ${writer.id}` : writer.kind === "human" ? "a human" : "the board"} in commit ${commit.sha} (git author ${JSON.stringify(commit.author)})`;

/** 承認 question を止めた task の下に立て、task を承認待ちで止める(ADR 0448 決定4 / ADR 0002 の形)。①は完了の門、②③は spawn の線 ——
 *  ③は failure question と同じ held を持ち、rework は分解の判断ごとの abandon。呼び手の transaction の中で。 */
export function raiseInstructionStop(
  db: Db,
  task: Task,
  place: Place,
  judged: { base: string; tip: string; untrusted: JudgedEntry[] },
  gate: InstructionGate,
  handoff: Partial<HandoffDoc> | undefined,
  now: Date,
): Task {
  const { base, tip, untrusted } = judged;
  const moves = movesOf(untrusted);
  const moved = new Set(moves.flatMap(({ from, to }) => [from.path, to.path]));
  // shortcut: 差分は文字数で切る —— 切れた question で判断できない例が出たら差分の読み口を足す
  const diff = boardGit(place.path, "diff", "--no-ext-diff", "--no-textconv", "--no-color", base, tip, "--", ...untrusted.map(({ path }) => path));
  // ③と移動を含む止まりには「戻して進める」を出さない(戻す対象が task のブランチに無い / 中途半端な状態を作る)
  const revertable = moves.length === 0 && gate !== "spawn_ancestor";
  const options = revertable ? [...INSTRUCTION_APPROVAL_OPTIONS] : INSTRUCTION_APPROVAL_OPTIONS.filter((option) => option !== "revert and continue");
  const lines = [
    ...untrusted.filter(({ path }) => !moved.has(path)).map((e) => `- ${JSON.stringify(e.path)}: ${e.version === null ? "deleted" : "changed"} ${byWriter(e)}`),
    ...moves.map(({ from, to }) => `- moved (content unchanged): ${JSON.stringify(from.path)} -> ${JSON.stringify(to.path)}, from ${dirOf(from.path)} to ${dirOf(to.path)}, ${byWriter(to)}`),
  ];
  const proceeds = gate === "completion" ? "completes the task" : "starts the task";
  const situation = gate === "completion"
    ? `Task ${task.id} "${task.title}" changed instruction files on its branch (tip ${tip}). Agents read these files as instructions, and only an ` +
      "instruction maintainer may change them, so the board stopped the task's completion until a human decides."
    : `Task ${task.id} "${task.title}" was about to start, but its checkout (tip ${tip}) carries instruction files that no trusted writer wrote, changed on ` +
      `${gate === "spawn_own" ? "its own branch (by an earlier session of it or a descendant's merge back)" : "an ancestor's branch"}. Agents read these ` +
      "files as instructions, and only an instruction maintainer may change them, so the board did not start the task until a human decides.";
  const rework = gate === "spawn_ancestor"
    ? `"rework" abandons the decomposition decision this task rests on and returns its parent to planning, told which instruction maintainers it can ` +
      `assign instead; a comment you add is passed to the parent word for word. ${abandonConsequence(db, task)}`
    : '"rework" makes the board commit the last trusted versions back and runs the task again in a new session, told to reach its goal without ' +
      "changing or moving these files. A comment you add is passed to that session word for word.";
  const stop: InstructionStop = {
    gate,
    task_id: task.id,
    workspace: place.name,
    tip,
    base,
    entries: untrusted.map(({ path, version }) => ({ path, version })),
    moves: moves.map(({ from, to }) => ({ from: from.path, to: to.path })),
    handoff,
  };
  return escalateTask(
    db,
    task,
    {
      context:
        `${situation}\n\n${lines.join("\n")}\n\n` +
        "```diff\n" + (diff.length > DIFF_LIMIT ? `${diff.slice(0, DIFF_LIMIT)}\n… (diff truncated)` : diff) + "\n```\n\n" +
        `"approve" accepts these versions in this workspace and ${proceeds}. ` +
        (revertable ? `"revert and continue" makes the board commit the last trusted versions back onto the task branch and ${proceeds}. ` : "") +
        rework,
      questions: [{ title: `instruction files changed: ${task.title}`, options, recommendation: revertable ? "revert and continue" : "rework" }],
      question_kind: { kind: "instruction_approval", stop },
    },
    BOARD_ACTOR_ID,
    now,
    "board",
  );
}

/** ADR 0448 決定4: 戻す先 —— 系譜の中で最後に信頼できる書き手が書いた版(task のブランチの commit を新しい順に)、無ければ分かれた時点の版。 */
export function lastTrustedVersions(db: Db, place: Place, stop: InstructionStop, agent: string, maintainers: ReadonlySet<string>): InstructionVersion[] {
  const stopped = getTask(db, stop.task_id)!;
  const trusted = trustedAt(db, place.name, stopped.id);
  const writerOf = writerRecords(db, place, stopped, agent, maintainers);
  const maintainerSpawn = maintainers.has(agent);
  return stop.entries.map(({ path }) => {
    const base = versionAt(place.path, stop.base, path);
    for (const commit of boardGit(place.path, "log", "--format=%H", `${stop.base}..${stop.tip}`, "--", path).split("\n").filter(Boolean)) {
      const entry: InstructionEntry = { path, version: versionAt(place.path, commit, path), base, writer: writerOf(commit) };
      if (untrustedInstructionEntries([entry], { maintainerSpawn, trusted }).length === 0) return { path, version: entry.version };
    }
    return { path, version: base };
  });
}

/** 「rework」で次の session に注入する盤面の文(ADR 0448 決定4)。人間の comment はその後に逐語で。 */
export function instructionReworkText(stop: InstructionStop, comment: string | undefined): string {
  const paths = [...new Set([...stop.entries.map(({ path }) => path), ...stop.moves.flatMap(({ from, to }) => [from, to])])];
  const text =
    `A human answered "rework" to the board's question about instruction files on your task branch. The board committed the last trusted versions ` +
    `of these paths back onto your task branch:\n${paths.map((path) => `- ${JSON.stringify(path)}`).join("\n")}\n\n` +
    "These are instruction files: agents read them as instructions, and only an instruction maintainer may change them. Reach the task's goal " +
    "without changing, moving or deleting these paths; if changing one is truly needed, escalate.";
  return comment === undefined ? text : `${text}\n\n${comment}`;
}

/** ③の「rework」で親の次の session に注入する盤面の文(ADR 0448 決定4)。割り当て直せる保守役を名前で並べ、人間の comment はその後に逐語で。 */
export function instructionReassignText(stop: InstructionStop, stopped: Pick<Task, "id" | "title">, maintainers: string, comment: string | undefined): string {
  const paths = [...new Set([...stop.entries.map(({ path }) => path), ...stop.moves.flatMap(({ from, to }) => [from, to])])];
  const text =
    `A human answered "rework" to the board's question about instruction files that your child task ${stopped.id} "${stopped.title}" would have ` +
    `read: they were changed on an ancestor's branch, and no trusted writer wrote them:\n${paths.map((path) => `- ${JSON.stringify(path)}`).join("\n")}\n\n` +
    "The board abandoned that decomposition decision and returned you to planning. These are instruction files: agents read them as instructions, " +
    "and only an instruction maintainer may change them. If work on them is needed, assign it to an instruction maintainer, or escalate.\n" +
    maintainers;
  return comment === undefined ? text : `${text}\n\n${comment}`;
}

/** 同じ workspace の開いた承認 question のうち、今の記録でどの entry も信頼できるもの(approve が一緒に通す止まり)。 */
export function settledInstructionStops(db: Db, workspace: string): Task[] {
  const ids = db
    .prepare("SELECT id FROM tasks WHERE type = 'question' AND status = 'todo' AND json_extract(question_instruction_stop, '$.workspace') = ? ORDER BY rowid")
    .pluck()
    .all(workspace) as string[];
  return ids
    .map((id) => getTask(db, id)!)
    .filter((q) => {
      const stop = q.question_instruction_stop!;
      const trusted = trustedAt(db, workspace, stop.task_id);
      return stop.entries.every(({ path, version }) => trusted(path, version));
    });
}

/** ADR 0448 決定4: 止めた task の後始末(session の解放)が済んでいるか —— 済むまでは tip が動きうる。 */
export function stoppedSessionEnded(db: Db, taskId: string): boolean {
  return db.prepare("SELECT teardown_started_at FROM tasks WHERE id = ?").pluck().get(taskId) === null;
}
