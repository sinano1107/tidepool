import { BOARD_ACTOR_ID, HUMAN_ACTOR_ID } from "./actor-id.js";
import type { CompletedFields } from "./completion-records.js";
import type { Db } from "./db.js";
import { type MergedStart, type StartConflict, writeMergedStart } from "./diff-start.js";
import { latestEventOfTask, listEvents } from "./events.js";
import { boardGit, diffTreeEntries, type InstructionPlace, instructionTreeAt, isAncestor, requiredRef, resolvedCommit, type TreeDeltaEntry, taskBranchesHolding, versionAt, withBoardGit, workerRepoGitUntil, writeTreeWithInstructionVersions } from "./git.js";
import {
  INSTRUCTION_APPROVAL_OPTIONS,
  INSTRUCTION_STOP_POLICY,
  type InstructionEntry,
  type InstructionStop,
  type InstructionStopSite,
  type InstructionTrustKind,
  type InstructionVersion,
  type InstructionWrite,
  instructionFileChanges,
  type PassedApproval,
  type PendingInstructionFiles,
  type ReviewInstructionPlan,
  type UntrustedLineage,
  untrustedInstructionEntries,
} from "./instruction-files.js";
import { exactProtectedBranchRef, taskIdOfBranch } from "./pickup-predicates.js";
import { treeDeltaEntries } from "./sandbox.js";
import { abandonConsequence, escalateTask, getTask, settleQuestionAsObserved, subtreeSql, type Task, treeRootId } from "./tasks.js";
import { tryRead } from "./unattended-failure.js";
import { WORKER_TREE_GIT_TIMEOUT_MS } from "./worker-tree-git-timeout.js";
import type { WorkspaceConfig } from "./workspace.js";

type Place = InstructionPlace;

/** 比較する tree のどれかで指示の file に当たる差分の entry。 */
export function changedInstructionFiles(place: Place, delta: readonly TreeDeltaEntry[], commits: readonly string[]): TreeDeltaEntry[] {
  // 差分が無ければ `@import` を辿る tree の全読みを撃たない
  if (delta.length === 0) return [];
  return instructionFileChanges(delta, { declared: place.instruction_paths, trees: [...new Set(commits)].map((commit) => instructionTreeAt(place.path, commit, boardGit)) });
}

/** ADR 0405 決定3(a) / ADR 0454 決定4: merge を作った事実は ref の更新に依らない。公開前に記録する。 */
export function recordBoardMerge(db: Db, workspace: string, commit: string): void {
  db.prepare("INSERT OR IGNORE INTO board_merges (workspace, sha) VALUES (?, ?)").run(workspace, commit);
}

/** ADR 0405 決定3(a) / ADR 0448 決定4: 戻す commit を作った事実も ref の更新に依らない。 */
export function recordInstructionRevert(db: Db, workspace: string, commit: string, versions: readonly InstructionVersion[]): void {
  const record = db.prepare("INSERT OR IGNORE INTO board_instruction_reverts (workspace, path, sha) VALUES (?, ?, ?)");
  db.transaction(() => {
    for (const { path } of versions) record.run(workspace, path, commit);
  })();
}

type PathWrite = InstructionWrite & {
  version: string | null;
  boardWriter?: "board_merge" | "board_revert";
  previous: string[];
};

/** ADR 0454 決定4: 受ける親から変わった path は運んだ親へ辿る。親のどちらとも異なる版は merge 自身の版。 */
function instructionHistory(db: Db, workspace: string, repo: string, read = boardGit) {
  const parents = new Map<string, string[]>();
  const chains = new Map<string, string[][]>();
  const reverts = new Map<string, Set<string>>();
  const recordedMerge = db.prepare("SELECT 1 FROM board_merges WHERE workspace = ? AND sha = ?");
  const recordedReverts = db.prepare("SELECT sha FROM board_instruction_reverts WHERE workspace = ? AND path = ?").pluck();
  const version = (commit: string, path: string) => versionAt(repo, commit, path, read);
  const parentsOf = (commit: string) => {
    let found = parents.get(commit);
    if (!found) {
      // ADR 0454 決定4: merge と shallow で隠れた親は、commit object の header から確かめる。
      found = read(repo, "cat-file", "commit", commit).split("\n\n", 1)[0]!.split("\n")
        .filter((line) => line.startsWith("parent ")).map((line) => line.slice(7));
      parents.set(commit, found);
    }
    return found;
  };
  const revertsOf = (path: string) => {
    let found = reverts.get(path);
    if (!found) {
      found = new Set(recordedReverts.all(workspace, path) as string[]);
      reverts.set(path, found);
    }
    return found;
  };

  function* candidates(tip: string, path: string) {
    const reverts = revertsOf(path);
    let start: string | undefined = tip;
    while (start) {
      let chain = chains.get(start);
      if (!chain) {
        chain = read(repo, "rev-list", "--first-parent", "--parents", "-n", "128", start).split("\n").map((line) => line.split(" "));
        chains.set(start, chain);
      }
      const next: string | undefined = chain.at(-1)![1];
      // ADR 0454 決定4: path の履歴は直線上の変更候補にだけ使う。merge と盤面の戻しは tree が同じでも候補に含める。
      const changed = new Set(read(repo, "rev-list", "--first-parent", "--full-history", "--ignore-submodules=none", start, ...(next ? [`^${next}`] : []), "--", path).split("\n"));
      for (const [commit, ...listed] of chain) {
        if (listed.length !== 1 || reverts.has(commit!) || changed.has(commit!)) {
          yield { commit: commit!, parents: listed.length === 1 ? listed : parentsOf(commit!), atShallowBoundary: listed.length === 0 };
        }
      }
      start = next;
    }
  }

  const latest = new Map<string, Map<string, PathWrite>>();
  function lastWrite(path: string, tip: string): PathWrite {
    let byTip = latest.get(path);
    if (!byTip) latest.set(path, byTip = new Map());
    const cached = byTip.get(tip);
    if (cached) return cached;
    const receiving: string[] = [];
    let start = tip;
    walk: for (;;) {
      for (const { commit, parents, atShallowBoundary } of candidates(start, path)) {
        const [first, second] = parents;
        const current = version(commit, path);
        const reverted = revertsOf(path).has(commit);
        const boardMerge = second !== undefined && recordedMerge.get(workspace, commit) !== undefined;
        if (!reverted && first && (!second || boardMerge)) {
          const sameAsFirst = current === version(first, path);
          const checkTransport = !sameAsFirst || revertsOf(path).size > 0;
          if (second && checkTransport && current === version(second, path) &&
            (!sameAsFirst || carriesRevert(path, first, second))) {
            receiving.push(first);
            start = second;
            continue walk;
          }
          if (sameAsFirst) {
            if (atShallowBoundary) {
              start = first;
              continue walk;
            }
            continue;
          }
        }
        const boardWriter = reverted ? "board_revert" : boardMerge ? "board_merge" : undefined;
        const previous = [...receiving, ...(boardMerge ? parents : parents.slice(0, 1))];
        const found: PathWrite = { path, commit, version: current, boardWriter, previous };
        byTip.set(tip, found);
        return found;
      }
      throw new Error(`cannot identify the instruction writer for ${path} at ${tip}`);
    }
  }

  // ADR 0448 決定4 / ADR 0454 決定4: 同じ tree でも、分かれた版を戻した新しい盤面の記録は運べる。
  function carriesRevert(path: string, first: string, second: string): boolean {
    const carried = lastWrite(path, second);
    return carried.boardWriter === "board_revert" &&
      !isAncestor({ path: repo }, carried.commit, first, read) &&
      isAncestor({ path: repo }, lastWrite(path, first).commit, carried.commit, read);
  }
  return { lastWrite, parentsOf, version };
}

/** ADR 0448 決定3 / ADR 0454 決定1・2: 保守役の門の記録は同じ task とその祖先の門、および purely-local の取り込みで使う。 */
function trustRowAt(db: Db, workspace: string, maintainerTrustScope?: { taskId: string } | "intake"): (write: InstructionWrite) => Pick<PassedApproval, "kind" | "source_id"> | undefined {
  const row = db.prepare(
    `${subtreeSql("@carrier")} SELECT kind, source_id FROM instruction_trust WHERE workspace = @workspace AND path = @path AND writer_commit = @commit ` +
      "AND (kind <> 'maintainer' OR @intake OR source_id IN (SELECT id FROM subtree)) ORDER BY kind <> 'approved', rowid LIMIT 1",
  );
  const carrier = typeof maintainerTrustScope === "object" ? maintainerTrustScope.taskId : null;
  const intake = maintainerTrustScope === "intake" ? 1 : 0;
  return ({ path, commit }) => {
    if (!commit) return undefined;
    return row.get({ carrier, intake, workspace, path, commit }) as Pick<PassedApproval, "kind" | "source_id"> | undefined;
  };
}

/** タスクブランチを切った commit(最新の task_branch_created)。まだ切っていなければ undefined。 */
export const branchCutShaOf = (db: Db, taskId: string): string | undefined => latestEventOfTask(db, taskId, "task_branch_created")?.payload.sha;

/** `source` は approve なら答えた question、人間の書き込みならその task か取り込みの question、保守役ならその task。 */
export function recordInstructionTrust(db: Db, workspace: string, entries: readonly InstructionWrite[], kind: InstructionTrustKind, source: string, now: Date): void {
  const insert = db.prepare("INSERT OR IGNORE INTO instruction_trust (workspace, path, writer_commit, kind, source_id, at) VALUES (?, ?, ?, ?, ?, ?)");
  if (entries.some(({ commit }) => !commit)) throw new Error("instruction trust requires a writer commit");
  for (const { path, commit } of entries) insert.run(workspace, path, commit, kind, source, now.toISOString());
}

/** ADR 0448 決定1 / ADR 0382 決定4: 作業台で受けた commit が task に由来するのは、その task が分かれた後に書いた commit だけ。 */
function onWorkerBranch(db: Db, place: Place, commit: string): boolean {
  if (!resolvedCommit(place, commit, boardGit)) return false;
  return taskBranchesHolding(place.path, [commit], boardGit).some((branch) => {
    const task = getTask(db, taskIdOfBranch(branch));
    if (!task || task.assignee === HUMAN_ACTOR_ID) return false;
    const fork = branchCutShaOf(db, task.id);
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
): { untrusted: string[]; human: InstructionWrite[] } {
  const untrusted: string[] = [];
  const human: InstructionWrite[] = [];
  if (differing.length === 0) return { untrusted, human };
  const deadline = Date.now() + WORKER_TREE_GIT_TIMEOUT_MS;
  const workbenchGit = (repo: string, ...args: string[]) => workerRepoGitUntil(deadline, repo, ["--no-replace-objects", "--literal-pathspecs", ...args]);
  // ADR 0423 決定2〜4: 記録済みの tree は名前の場所から読み、候補の tree と候補を含む履歴は検証済みの写しから有界で読む。
  const readInput = (repo: string, ...args: string[]) => {
    try {
      return boardGit(repo, ...args);
    } catch (cause) {
      if ((cause as { status?: number }).status !== 128) throw cause;
      // ADR 0425 決定1: 同じ入力を検証済みの写しで読めれば検査を続け、名前の場所の損傷はその後の運ぶ段で直す。
      try {
        return workbenchGit(verified, ...args);
      } catch (fallback) {
        if ((fallback as { status?: number }).status === 128) throw cause;
        throw fallback;
      }
    }
  };
  const trees = [...new Set(inputs)].map((input) => instructionTreeAt(named.path, input, readInput));
  trees.push(instructionTreeAt(verified, tip, workbenchGit));
  const entries = instructionFileChanges(differing, { declared: named.instruction_paths, trees });
  if (entries.length === 0) return { untrusted, human };
  const history = instructionHistory(db, named.name, verified, workbenchGit);
  const trusted = trustRowAt(db, named.name, "intake");
  const humanWrote = (path: string, write: PathWrite): boolean => {
    const pending = [write];
    const seen = new Set<string>();
    for (const { commit, version, boardWriter } of pending) {
      if (boardWriter || seen.has(commit)) continue;
      seen.add(commit);
      if (inputs.some((input) => isAncestor({ path: verified }, commit, input, workbenchGit)) || onWorkerBranch(db, named, commit)) continue;
      const parents = history.parentsOf(commit);
      // ADR 0448 決定3 / ADR 0454 決定4: 作業台で運んだ版には、人間自身の変更と確かめられる運び元が要る。
      const contributors = parents.length > 1 ? parents.filter((parent) => history.version(parent, path) === version) : [];
      if (contributors.length === 0) return true;
      for (const parent of contributors) pending.push(history.lastWrite(path, parent));
    }
    return false;
  };
  for (const { path } of entries) {
    const write = history.lastWrite(path, tip);
    if (write.boardWriter === "board_revert" || trusted(write)) continue;
    if (humanWorkbench && humanWrote(path, write)) human.push({ path, commit: write.commit });
    else untrusted.push(path);
  }
  return { untrusted, human };
}

/** ADR 0448 決定1: 人間名義の書き込みが `from` から `to` へ運んだ指示の file の版のうち、`humanWrote` が人間の書いた commit とするものを、人間の
 *  書いた版として記録する。 */
function recordHumanInstructionChanges(db: Db, place: Place, from: string, to: string, source: string, now: Date, humanWrote: (write: PathWrite) => boolean): void {
  if (from === to) return;
  const base = boardGit(place.path, "merge-base", from, to);
  const { lastWrite } = instructionHistory(db, place.name, place.path);
  const written = changedInstructionFiles(place, diffTreeEntries(place.path, from, to, { mergeBase: true }), [base, to])
    .map(({ path }) => lastWrite(path, to))
    .filter((write) => !write.boardWriter && !isAncestor(place, write.commit, base, boardGit) && humanWrote(write));
  recordInstructionTrust(db, place.name, written, "human", source, now);
}

/** 人間担当の task のタスクブランチ(切った sha から今の値まで)の指示の file のうち、書き手が人間 —— その task 自身か人間担当の子孫 —— の版だけを
 *  人間の書いた版として記録する(完了と作業台の取り込みの後に)。agent の子孫が merge back・escalate・退避で運んだ版は記録しない。 */
export function recordHumanTaskInstructions(db: Db, place: Place, taskId: string, now: Date): void {
  const fork = branchCutShaOf(db, taskId);
  if (!fork) return;
  const task = getTask(db, taskId)!;
  const writerOf = writerRecords(db, place, task);
  const humanWrote = (write: PathWrite) => {
    const writer = writerOf(write);
    return writer.kind === "human" || (writer.kind === "task" && writer.id === taskId);
  };
  recordHumanInstructionChanges(db, place, fork, requiredRef(place.path, `refs/heads/task/${taskId}`, boardGit), taskId, now, humanWrote);
}

/** registry の agent 一覧から指示の保守役の名前(ADR 0448 決定3)。 */
export const maintainerNames = (agents: ReadonlyArray<{ name: string; instructionMaintainer?: true }>): ReadonlySet<string> =>
  new Set(agents.filter((agent) => agent.instructionMaintainer).map(({ name }) => name));

/** その task を走らせた agent —— 盤面の記録(最後の spawn)から引く。 */
const agentOf = (db: Db, task: Task): string => latestEventOfTask(db, task.id, "worker_spawned")?.actor_id ?? task.assignee ?? "";

/** 書き手を引く記録(ADR 0448 決定1): 盤面の戻す commit と、止めた task の根の木のブランチ(分かれた sha から tip まで)。spawn の線の base は
 *  祖先のブランチの commit も含むので、祖先と、祖先へ merge back した兄弟のブランチも引く —— 深い順に当て、merge back で上の段にも届いた commit は
 *  書いた段に帰する。どのブランチにも無い commit は止めた task に帰する。git の author 欄は読まない。 */
/** `agent` と `maintainers` は保守役の書き手を読む呼び手だけが渡す —— 渡さなければどの task の書き手も保守役でない。 */
function writerRecords(db: Db, place: Place, stopped: Task, agent = "", maintainers: ReadonlySet<string> = new Set()) {
  const depth = (task: Task): number => (task.parent_id === null ? 0 : 1 + depth(getTask(db, task.parent_id)!));
  const ids = db.prepare(`${subtreeSql("?")} SELECT id FROM subtree`).pluck().all(treeRootId(db, stopped.id)) as string[];
  // 木のブランチの読み(task ごとに git を撃つ)は、書き手を引く最初の呼び出しまで遅らせる
  let lineage: Array<{ task: Task; fork: string; tip: string; depth: number }> | undefined;
  const branches = () => (lineage ??= ids
    .map((id) => getTask(db, id)!)
    .flatMap((task) => {
      const fork = branchCutShaOf(db, task.id);
      const tip = fork && resolvedCommit(place, `refs/heads/task/${task.id}`, boardGit);
      return tip ? [{ task, fork, tip, depth: depth(task) }] : [];
    })
    .sort((a, b) => b.depth - a.depth));
  return ({ commit, boardWriter }: PathWrite): InstructionEntry["writer"] => {
    if (boardWriter) return { kind: boardWriter };
    const owner = branches().find(({ fork, tip }) => isAncestor(place, commit, tip, boardGit) && !isAncestor(place, commit, fork, boardGit))?.task;
    if (owner?.assignee === HUMAN_ACTOR_ID) return { kind: "human" };
    const id = owner?.id ?? stopped.id;
    return { kind: "task", id, maintainer: maintainers.has(owner ? agentOf(db, owner) : agent) };
  };
}

/** ADR 0498 決定2・6: `paths` のうち、`tip` で最後に書いた commit の書き手がその task 自身のもの —— 書き手は spawn の線と同じ読み(ADR 0448 決定1)。
 *  完了の門と門の無い解放が、task 自身の commit が作った壊れだけを書き手に返すのに使う(子の merge back・人間の commit は返さない)。 */
export function pathsWrittenByTask(db: Db, place: Place, task: Task, tip: string, paths: readonly string[]): string[] {
  if (paths.length === 0) return [];
  const writerOf = writerRecords(db, place, task);
  const { lastWrite } = instructionHistory(db, place.name, place.path);
  return paths.filter((path) => {
    const writer = writerOf(lastWrite(path, tip));
    return writer.kind === "task" && writer.id === task.id;
  });
}

/** 門が読んだ tip(比べる相手と `tip` の merge-base `base` から `tip` までの `delta`)。`merged` は `base` が合わせた始点(ADR 0561 決定2)のとき。 */
export interface JudgedTip {
  base: string;
  tip: string;
  delta: readonly TreeDeltaEntry[];
  merged?: MergedStart;
}

/** `against` と `tip` の merge-base から `tip` までの差分を名前の場所の記録で読む。完了時の判定(門と判じ直し)は task の差分の始点を
 *  `against` に渡す —— 始点が1つの commit なら `tip` の祖先なので merge-base は始点そのもの(ADR 0479 決定4)。合わせた始点(ADR 0561 決定2)は祖先でないので
 *  ここを通さない。spawn の線は保護ブランチ、着地は PR の base。 */
export function judgedTip(place: Place, against: string, tip: string): JudgedTip {
  return { base: boardGit(place.path, "merge-base", against, tip), tip, delta: treeDeltaEntries(place.path, against, tip) };
}

/** ①と spawn の線の判定(ADR 0448 決定1・4): `base` から `tip` までの差分の指示の file の entry と、そのうち信頼できないもの。当たりが無ければ
 *  registry を読まない(`maintainers` は当たりがあるときだけ呼ぶ)。`maintainer` は走らせる agent が指示の保守役か。保守役の門の記録は
 *  `maintainerRowsTrusted` のときだけ数える(①は数え、spawn の線は数えない —— 決定3 の持ち越しは門と取り込みだけ)。 */
export function judgeOwnInstructionChanges(
  db: Db,
  place: Place,
  task: Task,
  agent: string,
  { base, tip, delta, merged, replacementTree }: JudgedTip & { replacementTree?: string },
  maintainers: () => ReadonlySet<string>,
  maintainerRowsTrusted = true,
): { base: string; tip: string; merged?: MergedStart; hits: InstructionEntry[]; untrusted: InstructionEntry[]; maintainer: boolean } {
  const changed = changedInstructionFiles(place, delta, replacementTree ? [base, tip, replacementTree] : [base, tip]);
  if (changed.length === 0) return { base, tip, hits: [], untrusted: [], maintainer: false };
  const names = maintainers();
  const writerOf = writerRecords(db, place, task, agent, names);
  const { lastWrite } = instructionHistory(db, place.name, place.path);
  const hits = changed.map(({ path }): InstructionEntry => {
    const write = lastWrite(path, tip);
    const { commit, version } = write;
    let writer: InstructionEntry["writer"] | undefined;
    return {
      path, version, base: versionAt(place.path, base, path), commit,
      get author() { return boardGit(place.path, "show", "-s", "--no-show-signature", "--format=%an <%ae>", commit); },
      get writer() { return (writer ??= writerOf(write)); },
    };
  });
  const maintainer = names.has(agent);
  const trust = trustRowAt(db, place.name, maintainerRowsTrusted ? { taskId: task.id } : undefined);
  return { base, tip, merged, hits, maintainer, untrusted: untrustedInstructionEntries(hits, { maintainerSpawn: maintainer, trusted: (write) => trust(write) !== undefined }) };
}

/** spawn の線の判定(ADR 0448 決定1・4): task の tip と保護ブランチの tip の merge-base からの差分の指示の file を、spawn する `agent` にとって
 *  信頼できる書き手の版かで判じる。止まりは、止めた変更のどれかが task の分かれた sha に届いていれば祖先のブランチのもの(③)、
 *  そうでなければ task のブランチのもの(②)—— 両方なら③で、選択肢は少ない側(戻す対象が task のブランチに無い変更を含む)。 */
export function judgeSpawnLine(db: Db, place: WorkspaceConfig, checkout: string, task: Task, agent: string, maintainers: () => ReadonlySet<string>) {
  const tip = requiredRef(checkout, "HEAD^{commit}", boardGit);
  const namedTip = requiredRef(place.path, `refs/heads/task/${task.id}^{commit}`, boardGit);
  // ADR 0448 決定1: 承認と記録は、この pickup が開いた checkout に対するもの。
  if (tip !== namedTip) throw new Error(`task ${task.id} checkout is at ${tip}, but its recorded branch is at ${namedTip}`);
  const judged = judgeOwnInstructionChanges(db, place, task, agent, judgedTip(place, exactProtectedBranchRef(place), tip), maintainers, false);
  const fork = branchCutShaOf(db, task.id);
  const ancestral = judged.untrusted.some(({ commit }) => fork !== undefined && isAncestor(place, commit, fork, boardGit));
  const trusted = trustRowAt(db, place.name);
  const approvals = judged.hits.filter((hit) => !judged.untrusted.includes(hit)).flatMap(({ path, version, commit }): PassedApproval[] => {
    const row = trusted({ path, commit });
    return row ? [{ path, version, commit, ...row }] : [];
  });
  const raisedAt: InstructionStopSite = ancestral ? "spawn_line_ancestor" : "spawn_line_own_branch";
  return { ...judged, raisedAt, approvals };
}

/** ADR 0448 決定5: review には保守役の版も指示として渡さない。 */
export function reviewInstructionVersions(db: Db, place: WorkspaceConfig, task: Task, checkoutTip: string, canReplace: (path: string) => boolean): ReviewInstructionPlan {
  const { base, tip, delta } = judgedTip(place, exactProtectedBranchRef(place), checkoutTip);
  const versions: InstructionVersion[] = [];
  let pending = delta.filter(({ path }) => canReplace(path));
  let replacementTree: string | undefined;
  const maintainers = new Set<string>();
  while (pending.length > 0) {
    const { hits, untrusted } = judgeOwnInstructionChanges(db, place, task, "", { base, tip, delta: pending, replacementTree }, () => maintainers, false);
    if (untrusted.length === 0) break;
    versions.push(...lastTrustedVersions(db, place, { task_id: task.id, base, tip, entries: untrusted }));
    const judged = new Set(hits.map(({ path }) => path));
    pending = pending.filter(({ path }) => !judged.has(path));
    // ADR 0448 決定2・5: 戻した版が新しく辿る import の先も、実際に読ませる tree で確かめる。
    if (pending.length > 0) replacementTree = withBoardGit(place.path, (view) => writeTreeWithInstructionVersions(view, tip, versions));
  }
  return { tip, versions };
}

/** 中身が同じで path だけ変わった指示の file —— 消えた path の元の版が、足された path の版と同じ。 */
function movesOf(entries: readonly InstructionEntry[]): Array<{ from: InstructionEntry; to: InstructionEntry }> {
  const added = entries.filter((e) => e.base === null && e.version !== null);
  return entries.flatMap((gone) => {
    const to = gone.version === null && gone.base !== null ? added.find((e) => e.version === gone.base) : undefined;
    return to ? [{ from: gone, to }] : [];
  });
}

const DIFF_LIMIT = 20_000;
const dirOf = (path: string) => JSON.stringify(path.includes("/") ? `${path.slice(0, path.lastIndexOf("/"))}/` : "./");
const byWriter = ({ writer, commit, author }: InstructionEntry) =>
  `by ${writer.kind === "task" ? `task ${writer.id}` : writer.kind === "human" ? "a human" : "the board"} in commit ${commit} (git author ${JSON.stringify(author)})`;

/** 承認 question が見せる変更(path・書いた task・commit・差分と、移動)と、その記録。 */
function describeChanges(place: Place, { base, tip, merged, untrusted }: { base: string; tip: string; merged?: MergedStart; untrusted: InstructionEntry[] }): { text: string; record: PendingInstructionFiles } {
  const moves = movesOf(untrusted);
  const moved = new Set(moves.flatMap(({ from, to }) => [from.path, to.path]));
  // shortcut: 差分は文字数で切る —— 切れた question で判断できない例が出たら差分の読み口を足す
  const diff = boardGit(place.path, "diff", "--no-ext-diff", "--no-textconv", "--no-color", base, tip, "--", ...untrusted.map(({ path }) => path));
  const lines = [
    ...untrusted.filter(({ path }) => !moved.has(path)).map((e) => `- ${JSON.stringify(e.path)}: ${e.version === null ? "deleted" : "changed"} ${byWriter(e)}`),
    ...moves.map(({ from, to }) => `- moved (content unchanged): ${JSON.stringify(from.path)} -> ${JSON.stringify(to.path)}, from ${dirOf(from.path)} to ${dirOf(to.path)}, ${byWriter(to)}${from.commit === to.commit ? "" : `. Removal ${byWriter(from)}.`}`),
  ];
  return {
    text: `${lines.join("\n")}\n\n` + "```diff\n" + (diff.length > DIFF_LIMIT ? `${diff.slice(0, DIFF_LIMIT)}\n… (diff truncated)` : diff) + "\n```",
    record: {
      workspace: place.name,
      tip,
      base,
      ...(merged && { merged_base: merged.inputs }),
      entries: untrusted.map(({ path, version, commit }) => ({ path, version, commit })),
      moves: moves.map(({ from, to }) => ({ from: from.path, to: to.path })),
    },
  };
}

/** ④の判定(ADR 0448 決定4): 子が受け継ぐ系譜の `tip` に、保守役でない agent にとって信頼できない指示の file があるか。書き手の判定と信頼の記録は
 *  spawn の線と同じ読み口(ADR 0454 決定2)で、保守役の門の記録は数えない。当たりが無ければ registry を読まない。 */
export function judgeDecomposedLineage(db: Db, place: Place, task: Task, tip: string, maintainers: () => ReadonlySet<string>, defaultAgentName: string): UntrustedLineage | undefined {
  let names: ReadonlySet<string> = new Set();
  const judged = judgeOwnInstructionChanges(db, place, task, "", judgedTip(place, exactProtectedBranchRef(place), tip), () => (names = maintainers()), false);
  if (judged.untrusted.length === 0) return undefined;
  const { text, record } = describeChanges(place, judged);
  return {
    files: record,
    section:
      `Its checkout would start from ${tip}, which carries instruction files that no trusted writer wrote. Agents read these files as instructions, ` +
      `and only an instruction maintainer may change them.\n\n${text}\n\n` +
      '"approve" also accepts these versions in this workspace. "reject" returns the parent to planning, told which instruction maintainers it can assign instead.',
    stops: (assignee) => assignee !== HUMAN_ACTOR_ID && !names.has(assignee ?? defaultAgentName),
  };
}

/** ADR 0561 決定5: conflict した path の戻す先は片側の版なので、戻すともう片側の変更が消えることを言う。 */
function conflictedRevertText({ merged, untrusted }: { merged?: MergedStart; untrusted: readonly InstructionEntry[] }): string {
  const text = (side: StartConflict["side"], version: string, lost: string) => {
    const paths = (merged?.conflicts ?? []).filter((conflict) => conflict.side === side && untrusted.some(({ path }) => path === conflict.path)).map(({ path }) => JSON.stringify(path));
    return paths.length === 0 ? "" : `\n\nThe two sides of a merge on this branch both changed ${paths.join(", ")} and conflict. Where no trusted writer wrote a later version on the task branch, ` +
      `the board puts back ${version}, and the change that ${lost} made to these files is lost from the task branch.`;
  };
  return text("protected", "the protected branch's version", "the branch this task was cut from") +
    text("fork_source", "the version of the branch this task was cut from", "the other side");
}

/** 承認 question を止めた task の下に立て、task を承認待ちで止める(ADR 0448 決定4 / ADR 0002 の形)。①は完了の門、②③は spawn の線 ——
 *  ③は failure question と同じ held を持ち、rework は分解の判断ごとの abandon。呼び手の transaction の中で。 */
export function raiseInstructionStop(
  db: Db,
  task: Task,
  place: Place,
  judged: { base: string; tip: string; merged?: MergedStart; untrusted: InstructionEntry[] },
  raisedAt: InstructionStopSite,
  completionRecords: CompletedFields | undefined,
  now: Date,
): Task {
  const policy = INSTRUCTION_STOP_POLICY[raisedAt];
  const { tip } = judged;
  const { text, record } = describeChanges(place, judged);
  // ADR 0448 決定4: ③と移動を含む止まりには「戻して進める」を出さない(戻す対象が task のブランチに無い / 中途半端な状態を作る)
  const revertable = record.moves.length === 0 && policy.revertable;
  const options = revertable ? [...INSTRUCTION_APPROVAL_OPTIONS] : INSTRUCTION_APPROVAL_OPTIONS.filter((option) => option !== "revert and continue");
  const proceeds = policy.completes ? "completes the task" : "starts the task";
  const situation = raisedAt === "completion_gate"
    ? `Task ${task.id} "${task.title}" changed instruction files on its branch (tip ${tip}). Agents read these files as instructions, and only an ` +
      "instruction maintainer may change them, so the board stopped the task's completion until a human decides."
    : `Task ${task.id} "${task.title}" was about to start, but its checkout (tip ${tip}) carries instruction files that no trusted writer wrote, changed on ` +
      `${raisedAt === "spawn_line_own_branch" ? "its own branch (by an earlier session of it or a descendant's merge back)" : "an ancestor's branch"}. ` +
      "Agents read these files as instructions, and only an instruction maintainer may change them, so the board did not start the task until a human decides.";
  const rework = policy.reworkAbandons
    ? `"rework" abandons the decomposition decision this task rests on and returns its parent to planning, told which instruction maintainers it can ` +
      `assign instead; a comment you add is passed to the parent word for word. ${abandonConsequence(db, task, "rework")}`
    : '"rework" makes the board commit the last trusted versions back and runs the task again in a new session, told to reach its goal without ' +
      "changing or moving these files. A comment you add is passed to that session word for word.";
  const stop: InstructionStop = {
    raised_at: raisedAt,
    task_id: task.id,
    ...record,
    ...(completionRecords && { completion_records: completionRecords }),
  };
  return escalateTask(
    db,
    task,
    {
      context:
        `${situation}\n\n${text}\n\n` +
        `"approve" accepts these versions in this workspace and ${proceeds}. ` +
        (revertable ? `"revert and continue" makes the board commit the last trusted versions back onto the task branch and ${proceeds}. ` : "") +
        rework +
        conflictedRevertText(judged),
      questions: [{ title: `instruction files changed: ${task.title}`, options, recommendation: revertable ? "revert and continue" : "rework" }],
      question_kind: { kind: "instruction_approval", stop },
    },
    BOARD_ACTOR_ID,
    now,
    "board",
  );
}

/** ADR 0448 決定1・4: 戻す先 —— 系譜の中で最後に、誰にとっても信頼できる書き手が書いた版(task のブランチの commit を新しい順に)、無ければ分かれた
 *  時点の版(合わせた始点で conflict した path は片側の版、ADR 0561 決定5)。盤面の戻す commit はどの spawn も信頼するので、保守役にだけ信頼できる版(保守役の書き手・保守役の門の記録)には戻さない。 */
export function lastTrustedVersions(db: Db, place: Place, stop: Pick<InstructionStop, "task_id" | "base" | "merged_base" | "tip" | "entries">): InstructionVersion[] {
  // 合わせた始点はどの ref からも辿れない —— 記録した入力から同じものを作り直す
  const rebuilt = stop.merged_base && writeMergedStart(place.path, stop.merged_base);
  const base = rebuilt?.start ?? stop.base;
  const conflicts = rebuilt?.merged.conflicts ?? [];
  const trust = trustRowAt(db, place.name);
  const trusted = (write: InstructionWrite) => trust(write) !== undefined;
  const writerOf = writerRecords(db, place, getTask(db, stop.task_id)!);
  const { lastWrite } = instructionHistory(db, place.name, place.path);
  const fellBack = new Set<string>();
  const versions = stop.entries.map(({ path }): InstructionVersion => {
    const pending = [stop.tip];
    const seen = new Set<string>();
    while (pending.length > 0) {
      const tip = pending.pop()!;
      if (seen.has(tip) || isAncestor(place, tip, base, boardGit)) continue;
      seen.add(tip);
      const write = lastWrite(path, tip);
      if (!isAncestor(place, write.commit, base, boardGit)) {
        const candidate = { ...write, get writer() { return writerOf(write); } };
        if (untrustedInstructionEntries([candidate], { maintainerSpawn: false, trusted }).length === 0) {
          return { path, version: write.version };
        }
      }
      pending.push(...write.previous.slice().reverse());
    }
    fellBack.add(path);
    const conflict = conflicts.find((conflict) => conflict.path === path);
    return { path, version: conflict ? conflict.version : versionAt(place.path, base, path) };
  });
  const origins = conflicts.filter(({ path, renamedTo }) => renamedTo !== undefined && fellBack.has(renamedTo) && !stop.entries.some((entry) => entry.path === path));
  return [...versions, ...origins.map(({ path, version }) => ({ path, version }))];
}

/** 「rework」の文の共通の形(ADR 0448 決定4): 盤面の文 → path の列 → 理由と目的の言い直し → 人間の comment の逐語。 */
function reworkText(stop: Pick<InstructionStop, "entries" | "moves">, lead: string, tail: string, comment: string | undefined): string {
  const paths = [...new Set([...stop.entries.map(({ path }) => path), ...stop.moves.flatMap(({ from, to }) => [from, to])])];
  const text =
    `${lead}:\n${paths.map((path) => `- ${JSON.stringify(path)}`).join("\n")}\n\n` +
    "These are instruction files: agents read them as instructions, and only an instruction maintainer may change them. Reach the task's goal " +
    `without changing, moving or deleting these paths; ${tail}`;
  return comment === undefined ? text : `${text}\n\n${comment}`;
}

/** 「rework」で次の session に注入する盤面の文(①②)。 */
const REWORK_ESCALATE = "if changing one is truly needed, escalate.";
const REWORK_REASSIGN = "if changing one is truly needed, assign that work to an instruction maintainer, or escalate.";
const REWORK_HANDOFF = "if changing one is necessary to resolve the conflict, use `hand_conflict_to_human` with your analysis.";

export function instructionReworkText(stop: InstructionStop, comment: string | undefined): string {
  return reworkText(
    stop,
    'A human answered "rework" to the board\'s question about instruction files on your task branch. The board committed the last trusted versions of these paths back onto your task branch',
    REWORK_ESCALATE,
    comment,
  );
}

/** ③の「rework」で親の次の session に注入する盤面の文。割り当て直せる保守役(`maintainers`)を名前で並べる。 */
export function instructionReassignText(stop: InstructionStop, stopped: Pick<Task, "id" | "title">, maintainers: string, comment: string | undefined): string {
  return reworkText(
    stop,
    `A human answered "rework" to the board's question about instruction files that your child task ${stopped.id} "${stopped.title}" would have read. ` +
      "They were changed on an ancestor's branch and no trusted writer wrote them, so the board abandoned that decomposition decision and returned you to planning",
    `${REWORK_REASSIGN}\n${maintainers}`,
    comment,
  );
}

/** ④の「reject」で分解した親の次の session に注入する盤面の文(ADR 0448 決定4)。 */
export function instructionRejectedChildText(files: PendingInstructionFiles, childTitle: string, maintainers: string, comment: string | undefined): string {
  return reworkText(
    files,
    `A human answered "reject", so the board did not register the child "${childTitle}" and returned you to planning. That child would have read these ` +
      "instruction files from the branch it would start from, and no trusted writer wrote them",
    `${REWORK_REASSIGN}\n${maintainers}`,
    comment,
  );
}

/** ADR 0482 決定11: older rework records still name the ordinary exit. Rewrite the board paragraph and preserve the human's comment. */
export function resolverInstructionReworkText(text: string): string {
  const paragraphs = text.split("\n\n");
  if (!paragraphs[1]?.startsWith("These are instruction files:")) return text;
  paragraphs[1] = paragraphs[1].replace(REWORK_ESCALATE, REWORK_HANDOFF).replace(REWORK_REASSIGN, REWORK_HANDOFF);
  return paragraphs.join("\n\n");
}

/** ADR 0454 決定3: 同じ版を運ぶ stop は、その entry がすべて信頼され、後始末が済んでから通せる。 */
function* readyApprovedInstructionStops(db: Db, { workspace, taskId }: { workspace?: string; taskId?: string }) {
  const ids = db.prepare(
    `SELECT id FROM tasks WHERE type = 'question' AND status = 'todo' AND question_instruction_stop IS NOT NULL
      AND (@taskId IS NULL OR parent_id = @taskId)
      AND (@workspace IS NULL OR json_extract(question_instruction_stop, '$.workspace') = @workspace) ORDER BY rowid`,
  ).pluck().all({ workspace: workspace ?? null, taskId: taskId ?? null }) as string[];
  for (const id of ids) {
    const question = getTask(db, id)!;
    const stop = question.question_instruction_stop!;
    if (!stoppedSessionEnded(db, stop.task_id)) continue;
    const trusted = trustRowAt(db, stop.workspace, INSTRUCTION_STOP_POLICY[stop.raised_at].maintainerRowsTrusted ? { taskId: stop.task_id } : undefined);
    const rows = stop.entries.map(trusted);
    if (!rows.every(Boolean)) continue;
    const approval = rows.find((row) => row?.kind === "approved");
    if (approval) yield { question, stop, approval: approval.source_id };
  }
}

export function* settledInstructionStops(db: Db, place: Place, approved: readonly InstructionWrite[]) {
  for (const { question, stop } of readyApprovedInstructionStops(db, { workspace: place.name })) {
    if (!stop.entries.some(({ path, commit }) => approved.some((entry) => entry.path === path && entry.commit === commit))) continue;
    // ADR 0448 決定4: 先に通した stop の merge back が、次に通す stop の tip を動かしうる。
    const tip = tryRead("approvedStopTip", () => resolvedCommit(place, `refs/heads/task/${stop.task_id}`, boardGit));
    if (!tip.ok) console.error(`[instruction-stop] could not read task/${stop.task_id}; its question ${question.id} stays open:`, tip.reason);
    else if (tip.value) yield { question, stop, tip: tip.value };
  }
}

/** ④の版がどれも信頼の記録にあるか。子の spawn の線と同じく、保守役の門の記録は数えない(ADR 0448 決定3)。 */
export function pendingInstructionsTrusted(db: Db, { workspace, entries }: PendingInstructionFiles): boolean {
  const trusted = trustRowAt(db, workspace);
  return entries.every((entry) => trusted(entry) !== undefined);
}

/** ADR 0448 決定1・4 / ADR 0454 決定3: 中断した伝播は承認の記録から拾い、今の tip は次の pickup・完了の門で検査する。 */
export function requeueApprovedInstructionStops(db: Db, now: Date, taskId?: string): void {
  for (const { question, stop, approval } of readyApprovedInstructionStops(db, { taskId })) {
    const payload = INSTRUCTION_STOP_POLICY[stop.raised_at].completes
      ? { kind: "instruction_stop_settled", reason: "superseded", question_id: null } as const
      : { kind: "instruction_stop_settled", reason: "approved", question_id: approval } as const;
    settleQuestionAsObserved(db, question.id, payload, now);
  }
}

/** ADR 0483 決定1: この session の完了を門が①で止めていれば、その止まりの tip —— 最後の pickup の後の完了の報告と、その後にこの task に
 *  立った完了の門の承認 question で見分ける。question が閉じていても見る —— 後始末の終わりに盤面が superseded で閉じた後でも、Quarantine の
 *  受理がやり直す解放は門の tip だけを残す。完了したかは呼び手が status で分ける。 */
export function sessionCompletionStopTip(db: Db, taskId: string): string | undefined {
  const pickup = latestEventOfTask(db, taskId, "task_picked_up");
  const reported = latestEventOfTask(db, taskId, "completion_reported");
  if (!pickup || !reported || reported.id < pickup.id) return undefined;
  for (const event of listEvents(db, taskId)) {
    if (event.id < reported.id || event.payload.kind !== "task_escalated") continue;
    const stop = getTask(db, event.payload.question_id)?.question_instruction_stop;
    if (stop?.raised_at === "completion_gate") return stop.tip;
  }
  return undefined;
}

/** ADR 0448 決定4: 止めた task の後始末(session の解放)が済んでいるか —— 答えはそれまで待たせ、解放が残した tip に当てる(#4203)。 */
export function stoppedSessionEnded(db: Db, taskId: string): boolean {
  return db.prepare("SELECT teardown_started_at FROM tasks WHERE id = ?").pluck().get(taskId) === null;
}
