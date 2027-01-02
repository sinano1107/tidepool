import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { currentIngestLimit, showAmount } from "./allotments.js";
import { FAILURE_FAMILY, type FailureFamily } from "./failure-family.js";
import type { InstructionTree, InstructionVersion, ReviewInstructionPlan } from "./instruction-files.js";
import { removeTree } from "./remove-tree.js";
import { QUIETLY, settleFailure, tryRead } from "./unattended-failure.js";
import { type AreaAmounts, exhaustedIn } from "./worker-area.js";
import { WORKER_TREE_GIT_TIMEOUT_MS, WorkerTreeGitTimeoutError } from "./worker-tree-git-timeout.js";

/** The board's own git identity: the author on the tree rule's WIP commits
 *  (the task checkout release) and on the registry commits the WebUI flows make (issue #57,
 *  workspace-create.ts) — one authorship for everything tidepool itself
 *  commits. The email is the GitHub App bot's noreply (ADR 0093 決定9): the
 *  board's mechanical execution shows up under the same `tidepool-board[bot]` the
 *  board's GitHub operations do, extending the "board acts as Tidepool, not as
 *  a person" line (quarantine/watchdog questions already register under this
 *  name) onto git author.
 *
 *  ADR 0071: env 注入であってフラグではない — worker セッションが立てる ambient
 *  な `GIT_*` に負けないため。 */
export const TIDEPOOL_BOT_NOREPLY_EMAIL =
  // 公式 App の bot noreply(公開値、`gh api 'users/tidepool-board%5Bbot%5D' --jq .id`)。
  // fork が自分の App で動かすときは env で差し替える(ADR 0093 決定9)。
  process.env.TIDEPOOL_GITHUB_BOT_EMAIL ?? "319381852+tidepool-board[bot]@users.noreply.github.com";
const TIDEPOOL_GIT_IDENTITY_ENV = {
  GIT_AUTHOR_NAME: "tidepool",
  GIT_AUTHOR_EMAIL: TIDEPOOL_BOT_NOREPLY_EMAIL,
  GIT_COMMITTER_NAME: "tidepool",
  GIT_COMMITTER_EMAIL: TIDEPOOL_BOT_NOREPLY_EMAIL,
} as const;

/** The board's plain (unauthenticated) git runner. stderr captured, not inherited: git narrates checkouts on stderr and the
 *  board's console is not the place for it. */
export function git(cwd: string, ...args: string[]): string {
  return run(cwd, args).toString().trim();
}

/** git の述語系コマンド `ask` の答え。git は「答えが no」も非零で返すので、答え(1)と**道具の失敗**(128 等)を終了コードで分ける ——
 *  後者を no と読み替えると、壊れた checkout が「コンフリクト」という嘘の理由で人間に届く。 */
export function gitAnswers(ask: () => unknown): boolean {
  try {
    ask();
    return true;
  } catch (err) {
    if ((err as { status?: number } | null)?.status !== 1) throw err;
    return false;
  }
}

/** sha(か完全な名前の ref)がその場所で commit に引ければ sha、引けなければ undefined。「引けない」は git の exit 1 だけで、他の失敗は投げる
 *  (ADR 0242 決定3)。ref は、引けないと答える前に読めない ref が無いことを確かめる(ADR 0526 決定2・3)—— sha には掛けない。 */
export function resolvedCommit(place: { path: string }, rev: string, readGit = git): string | undefined {
  let commit: string | undefined;
  const resolves = () => gitAnswers(() => (commit = readGit(place.path, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`)));
  if (!rev.startsWith("refs/")) resolves();
  else if (!readingRefs(place.path, rev, resolves)) refsOrAbsent(place.path, [rev]);
  return commit;
}

/** The object at exactly `ref`, failing like `requiredRef`. `show-ref --verify`, because even a qualified ref can fall back to a tag of the same
 *  spelling when the exact ref is missing; this throws instead. */
export const exactRefSha = (repo: string, ref: string, readGit = git): string => namingUnreadableRef(repo, ref, () => readGit(repo, "show-ref", "--verify", "--hash", "--", ref));

/** ADR 0373 決定4: 盤面が sha を持ち続ける ref の名前。 */
export const keepAroundRef = (sha: string): string => `refs/keep-around/${sha}`;

/** ref の短い名前(`refs/heads/x` → `x`、`refs/remotes/origin/x` → `origin/x`)。 */
export const shortRef = (ref: string) => ref.replace(/^refs\/(heads|remotes)\//, "");

/** `ancestor` が `descendant` に含まれているか = ff で運べるか。 */
export const isAncestor = (repo: { path: string }, ancestor: string, descendant: string, readGit = git): boolean =>
  gitAnswers(() => readGit(repo.path, "merge-base", "--is-ancestor", ancestor, descendant));

/** ADR 0373 決定4 / ADR 0382 決定2: `refs/stash` の今の値と reflog の各件の sha(新しい順)—— 1件ずつ `rev-parse` して object を開かない
 *  (`log -g` / `reflog show` は開けない件を黙って落とす、#3752)。reflog の件の数を越えたと git が言うまで回し、ほかの失敗は投げる。
 *  ref も reflog も無ければ空、reflog が無ければ(update-ref で作った)今の値だけ —— そのとき `@{0}` が落ちるのを読めなさと取り違えない。
 *  並べるか投げるかのどちらかで、git が件を落とした短い並びは返さない(#3826)。ADR 0357 決定1: `bounded` は worker の bytes(作業台)の
 *  読みを `workerRepoGit` と同じ1つの上限で撃つ。
 *  shortcut: 1件ごとに git を1度起こす —— stash が数百件に積まれて遅くなれば reflog を1度で読む口に替える。 */
export function stashEntries(cwd: string, bounded = false): string[] {
  const readGit = (...args: string[]) => gitListing(cwd, args, bounded);
  const log = resolve(cwd, readGit("rev-parse", "--git-path", "logs/refs/stash"));
  // file の読みの失敗(権限、途中の stash drop で消えた file)も、git の読みの失敗と同じく読めない並び
  const onLog = <T>(read: () => T): T => {
    try {
      return read();
    } catch (cause) {
      throw new UnreadableRefError(`the reflog of refs/stash at ${log} cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
  };
  const logStat = onLog(() => lstatSync(log, { throwIfNoEntry: false }));
  // #3826: FIFO などは開けば読みが止まり、git は「reflog が無い」と答える —— git にも盤面にも開かせずに投げる
  if (logStat && !logStat.isFile()) throw new UnreadableRefError(`the reflog of refs/stash at ${log} is not a regular file`);
  const hasLogFile = logStat !== undefined;
  let top = "";
  const hasRef = gitAnswers(() => (top = readGit("rev-parse", "--verify", "--quiet", "refs/stash")));
  const hasLog = gitAnswers(() => readGit("reflog", "exists", "refs/stash"));
  // stash の pop・drop・clear は最後の件で ref と reflog を一緒に消す —— reflog だけ残るのは壊れた ref(#3826)
  if (!hasRef && (hasLogFile || hasLog)) throw new UnreadableRefError(`refs/stash is absent but its reflog remains at ${log}`);
  if (!hasRef) return [];
  if (!hasLog && hasLogFile) throw new UnreadableRefError(`git reads no reflog of refs/stash, but ${log} is there`);
  if (!hasLog) return [top];
  const entries: string[] = [];
  for (let n = 0; ; n++) {
    try {
      entries.push(readGit("rev-parse", "--verify", `refs/stash@{${n}}`));
    } catch (err) {
      // 空の reflog と読めない reflog を git は同じ「is empty」で言うので、それは件の数の終わりに数えない
      const count = /^fatal: log for '.*' only has (\d+) entries$/m.exec(String((err as { stderr?: unknown }).stderr ?? ""))?.[1];
      if (count === undefined) throw err;
      // #3826: git は壊れた行を飛ばして件の数を少なく言う(一番古い行なら警告も無い)—— 警告の文でなく file の行の数と比べる
      // reflog が在るのに file が無いのは reftable —— 行の数は取れない
      if (hasLogFile) {
        const lineCount = onLog(() => readFileSync(log, "utf8").split("\n").filter(Boolean).length);
        if (lineCount !== Number(count)) throw new UnreadableRefError(`the reflog of refs/stash at ${log} has ${lineCount} lines but git reads ${count} entries`);
      }
      // 一番古い件の old 値が 0 でなければ(`--rewrite` なしの delete や expire の後)、git は `@{件の数}` にその old 値を返す
      return [...new Set([top, ...entries.slice(0, Number(count))])];
    }
  }
}

/** ADR 0427 決定1 / ADR 0526 決定1: git が ref(か reflog の件)を読めなかった —— 答えは「無い」でなく「分からない」(#3826)。どの場所が壊れたかは段の
 *  帰責が決める。`GitToolError` の子にはしない —— 終了コードを読むためにその型で濾す手は、これを受けない。 */
export class UnreadableRefError extends Error {
  static readonly [FAILURE_FAMILY]: FailureFamily = "gitTool";
}

/** ADR 0378 決定4: read the configured origin before applying insteadOf. A missing `cwd` names `verb`, the call the read is for. */
export function readOriginConfig(cwd: string, verb: string): string | undefined {
  return readConfig((args) => run(cwd, args, undefined, undefined, undefined, undefined, verb), ["remote.origin.url"]);
}

function readConfig(readGit: (args: string[]) => Buffer, args: string[]): string | undefined {
  try {
    return readGit(["config", "--null", ...args]).toString().slice(0, -1);
  } catch (err) {
    if ((err as { status?: number }).status === 1) return undefined;
    throw err;
  }
}

const CHECKOUT_ORIGIN_TIMEOUT_MS = 2_000;

/** A readable checkout without the remote (origin by default) returns undefined. An unreadable checkout returns null. It keeps its own catch, because
 *  a transaction may run it after its first write; `FAILED_READS.checkoutRemote` says what it counts. */
export function readCheckoutRemote(cwd: string, selection: "first" | "last" = "last", name = "origin"): string | undefined | null {
  // Git can block opening a config include, so both reads share a deadline.
  const deadline = Date.now() + CHECKOUT_ORIGIN_TIMEOUT_MS;
  const readGit = (args: string[]) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("reading the checkout's origin timed out");
    return run(cwd, args, undefined, undefined, remaining, CHECKOUT_ORIGIN_TIMEOUT_MS);
  };
  try {
    const repo = readGit(["rev-parse", "--show-prefix", "--path-format=absolute", "--git-common-dir"]).toString();
    if (!repo.startsWith("\n")) return null;
    // Git treats a dangling config symlink like absent configuration.
    if (!statSync(join(repo.slice(1, -1), "config")).isFile()) return null;
    const remote = readConfig(readGit, ["--get-regexp", `^remote\\.${name}\\.[^.]+$`]);
    if (remote === undefined) return undefined;
    // Pickup compares the fetch URL, the first one Git fetches from. "last" is the value the board's network calls read.
    const urlKey = `remote.${name}.url`;
    const origin = selection === "first"
      ? remote.split("\0").find((entry) => entry === urlKey || entry.startsWith(`${urlKey}\n`))?.slice(urlKey.length + 1)
      : readConfig(readGit, [urlKey]);
    return origin?.trim() ? origin : null;
  } catch {
    return null;
  }
}

/** ADR 0369 決定7: confirm what the recorded objects contain without local history overrides. */
export function gitWithoutHistoryOverrides(cwd: string, ...args: string[]): string {
  return gitTextWithoutHistoryOverrides(cwd, ...args).trim();
}

/** ADR 0369 決定7 / ADR 0326 決定4: read recorded objects without history overrides and preserve their text's whitespace. */
export function gitTextWithoutHistoryOverrides(cwd: string, ...args: string[]): string {
  return runWithoutHistoryOverrides(run, cwd, args).toString();
}

function runWithoutHistoryOverrides(runner: Runner, cwd: string, args: string[], input?: string): Buffer {
  return runner(cwd, ["--no-replace-objects", ...args], { GIT_GRAFT_FILE: "/dev/null" }, input);
}

/** `cat-file --batch` の出力(`<sha> blob <size>\n<content>\n` の繰り返し)を、渡した blob の順の本文に切る。本文は文字数でなく
 *  byte 数で切る(マルチバイトの本文では両者がずれる)。git は無い object を `<sha> missing` と言って exit 0 で終わるので、出力の形が
 *  合わなければその blob を(`path` があれば path も)名指し、git の道具の失敗として投げる(ADR 0526 決定1)。blob が0件なら出力を見ない(空の入力にも git は ` missing` の1行を返す)。 */
export function splitCatFileBatch(out: Buffer, blobs: readonly { sha: string; path?: string }[]): string[] {
  const texts: string[] = [];
  let offset = 0;
  for (const [index, { sha, path }] of blobs.entries()) {
    const unreadable = (why: string) => new GitToolError(`cannot read ${path === undefined ? `blob ${sha}` : `${path} (blob ${sha})`}: ${why}`);
    const headerEnd = out.indexOf(0x0a, offset);
    const header = out.toString("utf8", offset, headerEnd).match(/^([0-9a-f]+) blob (\d+)$/);
    if (header?.[1] !== sha) throw unreadable("git did not answer with its header, so the object is missing or broken");
    const end = headerEnd + 1 + Number(header[2]);
    // 出力の末尾を越えた切り出しもここで落ちる(`out[end]` が undefined)
    if (out[end] !== 0x0a) throw unreadable("its content does not have the length its header says");
    texts.push(out.toString("utf8", headerEnd + 1, end));
    offset = end + 1;
    if (index === blobs.length - 1 && offset !== out.length) throw unreadable("git answered more than its content");
  }
  return texts;
}

/** ADR 0369 決定7: 記録の object の本文を、history の上書きを読まずに1回の `cat-file --batch` で読む。 */
export function objectTextsWithoutHistoryOverrides(cwd: string, shas: readonly string[]): string[] {
  if (shas.length === 0) return [];
  return splitCatFileBatch(runWithoutHistoryOverrides(run, cwd, ["cat-file", "--batch"], `${shas.join("\n")}\n`), shas.map((sha) => ({ sha })));
}

/** Machine-readable working-tree status, including every untracked file regardless of Git config. */
export function gitStatus(cwd: string): string {
  return git(cwd, "status", "--porcelain", "--untracked-files=all");
}

type View = (args: string[], overrides?: NodeJS.ProcessEnv, input?: string) => string;
/** view の git の出力を byte のまま —— UTF-8 でない path を文字列に読むと別の名前になる。 */
type RawView = (args: string[]) => Buffer;
type Runner = (cwd: string, args: string[], env?: NodeJS.ProcessEnv, input?: string) => Buffer;

/** ADR 0356 決定3: borrow the checkout's objects while keeping its config, index, and ignore metadata out of the board's view.
 *  `objectsFrom` is the repo whose objects the view reads and writes — a task checkout's view uses the board-owned verified copy of the
 *  worker's tip (ADR 0412 決定1).
 *  This is the unbounded view for the board's own side, including the Interview room (ADR 0356 決定1).
 *  Worker status and staging use bounded Git (ADR 0357 決定1). */
export function withBoardGit<T>(cwd: string, use: (view: View, gitDir: string) => T, objectsFrom = cwd): T {
  return viewWith(run, cwd, use, objectsFrom);
}

/** `repo` の objects を借りる隔離 view で `merge-tree` を撃ち(`args` は git の引数)、出力と clean だったか(終了 1 は conflict の答え)を返す。
 *  `refs` は view に先に置く ref —— 印のラベルにその名前を出すため。 */
export function runMergeTree(repo: string, args: string[], refs: Record<string, string> = {}): { clean: boolean; listed: string } {
  try {
    // ADR 0356 決定5: merge-tree can run a repository's custom merge driver even though it leaves the worktree alone.
    return {
      clean: true,
      listed: withBoardGit(repo, (view, gitDir) => {
        // pickup・登録・作業台は shallow な名前の場所を拒む(ADR 0411 決定5)。収束の merge back(session の途中で shallow になった名前の場所)と
        // 追いつき(`catchUpTaskBranch`)はまだ届く(#3788)—— 隔離 view に shallow の境界を引き継ぐ
        const shallow = git(repo, "rev-parse", "--path-format=absolute", "--git-path", "shallow");
        if (existsSync(shallow)) writeFileSync(join(gitDir, "shallow"), readFileSync(shallow));
        for (const [ref, value] of Object.entries(refs)) view(["update-ref", ref, value]);
        return view(args);
      }),
    };
  } catch (err) {
    if ((err as { status?: number } | null)?.status !== 1) throw err;
    return { clean: false, listed: String((err as { stdout?: unknown }).stdout ?? "") };
  }
}

/** ADR 0433 決定3: how a caller types what a step on the board's copy of the worker's tip threw —— only the release does; the gates and the
 *  workbench take it as thrown. */
export type CopyStep = <T>(step: () => T) => T;
export const asThrown: CopyStep = (step) => step();

/** ADR 0357 決定1: the board's view over a worker's tree runs every call through the bounded runner. */
function withWorkerTreeGit<T>(cwd: string, use: (view: View, gitDir: string) => T, objectsFrom = cwd, deadline?: number): T {
  return viewWith((dir, args, env, input) => runOnWorkerTree(dir, args, env, input, deadline), cwd, use, objectsFrom);
}

function viewWith<T>(runner: Runner, cwd: string, use: (view: View, gitDir: string, raw: RawView) => T, objectsFrom: string, mode: "view" | "stage" = "view", onCopy: CopyStep = asThrown): T {
  const stage = mode === "stage";
  const format = onCopy(() => git(objectsFrom, "rev-parse", "--show-object-format"));
  const objects = onCopy(() => git(objectsFrom, "rev-parse", "--path-format=absolute", "--git-path", "objects"));
  // ADR 0412 決定2(#3814): stage は worker の worktree と盤面の写しだけを読む —— 写しが名前の場所を借りていれば盤面の不変条件の破れで、型を付けない
  if (stage && existsSync(join(objects, "info", "alternates"))) {
    throw new Error(`the board cannot stage ${cwd}: the repo it stages over (${objectsFrom}) borrows other objects through objects/info/alternates`);
  }
  const makeDirectory = () => mkdtempSync(join(tmpdir(), "tidepool-git-view-"));
  const dir = stage ? stagingHostStep(makeDirectory) : makeDirectory();
  try {
    const init = () => {
      git(dir, "init", "--bare", "--quiet", "--template=", `--object-format=${format}`);
      if (stage) writeFileSync(join(dir, "objects", "info", "alternates"), `${objects}\n`);
    };
    if (stage) stagingHostStep(init);
    else init();
    const env = { GIT_DIR: dir, GIT_WORK_TREE: resolve(cwd), GIT_INDEX_FILE: join(dir, "index"), ...(!stage && { GIT_OBJECT_DIRECTORY: objects }) };
    return use((args, overrides, input) => runner(dir, args, { ...env, ...overrides }, input).toString(), dir, (args) => runner(dir, args, env));
  } finally {
    removeTree(dir);
  }
}

/** `commit` の tree を `@import` を辿る版として読む(ADR 0448 決定2)。`read` は呼び手の側の読み(記録か worker の写し)。 */
export function instructionTreeAt(repo: string, commit: string, read: (repo: string, ...args: string[]) => string): InstructionTree {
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

/** 指示の file を読む場所(ADR 0448 決定2): 名前と在り処と、workspace が宣言する指示の path。 */
export type InstructionPlace = { name: string; path: string; instruction_paths?: string[] };

/** ADR 0360 決定1 / ADR 0369 決定7: 記録の読みでは履歴の差し替えを通さず、path を字義どおりに読む。 */
export const boardGit = (repo: string, ...args: string[]): string => gitWithoutHistoryOverrides(repo, "--literal-pathspecs", ...args);

/** 記録の tree のちょうどその path の entry。無ければ undefined —— `.` や `a/..` の綴りは別の entry に当たるので数えない。 */
export function entryAt(repo: string, commit: string, path: string, read = boardGit): { mode: string; type: string; sha: string } | undefined {
  const line = read(repo, "ls-tree", "-z", commit, "--", path).split("\0")[0];
  if (!line || line.slice(line.indexOf("\t") + 1) !== path) return undefined;
  const [mode, type, sha] = line.split("\t")[0]!.split(" ");
  return { mode: mode!, type: type!, sha: sha! };
}

/** path の版 —— mode と blob(`<mode> <sha>`)。無い path と tree の entry(dir)は null —— 戻すときは消す。 */
export function versionAt(repo: string, commit: string, path: string, read = boardGit): string | null {
  const entry = entryAt(repo, commit, path, read);
  return !entry || entry.type === "tree" ? null : `${entry.mode} ${entry.sha}`;
}

export type SparsePolicy = { pattern: string; cone: boolean };

function sparseOptions(gitDir: string, sparse: SparsePolicy | undefined): string[] {
  if (!sparse) return [];
  mkdirSync(join(gitDir, "info"));
  writeFileSync(join(gitDir, "info", "sparse-checkout"), sparse.pattern);
  return ["-c", "core.sparseCheckout=true", "-c", `core.sparseCheckoutCone=${sparse.cone}`];
}

/** ADR 0356 決定5: apply Git's normal overwrite checks using the real index, with no configured smudge filters. */
export function boardReadTree(cwd: string, from: string, to: string, sparse?: SparsePolicy): void {
  const index = git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index");
  withBoardGit(cwd, (view, dir) => {
    // The index survives this view, so it cannot refer to a new sharedindex in the temporary gitdir.
    view(["-c", "core.splitIndex=false", ...sparseOptions(dir, sparse), "read-tree", "-u", "-m", from, to], { GIT_INDEX_FILE: index });
  });
}

/** ADR 0448 決定4・5: `--replace` lets the replacement cross file/directory boundaries. */
export function writeTreeWithInstructionVersions(view: View, tip: string, versions: readonly InstructionVersion[]): string {
  view(["read-tree", tip]);
  for (const { path, version } of versions) {
    if (version) view(["update-index", "--add", "--replace", "--cacheinfo", `${version.replace(" ", ",")},${path}`]);
    else view(["update-index", "--force-remove", "--", path]);
  }
  return view(["write-tree"]).trim();
}

/** One worktree path can physically cover another, including on a case-insensitive volume. */
export const worktreePathsOverlap = (left: string, right: string): boolean => overlapsAnyOf([right])(left);

/** `worktreePathsOverlap` against every path in `paths`, which are normalized once: a path overlaps when it, or one of its directories, is one of
 *  `paths`, or it is a directory of one of them. */
export function overlapsAnyOf(paths: readonly string[]): (path: string) => boolean {
  const normalize = (path: string) => path.normalize().toLowerCase();
  const directoriesOf = (path: string) => path.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));
  const exact = new Set(paths.map(normalize));
  const directories = new Set([...exact].flatMap(directoriesOf));
  return (path) => {
    const normalized = normalize(path);
    return exact.has(normalized) || directories.has(normalized) || directoriesOf(normalized).some((directory) => exact.has(directory));
  };
}

/** ADR 0448 決定5: swap worktree entries to the replacement using a board-owned index. Release compares review checkouts with the
 *  replacement tree (ADR 0463 決定2). Only another spawn in the same checkout reverses a withheld-section write (ADR 0493 決定4). */
export function applyInstructionReplacement(cwd: string, objectsFrom: string, { tip, versions }: ReviewInstructionPlan, direction: "apply" | "restore" = "apply"): string {
  return withWorkerTreeGit(cwd, (view) => {
    const replacement = writeTreeWithInstructionVersions(view, tip, versions);
    const [from, to] = direction === "restore" ? [replacement, tip] : [tip, replacement];
    const treePaths = (filter: string) =>
      view(["diff-tree", "--no-renames", "--no-commit-id", "-r", "--name-only", "-z", `--diff-filter=${filter}`, from, to]).split("\0").filter(Boolean);
    const removed = treePaths("D");
    const written = treePaths("d");
    // Remove the outgoing spelling before writing its replacement on a case-insensitive checkout.
    if (removed.length > 0) {
      const nullTree = view(["mktree"], undefined, "").trim();
      view(["read-tree", from]);
      reviewWorktreeStep(cwd, () => view(["--literal-pathspecs", "restore", `--source=${nullTree}`, "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"], undefined, `${removed.join("\0")}\0`));
    }
    if (written.length > 0) {
      view(["read-tree", to]);
      reviewWorktreeStep(cwd, () => view(["checkout-index", "--force", "-z", "--stdin"], undefined, `${written.join("\0")}\0`));
    }
    return replacement;
  }, objectsFrom);
}

/** ADR 0493 決定4: the worker's own git neither shows nor restores the board's rewrite — measured on git 2.47: with the bit, `status` is
 *  clean, `checkout -- <path>` / `restore` / `stash` / `reset --hard` leave the file and `add` refuses it. Under a sparse checkout the
 *  path must also sit outside the patterns (`reset --hard` reapplies them), and `sparse-checkout set` clears the bit, so it is marked after. */
export function markSkipWorktree(cwd: string, paths: readonly string[], action: "mark" | "clear" = "mark"): string[] {
  if (paths.length === 0) return [];
  // ADR 0448 決定5: a trusted file restored in a review may be absent from its index.
  const tracked = new Set(gitTextWithoutHistoryOverrides(cwd, "--literal-pathspecs", "ls-files", "--cached", "-z", "--", ...paths).split("\0").filter((path) => paths.includes(path)));
  if (tracked.size > 0) git(cwd, "--literal-pathspecs", "update-index", action === "mark" ? "--skip-worktree" : "--no-skip-worktree", "--", ...tracked);
  return paths.filter((path) => !tracked.has(path));
}

/** ADR 0493 決定4: whether the worktree file at `path` still holds `blob` as the board's view would stage it (`hash-object` reads the same
 *  attributes as `add`). The caller has already checked that the path is a regular file. */
export function worktreeHoldsBlob(cwd: string, path: string, blob: string, objectsFrom: string, deadline?: number): boolean {
  let held = false;
  withWorkerTreeGit(cwd, (view) => reviewWorktreeStep(cwd, () => void (held = view(["hash-object", "--", join(resolve(cwd), path)]).trim() === blob)), objectsFrom, deadline);
  return held;
}

/** ADR 0367 決定1・3: write the worktree on the worker side of the boundary. */
function reviewWorktreeStep(cwd: string, use: () => void): void {
  try {
    use();
  } catch (cause) {
    if (cause instanceof GitOutOfSpaceError) throw stagingHostError(cause);
    if (cause instanceof WorkerTreeGitTimeoutError || cause instanceof CheckoutHostError) throw cause;
    throw new CheckoutUnreadableError(`the task checkout at ${cwd} cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

export type WorktreeChange = { path: string; status: string };

export const displayWorktreePath = (path: string): string => /[\r\n\t]/.test(path) ? JSON.stringify(path) : path;

/** The view's fresh index holds `head`'s tree. */
function seedViewIndex(view: View, head: string): void {
  view(["update-ref", "--no-deref", "HEAD", head]);
  view(["read-tree", head]);
}

/** ADR 0360 Status 追記(#3111): view が運ばない path は sparse でなく pathspec で外す —— その path が無くても、ディレクトリでも、stub でも
 *  index には seed の entry が残り、add も status も配下ごと触らない。 */
const viewPathspecs = (exclude: string[]) => [".", ...exclude.map((path) => `:(exclude,literal)${path}`)];

const GITLINK_MODE = "160000";

/** `ls-tree -z` の1行の path。 */
export const entryPath = (line: string) => line.slice(line.indexOf("\t") + 1);

/** conflict した path 1つ —— `gitlink` はどちらかの側(stage 2・3)でその entry が gitlink であること(ADR 0482 決定5)。 */
export type ConflictedPath = { path: string; gitlink: boolean };

/** `merge-tree --write-tree -z` の conflict の entry(`<mode> <object> <stage>\t<path>`、path ごとに stage の数だけ並ぶ)を path ごとに畳む。 */
export function conflictedEntries(lines: string[]): ConflictedPath[] {
  const paths = new Map<string, boolean>();
  for (const line of lines) {
    const [mode, , stage] = line.slice(0, line.indexOf("\t")).split(" ");
    paths.set(entryPath(line), paths.get(entryPath(line)) || (mode === GITLINK_MODE && stage !== "1"));
  }
  return [...paths].map(([path, gitlink]) => ({ path, gitlink }));
}

/** `ls-tree -r -z` の行のうち gitlink の path。 */
const gitlinkPaths = (lines: string[]) => lines.filter((line) => line.startsWith(`${GITLINK_MODE} `)).map(entryPath);

/** ADR 0511 決定2: checkout の worktree(`path` は checkout からの相対、`""` は本体)と、記録がその worktree について持つ tree の commit `head`
 *  —— 無ければ base を持たない。 */
export type BaseWorktree = { path: string; head: string | undefined };

/** 比較の入力(GLOSSARY.md)のうち、除く path を使わない手が受け取る部分: 比べる worktree とそれぞれの base、base を読む repo `objectsFrom`。 */
export type ComparisonBases = { worktrees: BaseWorktree[]; objectsFrom: string };

/** ADR 0540 決定1・2: 比較の入力 —— `exclude` は盤面だけの path で、値ごとに1組。何からの相対で当てるかは値の種類で違う(ADR 0540 決定5):
 *  worker の `.git` を読んで作る値では、比べる worktree(linked worktree も)ごとにその worktree からの相対で当て、入れ子の worktree の項目には
 *  当てない(#5379)。記録の親で代用する値は `RecordedParentInput`。比べる関数は除く path を自分では読みに行かない: 読みの失敗が checkout の失敗に
 *  包まれるので、読み終えた値だけを受け取る。 */
export type ComparisonInput = ComparisonBases & { exclude: string[] };

/** ADR 0540 決定1: 比べる worktree は値の中の位置で選ぶ —— dir と base の組を呼び手に組ませない。 */
function comparedWorktree(checkout: string, { worktrees }: ComparisonBases, at: number): { cwd: string; head: string | undefined } {
  const { path, head } = worktrees[at]!;
  return { cwd: path === "" ? checkout : join(checkout, path), head };
}

/** ADR 0511 決定1: `worktree` からの相対の path を checkout からの相対にする —— 書き手と読み手はこの1つを呼ぶ。 */
const under = (worktree: string, paths: string[]) => paths.map((path) => (worktree ? `${worktree}/${path}` : path));

/** ADR 0509 決定1: 2段目の記録の親 `parent` と、名前の場所で読んだその entry(`ls-tree -r -z` の行)。 */
type RecordedParent = { parent: string; entries: string[] };

/** ADR 0540 決定3 / ADR 0509 決定1・2: worker の `.git` を使わずに記録の親で代用する比較の入力。`objectsFrom` は stage が終わるまで名前の場所を
 *  借りない(ADR 0412 決定2)ので、親の entry を値が持つ。linked worktree は始めには分からず、比べる途中で `linkedWorktreeAt` が見つける ——
 *  その base も同じ親。`exclude` は checkout からの相対で当てる —— 入れ子の repo と linked worktree の中の file も、checkout からの path で
 *  照合する(ADR 0540 決定5)。 */
export type RecordedParentInput = ComparisonInput & { recorded: RecordedParent; linkedWorktreeAt: (path: string) => BaseWorktree | undefined };

/** base の worktree の head の entry(`ls-tree -r -z` の行)を、head ごとに1度だけ読む。ADR 0412 決定2: 2段目の view は名前の場所を stage の後に
 *  しか借りず記録の親の object を持たないので、`recorded` の entry で代用する。 */
function treeEntries(view: View, recorded?: RecordedParent): (head: string) => string[] {
  const read = new Map<string, string[]>(recorded ? [[recorded.parent, recorded.entries]] : []);
  return (head) => {
    let entries = read.get(head);
    if (entries === undefined) read.set(head, (entries = view(["--no-replace-objects", "ls-tree", "-r", "-z", head]).split("\0").filter(Boolean)));
    return entries;
  };
}

/** ADR 0511 決定1・2 / ADR 0365 決定3 / ADR 0494 の射程の境界: base の gitlink —— 各 worktree の head の gitlink(`entriesOf` で読む)を checkout
 *  からの相対にしたもののうち、祖先まで symlink でない dir のもの。無い・file・symlink・読めない path は削除や置き換えとして記録できる。中の扱いは
 *  `outsideBaseGitlinks`。書き手と読み手はこの1つを呼ぶ。 */
function baseGitlinks(checkout: string, worktrees: readonly BaseWorktree[], entriesOf: (head: string) => string[]): string[] {
  return worktrees
    .flatMap(({ path, head }) => (head === undefined ? [] : under(path, gitlinkPaths(entriesOf(head)))))
    .filter((gitlink) => isDirectoryBeneath(checkout, gitlink));
}

/** ADR 0511 決定1 / ADR 0494 の射程の境界: base の gitlink の位置の扱い —— worktree は gitlink の値を供給しないので、`paths`(checkout からの相対)
 *  のうち base の gitlink の下にあるものは `.git` の有無も段も問わず取らない(#4817)。`covered` は中から外したものがある gitlink(2段目が名指す、
 *  ADR 0509 決定1)。 */
function outsideBaseGitlinks(paths: Iterable<string>, gitlinks: ReadonlySet<string>): { outside: string[]; covered: string[] } {
  const outside: string[] = [];
  const covered = new Set<string>();
  for (const path of paths) {
    const gitlink = ancestorAmong(path, gitlinks);
    if (gitlink === undefined) outside.push(path);
    else covered.add(gitlink);
  }
  return { outside, covered: [...covered] };
}

const blobPaths = (lines: string[]) => lines.filter((line) => line.split(" ")[1] === "blob").map(entryPath);

const excludesWorktreePath = (exclude: string[], path: string): boolean => exclude.some((excluded) => path === excluded || path.startsWith(`${excluded}/`));

/** ADR 0509 決定1 / ADR 0412 決定2・3: stage を終えて名前の場所を借りた index に、外した記録の entry を戻す。 */
export function restoreRecordedWorktreeEntries(repo: string, { recorded, exclude }: RecordedParentInput, deadline: number): string | undefined {
  const restored = recorded.entries.filter((line) => excludesWorktreePath(exclude, entryPath(line)));
  if (restored.length === 0) return undefined;
  const staged = new Set(workerRepoGitUntil(deadline, repo, ["ls-files", "-z"]).split("\0"));
  for (const line of restored) {
    const path = entryPath(line);
    for (let at = path.indexOf("/"); at > 0; at = path.indexOf("/", at + 1)) {
      if (staged.has(path.slice(0, at))) throw new CheckoutUnreadableError(`git cannot hold ${displayWorktreePath(path)} alongside its staged ancestor in a tree`);
    }
  }
  workerRepoGitUntil(deadline, repo, ["update-index", "-z", "--index-info"], `${restored.join("\0")}\0`);
  return workerRepoGitUntil(deadline, repo, ["write-tree"]);
}

/** untracked の列挙が中へ降りない dir として返す entry —— git が repository と認める dir。ignore されたものは返らない。 */
const untrackedNestedRepos = (view: View) =>
  view(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter((path) => path.endsWith("/")).map((path) => path.slice(0, -1));

/** ADR 0494 決定1: 記録が持てない入れ子の repo の候補 —— `head` を種にした view の、untracked の列挙が返す入れ子の repo と、`head` の tree
 *  (`headLines` はその `ls-tree -r -z` の行)の path を入れ子の repo にした形。base の gitlink は数えない。盤面は入れ子の repo の git を開かない。
 *  門の検出(`boardViewNestedRepos`)と stage が外すもの(`boardWriteTree`)はこの1つを呼ぶ —— 両者がずれると外した入れ子が呼び手に渡らない(#4693)。 */
const nestedRepoCandidates = (view: View, cwd: string, headLines: string[]): string[] =>
  [...untrackedNestedRepos(view), ...trackedNestedRepos(cwd, headLines)].sort();

/** ADR 0494 決定1: 盤面の view で読む、`bases` の `worktree` 番目の worktree の base の上の、記録が持てない入れ子の repo の候補
 *  (`nestedRepoCandidates`、その worktree からの相対)。 */
export function boardViewNestedRepos(checkout: string, bases: ComparisonBases, deadline?: number, worktree = 0): string[] {
  const { cwd, head } = comparedWorktree(checkout, bases, worktree);
  return withWorkerTreeGit(cwd, (view) => {
    if (head !== undefined) seedViewIndex(view, head);
    const lines = head === undefined ? [] : view(["ls-tree", "-r", "-z", head]).split("\0");
    try {
      return nestedRepoCandidates(view, cwd, lines);
    } catch (cause) {
      if (cause instanceof WorkerTreeGitTimeoutError) throw cause;
      // ADR 0356 決定2: boardWriteTree の同じ列挙の失敗と同じく、盤面が信じない checkout が読めない(worker が直せる)
      throw new CheckoutUnreadableError(`the task checkout at ${cwd} cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
  }, bases.objectsFrom, deadline);
}

/** ADR 0494 決定1: `ls-tree -r -z` の行の path とその祖先の dir(gitlink は祖先の dir だけ —— gitlink の path は base の submodule)を入れ子の
 *  repo にした形 —— untracked の列挙に出ないので、git を使わず `<path>/.git`(dir・gitfile・symlink)を lstat で確かめる。祖先まで symlink でない
 *  dir の path だけを見て、入れ子の中へは降りない。 */
function trackedNestedRepos(cwd: string, lines: string[]): string[] {
  const paths = new Set<string>();
  for (const line of lines) {
    if (!line) continue;
    const parts = entryPath(line).split("/");
    const depth = line.startsWith(`${GITLINK_MODE} `) ? parts.length - 1 : parts.length;
    for (let i = 1; i <= depth; i++) paths.add(parts.slice(0, i).join("/"));
  }
  const hasGit = (path: string) => {
    const read = tryRead("untrustedPath", () => lstatSync(join(cwd, path, ".git"), { throwIfNoEntry: false }));
    return read.ok && read.value !== undefined;
  };
  const nested: string[] = [];
  for (const path of [...paths].sort()) {
    if (!nested.some((repo) => path.startsWith(`${repo}/`)) && isDirectoryBeneath(cwd, path) && hasGit(path)) nested.push(path);
  }
  return nested;
}

/** `path`(checkout からの相対)を含む worktree —— `worktrees`(checkout からの相対、`""` は checkout 自身)のうち最も深いもの。 */
export const containingWorktree = (path: string, worktrees: string[]): string =>
  worktrees.filter((worktree) => worktree === "" || path.startsWith(`${worktree}/`)).sort((a, b) => b.length - a.length)[0] ?? "";

/** `rel` の各段が symlink でない dir か —— 祖先の symlink も辿らない。読めない段は dir と見なさず add -A に任せる(書いた tree の検査が後ろを守る)。 */
function isDirectoryBeneath(cwd: string, rel: string): boolean {
  let path = cwd;
  return rel.split("/").every((part) => {
    path = join(path, part);
    const read = tryRead("untrustedPath", () => lstatSync(path).isDirectory());
    return read.ok && read.value;
  });
}

/** ADR 0356 決定2 / ADR 0371 決定4: 盤面が信じない checkout(task の checkout と作業台)が読めない。文の主語は投げる側が決める。 */
export class CheckoutUnreadableError extends Error {
  static readonly [FAILURE_FAMILY]: FailureFamily = "checkoutUnreadable";
}

/** ADR 0356 決定2 / ADR 0364 決定2 / ADR 0367 決定1: checkout や盤面の一時 repo を用意する host 側の失敗。ADR 0433 決定5: 盤面のどの git でも、
 *  disk が満ちて落ちたもの(`GitOutOfSpaceError`)も含む。 */
export class CheckoutHostError extends Error {
  static readonly [FAILURE_FAMILY]: FailureFamily = "host";
}

/** ADR 0433 決定5: git の実行の出所が、disk が満ちて落ちた git を投げる host の失敗。文は git のもの —— 段は自分の文で包み直す。 */
export class GitOutOfSpaceError extends CheckoutHostError {
  /** git が走った cwd と、そこでその時に尽きていた量 —— 作りかけを消した後では読めない。 */
  ranOut?: { at: string; resource: keyof AreaAmounts };
}

/** ADR 0477 決定3: session の作業の写しが上限を超える —— 写す前に投げる。worker の repo の故障でも名前の場所の側でもないので、host の失敗の線に
 *  乗る。取り分の停止にするのは `bringTaskCheckout`(解放)と agent の verb の回収(`reclaimUnfixable`)。 */
export class CopyOverLimitError extends CheckoutHostError {
  static readonly [FAILURE_FAMILY]: FailureFamily = "copyOverLimit";
  constructor(readonly limit: number) {
    super(`copying the work out of the task checkout would exceed the limit of ${showAmount.tip(limit)}, so the board copied nothing more`);
  }
}

/** ADR 0477 決定3: 1回の受け取りで盤面の一時置き場へ写してよい量。上限は作った時の空きから導き、tip の写しと worktree の stage が分け合う。
 *  大きさは disk に占める block で数える —— 小さい loose の file は中身より大きく、sparse file は見かけより小さい。 */
export class CopyBudget {
  readonly limit: number;
  private granted = 0;
  private written = 0;

  constructor(limit?: number) {
    try {
      this.limit = limit ?? currentIngestLimit("tip", tmpdir());
    } catch (cause) {
      throw new CheckoutHostError(`the board cannot read the free space of its temporary directory: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
  }

  /** これから写す `paths`(`cwd` からの相対)を見積もる。lstat できない path は数えない —— 写せるかは写す手が判じる。 */
  takeFiles(cwd: string, paths: Iterable<string | Buffer>): void {
    for (const path of paths) {
      const read = tryRead("copiedFileSize", () => lstatSync(typeof path === "string" ? join(cwd, path) : Buffer.concat([Buffer.from(`${cwd}/`), path])));
      if (read.ok) this.take(read.value.isDirectory() ? 0 : read.value.blocks * 512);
    }
  }

  /** 実際に書いた量 —— 見積もった後に伸びた file も上限の中に留める。 */
  wrote(bytes: number): void {
    this.written += bytes;
    if (this.written > this.granted) this.take(this.written - this.granted);
  }

  /** 使い捨ての stage に渡す写し —— その stage の一時 repo は消えるので、使った分を後の段に残さない。 */
  forThrowaway(): CopyBudget {
    const copy = new CopyBudget(this.limit);
    copy.granted = this.granted;
    copy.written = this.written;
    return copy;
  }

  private take(bytes: number): void {
    this.granted += bytes;
    if (this.granted > this.limit) throw new CopyOverLimitError(this.limit);
  }
}

/** `-z` の git の出力を path ごとの byte に切る。 */
const splitPaths = (listed: Buffer): Buffer[] => listed.toString("latin1").split("\0").filter(Boolean).map((path) => Buffer.from(path, "latin1"));

export function stagingHostStep<T>(step: () => T): T {
  try {
    return step();
  } catch (cause) {
    if (cause instanceof WorkerTreeGitTimeoutError) throw cause;
    throw stagingHostError(cause);
  }
}

const stagingHostError = (cause: unknown) =>
  new CheckoutHostError(`the board cannot stage the task checkout's working tree: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });

/** ADR 0364 決定2 / ADR 0367 決定1: writing the board's temporary repo can fail because the host is out of space. */
export function outOfSpace(dir: string, cause: unknown): boolean {
  return saysOutOfSpace(cause) || noFreeSpace(dir);
}

/** ADR 0443 決定4: `dir` に書く fs の手 —— disk が満ちて落ちれば、そこで走る git と同じ判定で host の失敗にし、ほかの失敗はそのまま投げる。 */
export function hostDiskStep<T>(dir: string, step: () => T): T {
  try {
    return step();
  } catch (cause) {
    if (!outOfSpace(dir, cause)) throw cause;
    throw new CheckoutHostError(`the host is out of space: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

/** 容量切れで落ちた `dir` の fs で尽きたもの。今の空きから言えなければ容量。transaction の最初の書き込みの後に落ちた git も訊くので catch を自分で
 *  持ち、何を数えるかは `FAILED_READS.freeSpace` が言う。 */
function exhaustedAt(dir: string): keyof AreaAmounts {
  try {
    return exhaustedIn(statfsSync(dir)) ?? "disk";
  } catch {
    return "disk";
  }
}

/** 失敗 `cause` か、それを包んだ元の失敗が `dir` の下の容量切れなら、尽きた量。 */
export function ranOutOfSpaceUnder(dir: string, cause: unknown): keyof AreaAmounts | undefined {
  for (let err = cause; err instanceof Error; err = err.cause) {
    const fs = err as NodeJS.ErrnoException;
    const ranOut = err instanceof GitOutOfSpaceError ? err.ranOut : fs.code === "ENOSPC" && fs.path ? { at: fs.path, resource: exhaustedAt(dir) } : undefined;
    if (ranOut?.at.startsWith(`${dir}/`)) return ranOut.resource;
  }
}

/** 失敗そのもの(fs の ENOSPC か git の stderr)が容量切れと言う。 */
export const saysOutOfSpace = (cause: unknown) =>
  (cause as NodeJS.ErrnoException | null)?.code === "ENOSPC" || String((cause as { stderr?: unknown } | null)?.stderr ?? "").includes("No space left on device");

/** `dir` の fs に、盤面のユーザーが使える空きが無い —— 容量切れと言わない書き込みの失敗を読む。catch を自分で持つのは `exhaustedAt` と同じ。 */
function noFreeSpace(dir: string): boolean {
  try {
    return statfsSync(dir).bavail === 0;
  } catch {
    return false;
  }
}

/** ADR 0367 決定1: stage the `worktree`-th worktree of `input` in a temporary board-owned repo, so the tree is judged before it travels.
 *  ADR 0494 決定1・3: nested repos (untracked, and paths of the base's tree turned into one) are left out of the stage and handed to `use`, which
 *  refuses or keeps them; base gitlinks are left out but not handed over (the boundary of ADR 0494), and linked worktrees among them are the
 *  caller's to tell apart. ADR 0491 決定4: the tree may hold gitlinks a nested repo in the worktree added —— each caller's `use` judges them while
 *  that repo is open. ADR 0412 決定2: an `objectsFrom` with `objects/info/alternates` throws an untyped Error before the worktree is read ——
 *  borrow the named place's objects inside `use`, after the stage. */
export function boardWriteTree<T>(checkout: string, input: ComparisonInput, use: (tree: string, gitDir: string, nested: string[]) => T, budget: CopyBudget, onCopy?: CopyStep, worktree = 0): T {
  const { cwd, head } = comparedWorktree(checkout, input, worktree);
  return viewWith(runOnWorkerTree, cwd, (view, gitDir, raw) => {
    let tree: string;
    let nested: string[];
    try {
      // ADR 0481 決定9: commit の無い HEAD(orphan)は空の index から読む
      if (head !== undefined) seedViewIndex(view, head);
      const entriesOf = treeEntries(view);
      // ADR 0494 決定1・3: 外した入れ子の repo は呼び手が取るか拒む —— base の gitlink は外すが数えない
      nested = nestedRepoCandidates(view, cwd, head === undefined ? [] : entriesOf(head));
      const excluded = [...input.exclude, ...baseGitlinks(cwd, [{ path: "", head }], entriesOf), ...nested];
      const paths = viewPathspecs(excluded);
      // 入れ子の repo は worker が幾つでも作れる —— argv でなく file で渡す(E2BIG)
      // ADR 0477 決定3: `add` が object にする file を先に見積もる —— `exclude` の分だけ多く数える。seed した index は stat を持たないので、先に
      // refresh しないと `--modified` と `add` が追っている file の中身を2度読む
      view(["update-index", "-q", "--refresh"]);
      budget.takeFiles(cwd, splitPaths(raw(["ls-files", "--others", "--modified", "--exclude-standard", "-z"])));
      const pathspecs = join(gitDir, "pathspecs");
      stagingHostStep(() => writeFileSync(pathspecs, paths.join("\0")));
      view(["add", "-A", `--pathspec-from-file=${pathspecs}`, "--pathspec-file-nul"]);
      // ADR 0491 決定4: 列挙が外さなかった入れ子の repo が足した・進めた gitlink は tree に残す —— 判じるのは `use`(解放は完了の門と同じ判定、出題の写しは面接室の head と比べる)
      tree = view(["write-tree"]).trim();
    } catch (cause) {
      throw stageFailure(cwd, gitDir, cause);
    }
    return use(tree, gitDir, nested);
  }, input.objectsFrom, "stage", onCopy);
}

/** ADR 0357 決定1: 1つの `deadline` の中で worker の tree に撃つ runner。`strict` が当たる git は stderr の警告を失敗にする —— check-ignore は
 *  読めない規則を警告で言うだけで、規則の無いものとして答える(#4743)。 */
function boundedRunner(deadline: number, strict: (args: string[]) => boolean = () => false): Runner {
  return (cwd, args, env, input) => {
    if (!strict(args)) return runOnWorkerTree(cwd, args, env, input, deadline);
    try {
      const { stdout, stderr } = runOnWorkerTree(cwd, args, env, input, deadline, gitReporting);
      if (warnings(stderr)) throw new Error(warnings(stderr));
      return Buffer.from(stdout);
    } catch (err) {
      // check-ignore can say "no match" and still warn about rules it couldn't read.
      const { status, stderr, message } = err as Error & GitToolFields;
      if (status === 1 && warnings(String(stderr ?? ""))) throw new Error(message, { cause: err });
      throw err;
    }
  };
}

/** stderr のうち、読めないものを言う警告。git は worktree の中の symlink の `.gitignore` を開かず(O_NOFOLLOW)規則の無いものとして読み、そう言う
 *  —— 読めない規則ではない。 */
const warnings = (stderr: string): string =>
  stderr.split("\n").filter((line) => line.trim() && !/^warning: unable to access '.*': Too many levels of symbolic links$/.test(line)).join("\n");

/** `path`(checkout からの相対)の、それを含む `worktree`(checkout からの相対、`""` は checkout 自身)からの相対。 */
const inWorktree = (worktree: string, path: string): string => (worktree === "" ? path : path.slice(worktree.length + 1));

/** `worktree`(checkout からの相対、`""` は checkout 自身)を worktree にした view の env。 */
const worktreeEnv = (checkout: string, worktree: string) => ({ GIT_WORK_TREE: join(resolve(checkout), worktree) });

/** stage の失敗の型: 上限超過と型の付いた失敗はそのまま、容量切れは host の失敗、それ以外は checkout が読めない(worker が直せる)。 */
function stageFailure(cwd: string, gitDir: string, cause: unknown): unknown {
  if (cause instanceof GitOutOfSpaceError) return stagingHostError(cause);
  if (cause instanceof WorkerTreeGitTimeoutError || cause instanceof CheckoutUnreadableError || cause instanceof CheckoutHostError) return cause;
  if (outOfSpace(gitDir, cause)) return stagingHostError(cause);
  return new CheckoutUnreadableError(`the task checkout at ${cwd} cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
}

/** ADR 0494 決定3・4: 記録が持てない入れ子の repo `paths`(checkout からの相対)の worktree を、盤面所有の1つの一時 repo で、入れ子の dir を
 *  worktree にして stage し、各自の path の下に並べた1つの tree を `use` に渡す(`repos` は取った入れ子の repo —— 中の入れ子も同じ取り方で取り、
 *  どれも1度だけ。`excluded` は2段目が名指す外した path)。入れ子の `.git` は開かない。入れ子はそれを含む worktree(`input` の worktree と途中で見つけた
 *  linked worktree のうち `containingWorktree`、`""` は checkout 自身)の規則で取る(#4693): ignore は入れ子自身の規則(その worktree の `.gitignore`)と、親の規則のうちその path に届くもの(含む worktree を worktree
 *  にした `check-ignore` —— git は linked worktree の中に checkout の根の規則を効かせない)の両方 —— ただし含む worktree の `head` が追う file には
 *  git と同じく効かせない。中の入れ子の repo は同じ列挙(中へ降りない dir)で見つけ、隠れた宣言の検査と同じ走査(`walkNestedRepos`)で辿る。
 *  git は全部1つの `deadline` の中で、入れ子の数で上限は増えない。 */
export function boardWriteNestedTrees<T>(
  checkout: string,
  input: ComparisonInput | RecordedParentInput,
  paths: string[],
  deadline: number,
  use: (tree: string, gitDir: string, repos: string[], excluded: string[]) => T,
  budget: CopyBudget,
  onCopy?: CopyStep,
): T {
  // 除く path を当てるのは2段目だけ —— 1段目が入れ子の項目に当てない差は #5379 が決めるまで残す(ADR 0540 決定5)
  const fallback = "recorded" in input ? input : undefined;
  const bounded = boundedRunner(deadline, (args) => subcommandOf(args) === "check-ignore");
  return viewWith(bounded, checkout, (view, gitDir) => {
    let tree: string;
    let repos: string[];
    const excluded: string[] = [];
    try {
      // 含む worktree ごとに、head(2段目は記録の親)が追う blob の path と、base の gitlink(どちらも checkout からの相対)
      const entriesOf = treeEntries(view, fallback?.recorded);
      const tracked = ({ path, head }: BaseWorktree) => (head === undefined ? [] : under(path, blobPaths(entriesOf(head))));
      const trackedBy = new Map(input.worktrees.map((base) => [base.path, tracked(base)]));
      // ADR 0494 決定1 と射程の境界: base の gitlink(populated な submodule)は入れ子の項目に取らない
      const gitlinks = new Set(baseGitlinks(checkout, input.worktrees, entriesOf));
      const walked = walkNestedRepos(view, checkout, paths, gitlinks, (repo, n) => {
        const linked = fallback?.linkedWorktreeAt(repo);
        if (linked) {
          trackedBy.set(repo, tracked(linked));
          for (const path of baseGitlinks(checkout, [linked], entriesOf)) gitlinks.add(path);
        }
        const worktree = linked ? repo : containingWorktree(repo, [...trackedBy.keys()]);
        const dir = join(resolve(checkout), repo);
        const env = { GIT_WORK_TREE: dir, GIT_INDEX_FILE: join(gitDir, `nested-${n}`) };
        const isNestedBoundary = (path: string) => gitlinks.has(`${repo}/${path}`) || fallback?.linkedWorktreeAt(`${repo}/${path}`) !== undefined;
        const listed = fallback
          ? fallbackListedPaths(view, dir, deadline, fallback.exclude, isNestedBoundary, env, `${repo}/`)
          : view(["ls-files", "--others", "--exclude-standard", "-z"], env).split("\0").filter(Boolean);
        const candidates = listed.filter((entry) => entry.endsWith("/")).map((entry) => `${repo}/${entry.slice(0, -1)}`);
        if (fallback) excluded.push(...candidates.filter((path) => gitlinks.has(path)));
        // ADR 0509 決定2: linked worktree の中は linked worktree の規則で取る —— 親の規則は問わない
        return { candidates, ...(!linked && { parentRules: { worktree } }), listing: { listed, worktree, linked, dir, env } };
      }, (path) => fallback?.linkedWorktreeAt(path) !== undefined);
      repos = walked.map(({ repo }) => repo);
      for (const { repo, inner, listing: { listed, worktree, linked, dir, env } } of walked) {
        // 1段目は boardWriteTree と同じく黙って外す —— gitlink は WIP に残る。ADR 0509 決定1: 2段目は外した記録の gitlink を名指す
        const { outside, covered } = outsideBaseGitlinks(listed.filter((entry) => !entry.endsWith("/")).map((entry) => `${repo}/${entry}`), gitlinks);
        const files = new Set(outside.map((path) => path.slice(repo.length + 1)));
        if (fallback) excluded.push(...covered);
        const asked = (entry: string) => inWorktree(worktree, `${repo}/${entry}`);
        const ignored = linked ? new Set<string>() : parentIgnored(view, [...files].map(asked), worktreeEnv(checkout, worktree));
        for (const entry of files) if (ignored.has(asked(entry))) files.delete(entry);
        // head が追う file は ignore の規則に掛けない —— 中の入れ子の repo の下と、regular file でも symlink でもなくなったものは除く
        for (const path of trackedBy.get(worktree) ?? []) {
          if (!path.startsWith(`${repo}/`)) continue;
          const rel = path.slice(repo.length + 1);
          const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
          if (hasAncestorAmong(path, inner) || (parent !== "" && !isDirectoryBeneath(dir, parent))) continue;
          const stat = lstatSync(join(dir, rel), { throwIfNoEntry: false });
          if (stat?.isFile() || stat?.isSymbolicLink() || (fallback && stat && !stat.isDirectory())) files.add(rel);
        }
        if (fallback) {
          for (const rel of files) {
            const path = `${repo}/${rel}`;
            if (excludesWorktreePath(fallback.exclude, path)) {
              files.delete(rel);
              continue;
            }
            const stat = lstatSync(join(dir, rel));
            if (!stat.isFile() && !stat.isSymbolicLink()) {
              files.delete(rel);
              excluded.push(path);
            }
          }
        }
        budget.takeFiles(dir, files);
        view(["update-index", "--add", "-z", "--stdin"], env, [...files].map((entry) => `${entry}\0`).join(""));
        // update-index は git が持てない path(`git~1` など)を言うだけで飛ばす —— 黙って欠けた項目にしない
        const staged = new Set(view(["ls-files", "-z"], env).split("\0"));
        const dropped = [...files].filter((entry) => !staged.has(entry));
        if (dropped.length > 0) throw new CheckoutUnreadableError(`git cannot hold ${dropped.map((entry) => displayWorktreePath(`${repo}/${entry}`)).join(", ")} in a tree`);
        const subtree = view(["write-tree"], env).trim();
        view(["read-tree", `--prefix=${repo}/`, subtree]);
      }
      tree = view(["write-tree"]).trim();
    } catch (cause) {
      throw stageFailure(checkout, gitDir, cause);
    }
    return use(tree, gitDir, repos, excluded);
  }, input.objectsFrom, "stage", onCopy);
}

/** ADR 0485 決定1 / ADR 0509 決定1・3: worktree の file と symlink を空の index から stage する。worker の `.git` は開かず、
 *  記録の親が追う file には ignore を当てない。ADR 0494 決定3: `.git` を持つ入れ子は `paths.nested` に、中を外した記録の gitlink と
 *  Git が持てない種類の file は `paths.excluded` に渡す。git は全部1つの `deadline` の中(ADR 0357 決定1)。 */
export function boardWriteWorktree<T>(
  checkout: string,
  input: RecordedParentInput,
  deadline: number,
  use: (tree: string, gitDir: string, paths: { excluded: string[]; nested: string[] }) => T,
  budget: CopyBudget,
  onCopy?: CopyStep,
): T {
  // ADR 0509 決定1: 1段目の stage(`add -A`)は読めない規則を規則なしとして読む —— 2段目の一番上の階層も同じ判定(#4743 は入れ子だけを止める)
  const bounded = boundedRunner(deadline);
  return viewWith(bounded, checkout, (view, gitDir) => {
    let tree: string;
    let paths: { excluded: string[]; nested: string[] };
    try {
      const { exclude, recorded, linkedWorktreeAt } = input;
      const { entries } = recorded;
      const gitlinks = new Set(baseGitlinks(checkout, input.worktrees, treeEntries(view, recorded)));
      const listed = fallbackListedPaths(view, checkout, deadline, exclude, (path) => gitlinks.has(path) || linkedWorktreeAt(path) !== undefined);
      // ADR 0509 決定1・2: ignore に隠れた tracked path も、dir に置き換わっていれば入れ子の候補になる。
      const holdingGit = new Set([...listed.filter((entry) => entry.endsWith("/")).map((entry) => entry.slice(0, -1)), ...trackedNestedRepos(checkout, entries)]);
      const outer = new Set([...holdingGit].filter((dir) => !excludesWorktreePath(exclude, dir) && !hasAncestorAmong(dir, holdingGit)));
      const files: string[] = [];
      const others: string[] = [];
      // ADR 0511 決定1: 1段目と同じく base の gitlink の中を外し、入れ子の2段目と同じく外したものがあれば名指す
      const inFiles = outsideBaseGitlinks(
        [...new Set([...listed, ...blobPaths(entries)])].filter((entry) => !entry.endsWith("/") && !excludesWorktreePath(exclude, entry) && !hasAncestorAmong(entry, outer)),
        gitlinks,
      );
      for (const entry of inFiles.outside) {
        const parent = entry.includes("/") ? entry.slice(0, entry.lastIndexOf("/")) : "";
        if (parent && !isDirectoryBeneath(checkout, parent)) continue;
        const stat = lstatSync(join(checkout, entry), { throwIfNoEntry: false });
        if (stat && !stat.isDirectory()) (stat.isFile() || stat.isSymbolicLink() ? files : others).push(entry);
      }
      const inNested = outsideBaseGitlinks([...outer].filter((dir) => !gitlinks.has(dir)), gitlinks);
      const submodules = [...outer].filter((dir) => gitlinks.has(dir));
      paths = { excluded: [...new Set([...submodules, ...inFiles.covered, ...inNested.covered]), ...others].sort(), nested: inNested.outside.sort() };
      budget.takeFiles(checkout, files);
      view(["update-index", "--add", "-z", "--stdin"], undefined, files.map((file) => `${file}\0`).join(""));
      // update-index は git が持てない path(`git~1` など)を言うだけで飛ばす —— 黙って欠けた tree にしない
      const staged = new Set(view(["ls-files", "-z"]).split("\0"));
      const dropped = files.filter((file) => !staged.has(file));
      if (dropped.length > 0) throw new CheckoutUnreadableError(`git cannot hold ${dropped.map(displayWorktreePath).join(", ")} in a tree`);
      tree = view(["write-tree"]).trim();
    } catch (cause) {
      throw stageFailure(checkout, gitDir, cause);
    }
    return use(tree, gitDir, paths);
  }, input.objectsFrom, "stage", onCopy);
}

/** ADR 0509 決定2・3: gitfile の指し先を Git に開かせず、Git の列挙から欠ける FIFO なども名指す。入れ子は `dir/` で返す。 */
function fallbackListedPaths(view: View, cwd: string, deadline: number, exclude: string[], isNestedBoundary: (path: string) => boolean, env?: NodeJS.ProcessEnv, prefix = ""): string[] {
  const listed: string[] = [];
  let dirs = [{ path: "", ignored: false }];
  while (dirs.length > 0) {
    const subdirs: string[] = [];
    const ignoredSubdirs: string[] = [];
    const candidates: string[] = [];
    for (const { path: dir, ignored } of dirs) {
      if (Date.now() >= deadline) throw new WorkerTreeGitTimeoutError("check-ignore", WORKER_TREE_GIT_TIMEOUT_MS, "");
      const entries = inspectFallbackDirectory(ignored, () => readdirSync(join(cwd, dir), { withFileTypes: true })) ?? [];
      for (const entry of entries) {
        if (entry.name === ".git") continue;
        const path = dir ? `${dir}/${entry.name}` : entry.name;
        if (excludesWorktreePath(exclude, prefix + path)) continue;
        if (entry.isDirectory()) (ignored ? ignoredSubdirs : subdirs).push(path);
        else if (!ignored) candidates.push(path);
      }
    }
    const ignored = parentIgnored(view, [...subdirs, ...candidates], env);
    dirs = [];
    for (const dir of ignoredSubdirs) ignored.add(dir);
    for (const dir of [...subdirs, ...ignoredSubdirs]) {
      const ignoredDir = ignored.has(dir);
      const nested = inspectFallbackDirectory(ignoredDir, () => lstatSync(join(cwd, dir, ".git"), { throwIfNoEntry: false }) !== undefined && (!ignoredDir || isNestedBoundary(dir)));
      if (nested) listed.push(`${dir}/`);
      else if (nested !== undefined) dirs.push({ path: dir, ignored: ignoredDir });
    }
    listed.push(...candidates.filter((path) => !ignored.has(path)));
  }
  return listed;
}

/** ADR 0509 決定2: ignored な dir は linked worktree の gitfile を探すためだけに読む。 */
function inspectFallbackDirectory<T>(ignored: boolean, inspect: () => T): T | undefined {
  try {
    return inspect();
  } catch (err) {
    const { code } = ((err as Error).cause ?? err) as NodeJS.ErrnoException;
    if (!ignored || (code !== "EACCES" && code !== "EPERM")) throw err;
    return undefined;
  }
}

/** `entries`(view の worktree —— 既定は checkout、`env` で替える —— からの相対)のうち、その worktree の ignore の規則が当たるもの。git は index を
 *  読まず、入れ子の repo の境を越えて規則を読む。読めない規則を失敗にするかは view の runner が決める(`boundedRunner` の `strict`)。 */
function parentIgnored(view: View, entries: string[], env?: NodeJS.ProcessEnv): Set<string> {
  if (entries.length === 0) return new Set();
  // #4743: `dir/` と問うと git はその dir 自身の `.gitignore` を dir に当てる —— 末尾の slash を外して問い、入れ子の repo 自身の規則は中身にだけ効かせる
  const asked = (entry: string) => (entry.endsWith("/") ? entry.slice(0, -1) : entry);
  let listed = "";
  try {
    // stdin の path は pathspec として読まれ、check-ignore は magic を拒む —— `./` を前に付けて worker が付けた名前(`:(glob)x`)を path のまま渡す
    listed = view(["check-ignore", "--stdin", "-z", "--no-index"], env, entries.map((entry) => `./${asked(entry)}\0`).join(""));
  } catch (cause) {
    // 終了 1 は「どれも ignore されない」
    if ((cause as { status?: number }).status !== 1) throw cause;
  }
  const ignored = new Set(listed.split("\0").filter(Boolean).map((entry) => entry.slice("./".length)));
  return new Set(entries.filter((entry) => ignored.has(asked(entry))));
}

/** ADR 0494 決定1・3 / ADR 0499 決定6: 入れ子の repo `start`(checkout からの相対、`""` は checkout 自身)から入れ子の中の入れ子を辿る、取り置きの
 *  書き手と隠れた宣言の検査の1つの走査(#4743。ADR 0511 決定1 ただし: 両者が渡す入れ子の repo の候補は食い違いうるが、検査が名指す宣言は変わらない)。`visit` は repo を読み、中で見つけた入れ子の repo の候補と、
 *  親の規則を問う worktree(`parentRules` が無ければ問わない)と、呼び手が後で使う読み(`listing`)を返す。`visit` は `gitlinks` に足してよい ——
 *  走査は `visit` が返った後の `gitlinks` で候補を判じる。base の gitlink とその下、親の規則が当たるもの(`followsIgnored` が辿るものを除く)、
 *  dir でないものは辿らない。返すのは辿った repo(親が先、どれも1度だけ)ごとの、その中で辿った入れ子の repo と `listing`。 */
function walkNestedRepos<L>(
  view: View,
  checkout: string,
  start: string[],
  gitlinks: Set<string>,
  visit: (repo: string, n: number) => { candidates: string[]; parentRules?: { worktree: string }; listing: L },
  followsIgnored: (path: string) => boolean = () => false,
): { repo: string; inner: Set<string>; listing: L }[] {
  // 親の path が先に来るよう並べる —— 書き手は中の入れ子の prefix を親の tree を読んだ後にしか足せない
  const queue = [...new Set(start)].sort();
  const queued = new Set(queue);
  const walked: { repo: string; inner: Set<string>; listing: L }[] = [];
  for (let n = 0; n < queue.length; n++) {
    const repo = queue[n]!;
    const { candidates, parentRules, listing } = visit(repo, n);
    const asked = (path: string) => (parentRules ? inWorktree(parentRules.worktree, path) : path);
    const ignored = parentRules ? parentIgnored(view, candidates.map(asked), worktreeEnv(checkout, parentRules.worktree)) : new Set<string>();
    const inner = new Set<string>();
    for (const path of [...new Set(candidates)].sort()) {
      if (gitlinks.has(path) || hasAncestorAmong(path, gitlinks) || (ignored.has(asked(path)) && !followsIgnored(path)) || hasAncestorAmong(path, inner) || !isDirectoryBeneath(checkout, path)) continue;
      inner.add(path);
      if (queued.has(path)) continue;
      queued.add(path);
      queue.push(path);
    }
    walked.push({ repo, inner, listing });
  }
  return walked;
}

/** ADR 0499 決定2・3・5・6: only name hidden declarations absent from the release record, within a deadline of their own. ADR 0511 決定1・2 /
 *  ADR 0540 決定1 / ADR 0511 決定2: `bases` holds, for each worktree, the base the release record holds for it, and a recorded declaration is
 *  judged by those trees too; no path is excluded. `residue` is what a read-only release found and recorded, a result of comparing and so not
 *  part of the value (決定2). */
export function boardHiddenGitignores(cwd: string, bases: ComparisonBases, residue: readonly string[] = []): string[] {
  const bounded = boundedRunner(Date.now() + WORKER_TREE_GIT_TIMEOUT_MS, () => true);
  try {
    if (!lstatSync(cwd).isDirectory()) throw new Error("the checkout is no longer a directory");
    return viewWith(bounded, cwd, (view) => {
      const entriesOf = treeEntries(view);
      const recorded = new Set(residue);
      for (const { path: worktree, head } of bases.worktrees) {
        if (head === undefined) continue;
        for (const path of under(worktree, entriesOf(head).map(entryPath))) recorded.add(path);
      }
      // ADR 0494 の射程の境界: base の gitlink は populated な submodule として入れ子の repo の項目に取らない。
      const gitlinks = new Set(baseGitlinks(cwd, bases.worktrees, entriesOf));
      const hidden = new Set<string>();
      walkNestedRepos(view, cwd, [""], gitlinks, (repo) => {
        const prefix = repo ? `${repo}/` : "";
        const nestedEnv = repo ? { GIT_WORK_TREE: join(resolve(cwd), repo) } : undefined;
        const scoped: View = (args, _, input) => view(args, nestedEnv, input);
        const declarations = hiddenIgnoreDeclarations(scoped, (path) => recorded.has(prefix + path));
        // ADR 0499 決定2・6: 入れ子の view で見つけた規則も、親の規則が届く checkout 全体の view で確かめる。
        const inherited = repo ? ignoreSources(view, [...declarations.keys()].map((path) => prefix + path)) : undefined;
        for (const [path, source] of declarations) {
          const fullPath = prefix + path;
          if ((!inherited || inherited.get(fullPath) === prefix + source) && !hasAncestorAmong(fullPath, gitlinks)) hidden.add(fullPath);
        }
        // ADR 0511 決定1 ただし(#4836): 候補は書き手と揃えない —— index の無い view は git が repo と認める入れ子を tracked でも列挙する
        return { candidates: untrackedNestedRepos(scoped).map((path) => prefix + path), parentRules: { worktree: "" }, listing: undefined };
      });
      return [...hidden].sort();
    }, bases.objectsFrom);
  } catch (cause) {
    if (cause instanceof WorkerTreeGitTimeoutError) throw cause;
    throw new CheckoutUnreadableError(`the task checkout at ${cwd} cannot be checked for hidden .gitignore files: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

function hasAncestorAmong(path: string, directories: ReadonlySet<string>): boolean {
  return ancestorAmong(path, directories) !== undefined;
}

/** `path` の祖先の dir のうち `directories` にあるもの(最も深いもの)。 */
function ancestorAmong(path: string, directories: ReadonlySet<string>): string | undefined {
  for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
    if (directories.has(path.slice(0, slash))) return path.slice(0, slash);
  }
  return undefined;
}

function hiddenIgnoreDeclarations(view: View, recorded: (path: string) => boolean): Map<string, string> {
  const candidates = new Set(view(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"])
    .split("\0").filter((path) => path === ".gitignore" || path.endsWith("/.gitignore")));
  const sources = ignoreSources(view, [...candidates]);
  return new Map([...sources].filter(([path, source]) => candidates.has(source) && !recorded(source) && !recorded(path)));
}

/** ADR 0499 決定2: Git reports the winning rule for each path. */
function ignoreSources(view: View, paths: string[]): Map<string, string> {
  const sources = new Map<string, string>();
  if (paths.length === 0) return sources;
  let listed = "";
  gitAnswers(() => (listed = view(["check-ignore", "-v", "--stdin", "-z", "--no-index"], undefined, paths.map((path) => `./${path}\0`).join(""))));
  const fields = listed.split("\0");
  for (let i = 0; i + 3 < fields.length; i += 4) {
    if (!fields[i + 2]!.startsWith("!")) sources.set(fields[i + 3]!.slice("./".length), fields[i]!);
  }
  return sources;
}

/** `repo` に空の tree を書いてその id を返す —— object format を問わない。 */
export const emptyTree = (repo: string): string => gitWithInput("", repo, "mktree");

export interface TreeDeltaEntry {
  dstMode: string;
  path: string;
}

/** `from` から `to` まで(`mergeBase` なら2つの merge-base から `to` まで —— commit に限る)に entry(mode と blob、在る↔無い)が変わった行。
 *  盤面所有の repo で、replace ref を通さず object を読む(ADR 0360 決定1)。`.gitmodules` の `ignore` に gitlink を伏せさせない。
 *  行は `:<srcmode> <dstmode> <srcsha> <dstsha> <status>\0<path>\0`。 */
export function diffTreeEntries(repo: string, from: string, to: string, { mergeBase = false, workerTree = false } = {}): TreeDeltaEntry[] {
  const read = workerTree ? workerRepoGit : git;
  const fields = read(repo, "--no-replace-objects", "diff-tree", "-r", "--raw", "-z", "--ignore-submodules=none", ...(mergeBase ? ["--merge-base"] : []), from, to).split("\0");
  const entries: TreeDeltaEntry[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    entries.push({ dstMode: fields[i]!.split(" ")[1]!, path: fields[i + 1]! });
  }
  return entries;
}

/** 出力が `limit` byte を超えたところで git を止め、先頭だけを返す runner —— 止めたら `onCut` を呼ぶ。 */
const headRunner = (limit: number, deadline: number, onCut: () => void): Runner => (cwd, args, env, input) => {
  try {
    return runOnWorkerTree(cwd, args, env, input, deadline, (at, argv, overrides, stdin, timeout, bound) =>
      startGit(at, argv, localGitEnv(overrides), { input: stdin, timeout, bound, maxBuffer: limit }));
  } catch (err) {
    if (!(err instanceof GitToolError) || err.code !== "ENOBUFS") throw err;
    onCut();
    return (err.stdout as Buffer).subarray(0, limit);
  }
};

/** `commit` の path(dir を含む)が `limit` byte に収まるか。`ls-tree` は歩きながら書くので、少ない object で膨大な数の path を作る tree も途中で止まる。 */
export function treePathsFit(repo: string, commit: string, limit: number, deadline: number): boolean {
  let fits = true;
  runWithoutHistoryOverrides(headRunner(limit, deadline, () => { fits = false; }), repo, ["ls-tree", "-r", "-t", "--name-only", "-z", commit]);
  return fits;
}

/** ADR 0485 決定3: commit `from`(無ければ空の tree)から commit `to` までの差分の、先頭 `limit` byte。使い捨ての view で読むので、場所の config(diff
 *  driver・textconv・color)も attributes も replace ref も graft も当たらない。8 MiB を超える file は中身を memory に載せずに binary と出す。 */
export function recordedDiff(repo: string, from: string | undefined, to: string, limit: number, deadline: number): { head: Buffer; truncated: boolean } {
  let truncated = false;
  // 空の tree は git が object を持たずに知っている —— id だけを求め、名前の場所には書かない
  const start = from ?? gitWithInput("", repo, "hash-object", "-t", "tree", "--stdin");
  // HOME の attributes も外す
  const config = ["core.quotePath=false", "core.attributesFile=/dev/null", "core.bigFileThreshold=8m"].flatMap((setting) => ["-c", setting]);
  const head = viewWith(headRunner(limit, deadline, () => { truncated = true; }), repo, (_view, _dir, raw) => raw([...config, "diff-tree", "-p", "--ignore-submodules=none", start, to]), repo);
  return { head, truncated };
}

/** ADR 0365 決定2: base から gitlink を足した・進めた path —— 参照先は別 repo の commit で、記録は持てない。diff-tree は変わった entry
 *  しか出さないので、行き先が gitlink の行がちょうど「足す」と「進める」。消す・blob や tree に置き換える行は行き先が gitlink でない。 */
export function gitlinkChanges(delta: readonly TreeDeltaEntry[]): string[] {
  return delta.filter(({ dstMode }) => dstMode === GITLINK_MODE).map(({ path }) => path);
}

/** ADR 0423 決定3: 記録の tree は名前の場所で読み、stage の tree だけを有界で読む。Git の path は byte 列なので、表示に直す前に比べる。 */
export function stagedGitlinkChanges(recorded: { at: string; ref: string }, staged: { at: string; ref: string }): string[] {
  const lsTree = (ref: string) => ["--no-replace-objects", "ls-tree", "-r", "-z", ref];
  const gitlinks = (entries: Buffer) => entries.toString("latin1").split("\0").filter((line) => line.startsWith(`${GITLINK_MODE} `));
  const before = new Set(gitlinks(run(recorded.at, lsTree(recorded.ref))));
  return gitlinks(runOnWorkerTree(staged.at, lsTree(staged.ref)))
    .filter((line) => !before.has(line))
    .map((line) => Buffer.from(entryPath(line), "latin1").toString());
}

/** The repo's own status: only the board's env overrides apply (ADR 0356 決定5). For the named place, whose config is the human's or the board's. */
export function ownWorktreeStatus(cwd: string): WorktreeChange[] {
  return porcelainChanges(run(cwd, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"]).toString());
}

function porcelainChanges(output: string): WorktreeChange[] {
  return output.split("\0").filter(Boolean).map((line) => ({ path: line.slice(3), status: line.slice(0, 2) }));
}

export class WorktreeStatusError extends Error {
  static readonly [FAILURE_FAMILY]: FailureFamily = "checkoutUnreadable";
}

/** ADR 0356 決定3: the checkout itself (the first worktree of `input`) read only through the board's view — a fresh index from its base and
 *  `objectsFrom`'s objects. Nothing runs in the worker's repo, so its real index is not read, and the view excludes nested repos
 *  (ADR 0365 決定3): a submodule counts by its recorded gitlink. */
export function boardViewStatus(checkout: string, input: ComparisonInput): WorktreeChange[] {
  const { cwd, head } = comparedWorktree(checkout, input, 0);
  return withWorkerTreeGit(cwd, (view) => {
    if (head !== undefined) seedViewIndex(view, head);
    const gitlinks = baseGitlinks(cwd, [{ path: "", head }], treeEntries(view));
    try {
      // ADR 0365 決定3: worktree は gitlink の値を供給しない —— view は base の gitlink と、untracked の列挙が中へ降りない dir(入れ子の repo)を外す。
      // dirty: 外さない gitlink の path が symlink だと、git は中の worktree を調べに行き status ごと落ちる(#3117 の実測、git 2.47)
      const nested = [...gitlinks, ...untrackedNestedRepos(view)];
      return porcelainChanges(view(["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=dirty", "--", ...viewPathspecs([...input.exclude, ...nested])]));
    } catch (cause) {
      if (cause instanceof WorkerTreeGitTimeoutError) throw cause; // ADR 0357 決定3: 上限超過は観測の失敗ではない
      // ADR 0359 決定3: 盤面の記録から index を作る段の失敗と、worker の worktree を観測する段の失敗を分ける
      throw new WorktreeStatusError(cause instanceof Error ? cause.message : String(cause), { cause });
    }
  }, input.objectsFrom);
}

/** `git` に stdin を渡したもの(`--stdin` を取る subcommand 用)。 */
export function gitWithInput(input: string, cwd: string, ...args: string[]): string {
  return gitBytesWithInput(input, cwd, ...args).toString().trim();
}

/** `gitWithInput` の出力を byte のまま —— 呼び手が byte 数で切る(`cat-file --batch`)。 */
export function gitBytesWithInput(input: string, cwd: string, ...args: string[]): Buffer {
  return run(cwd, args, undefined, input);
}

/** ADR 0409 決定2: git that exits 0 can still report something on stderr, so this runner returns both. A non-zero exit throws like `git`,
 *  with `status` and `stderr`. `timeout` and `bound` are `run`'s; `runOnWorkerTree` passes them. */
export function gitReporting(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  input?: string | Buffer,
  timeout?: number,
  bound = timeout,
): { stdout: string; stderr: string } {
  const result = spawnSync("git", args, { ...runOptions(cwd, localGitEnv(env), input), ...timeoutOptions(timeout) });
  const stderr = result.stderr?.toString() ?? "";
  if (result.error) throwFailure(cwd, args, result.error, result.pid, stderr, { timeout, bound });
  if (result.status !== 0) throwFailure(cwd, args, Object.assign(new Error(`Command failed: git ${args.join(" ")}\n${stderr}`), { status: result.status, stderr }), result.pid, stderr, { timeout, bound });
  return { stdout: result.stdout.toString(), stderr };
}

/** ADR 0356 決定5 / ADR 0339 決定1: build the local environment and keep transport restricted to file. */
function localGitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    LC_ALL: process.env.LC_ALL,
    HOME: process.env.HOME,
    ...TIDEPOOL_GIT_IDENTITY_ENV,
    ...env,
    // 盤面は git の文を読み分ける(`only has N entries` など)—— LC_ALL が訳す locale でも英語で言わせる
    LANGUAGE: "en",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    // ADR 0356 決定5: also suppress repo-local hooks (including reference-transaction) and fsmonitor on real-index writes.
    GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CONFIG_KEY_1: "core.fsmonitor",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "commit.gpgsign",
    GIT_CONFIG_VALUE_2: "false",
    GIT_CONFIG_KEY_3: "core.excludesFile",
    GIT_CONFIG_VALUE_3: "/dev/null",
  };
}

const subcommandOf = (args: string[]): string => args.find((arg, i) => !arg.startsWith("-") && args[i - 1] !== "-c" && args[i - 1] !== "-C") ?? "";

/** The spawn options `startGit` and `gitReporting` share (with `timeoutOptions` and `throwFailure`). `env` is passed as built. */
const runOptions = (cwd: string, env: NodeJS.ProcessEnv, input: string | Buffer | undefined, maxBuffer = 64 * 1024 * 1024) => ({
  cwd,
  env,
  maxBuffer,
  input,
  stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] as ("ignore" | "pipe")[],
});

// ADR 0334: Node's timeout kills only the parent git, so it runs in its own process group and `throwTimedOut` also
// reaches a child (`upload-pack`, a git blocked in `open()`). SIGTERM so git removes its lock files
const timeoutOptions = (timeout: number | undefined) => timeout !== undefined && { timeout, killSignal: "SIGTERM" as const, detached: true };

/** Ends the process group of a git launched `detached` that ran out of time. */
function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  try {
    if (pid) process.kill(-pid, signal);
  } catch (killErr) {
    settleFailure("quietHand", killErr, QUIETLY); // the group has already exited
  }
}

/** A call `timeoutOptions` bounded ran out: kill its process group and name `bound`. */
function throwTimedOut(err: unknown, pid: number | undefined, stderr: Buffer | string | undefined, args: string[], bound: number): never {
  killGroup(pid, "SIGTERM");
  throw new WorkerTreeGitTimeoutError(subcommandOf(args), bound, stderr?.toString().split("\n")[0]?.trim() ?? "", { cause: err });
}

/** The local runner: `env` overrides `localGitEnv`. `timeout` kills the call; `bound` is the limit its expiry names (the stage's, when
 *  the call ran on what remained of it). `verb` is `Launch`'s. */
function run(cwd: string, args: string[], env?: NodeJS.ProcessEnv, input?: string | Buffer, timeout?: number, bound = timeout, verb?: string): Buffer {
  return startGit(cwd, args, localGitEnv(env), { input, timeout, bound, verb });
}

/** ADR 0441 決定2・4: the network git's launch, with github-auth's built env as it is. Only a missing cwd and this host's failure come
 *  back typed; any other failure is thrown as git failed, and github-auth classifies it. A lint keeps this to github-auth (決定3). */
export function networkGit(cwd: string, args: string[], env: NodeJS.ProcessEnv): Buffer {
  return startGit(cwd, args, env, { network: true });
}

/** ADR 0553 決定4: `networkGit` without stopping the board while the remote answers —— for a call that writes nothing. `timeout` bounds the whole call:
 *  a remote on a local path stalls outside the HTTP limits in the caller's arguments. It then fails with `code` ETIMEDOUT. */
export async function networkGitAsync(cwd: string, args: string[], env: NodeJS.ProcessEnv, timeout: number): Promise<Buffer> {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let timer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      // its own process group, like `timeoutOptions`, so that running out also reaches `upload-pack`
      const child = spawn("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.on("error", reject);
      child.on("close", (status, signal) => {
        if (status === 0) resolve();
        else reject(Object.assign(new Error(`Command failed: git ${args.join(" ")}\n${Buffer.concat(stderr)}`), { status, signal }));
      });
      timer = setTimeout(() => {
        // the call writes nothing, so there is no lock file to leave behind
        killGroup(child.pid, "SIGKILL");
        reject(Object.assign(new Error(`git ${subcommandOf(args)} did not finish within ${timeout} ms`), { code: "ETIMEDOUT" }));
      }, timeout);
    });
    return Buffer.concat(stdout);
  } catch (err) {
    const said = Buffer.concat(stderr);
    throwFailure(cwd, args, Object.assign(err as Error, { stderr: said }), undefined, said, { network: true });
  } finally {
    clearTimeout(timer);
  }
}

type Launch = {
  input?: string | Buffer;
  timeout?: number;
  bound?: number;
  /** the subcommand a missing cwd names, when the call stands for another (`readOriginConfig`) */
  verb?: string;
  /** ADR 0441 決定4: network git —— a failure that is neither a missing cwd nor this host's is thrown as git failed, and the lines the
   *  remote wrote on stderr do not count as this host running out of space */
  network?: boolean;
  /** the bytes of output after which git is killed (ENOBUFS), when the call wants only the head (`recordedDiff`) */
  maxBuffer?: number;
};

/** ADR 0441 決定1: `startGit`, `gitReporting` and `networkGitAsync` are the git module's launch points —— every board git child starts at one of them, with
 *  `env` built by the caller, and its failure is typed once (`throwFailure`). */
function startGit(cwd: string, args: string[], env: NodeJS.ProcessEnv, launch: Launch): Buffer {
  try {
    return execFileSync("git", args, { ...runOptions(cwd, env, launch.input, launch.maxBuffer), ...timeoutOptions(launch.timeout) });
  } catch (err) {
    const { pid, stderr } = err as { pid?: number; stderr?: Buffer };
    throwFailure(cwd, args, err as Error, pid, stderr, launch);
  }
}

/** A failed launch: a bounded call that ran out kills its process group (`throwTimedOut`); any other failure is typed (`gitFailure`). */
function throwFailure(
  cwd: string,
  args: string[],
  err: Error & GitToolFields,
  pid: number | undefined,
  stderr: Buffer | string | undefined,
  { timeout, bound = timeout, verb, network = false }: Launch,
): never {
  if (timeout !== undefined && err.code === "ETIMEDOUT") throwTimedOut(err, pid, stderr, args, bound ?? timeout);
  throw gitFailure(cwd, verb ? [verb] : args, err, network);
}

/** #3826: git that lists refs or reflog entries skips one it cannot read with only a warning on stderr, its exit still 0 (or 1, a
 *  predicate's "no"), so this read looks at stderr whatever the exit and throws on that warning — the one place that matches its words.
 *  A non-zero exit throws like `git`; `bounded` bounds the call like `workerRepoGit` (ADR 0357 決定1). */
export function gitListing(cwd: string, args: string[], bounded = false): string {
  let reported: { stdout: string; stderr: string };
  try {
    reported = bounded ? runOnWorkerTree(cwd, args, undefined, undefined, undefined, gitReporting) : gitReporting(cwd, args);
  } catch (err) {
    const said = String((err as { stderr?: unknown }).stderr ?? "").trim();
    // 述語の「no」(exit 1)が stderr に何か言えば、それは答えでなく読めなかったもの
    if ((err as { status?: unknown }).status === 1 && said) throw new UnreadableRefError(`git could not read a ref in ${cwd} (${said})`, { cause: err });
    throw err;
  }
  const skipped = /^warning: ignoring (?:broken ref|dangling symref) .*$/m.exec(reported.stderr)?.[0];
  if (skipped) throw new UnreadableRefError(`git could not read a ref in ${cwd} (${skipped})`);
  return reported.stdout.trim();
}

/** ADR 0526 決定1: runs a read of `what` in `cwd` and names both when git fails on it. A host failure and a git that never ran keep their type. */
export function readingRefs<T>(cwd: string, what: string, read: () => T): T {
  try {
    return read();
  } catch (cause) {
    if (!(cause instanceof GitToolError) || typeof cause.status !== "number") throw cause;
    throw new UnreadableRefError(`git could not read ${what} in ${cwd} (${String(cause.stderr ?? "").trim() || cause.message})`, { cause });
  }
}

/** ADR 0526 決定2: every ref of a place in `format`, or a throw that names the one git could not read. No pattern: with one, git passes over
 *  a corrupt packed-refs line without a word. A dangling symref is left out as silently (決定3); `throwIfDangling` asks about one ref.
 *  `bounded` is for a workbench, whose bytes a human wrote (ADR 0357 決定1).
 *  shortcut: git says nothing about a directory under refs/ it may not open, so those refs count as absent; walk refs/ here if that happens. */
export function everyRef(cwd: string, format = "--format=%(refname)", bounded = false): string {
  return readingRefs(cwd, "a ref", () => gitListing(cwd, ["for-each-ref", format], bounded));
}

/** `"<値> <refname>"` の行の集まりを refname → 値 に。値は objectname、symref の行では `symref=<指し先>`、盤面が
 *  予告している行では `<old>|<new>`(ADR 0243 決定1)。無い側は空文字で綴る —— 作成の予告は `|<new>` になる。 */
export function refValues(snapshot: string): Map<string, string> {
  return new Map(
    snapshot
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => [line.slice(line.indexOf(" ") + 1), line.slice(0, line.indexOf(" "))]),
  );
}

/** ADR 0081: a ref's value as the baseline holds it: a symref's target (`symref=<target>`), any other ref's sha. HEAD is in no listing. */
export const REF_SNAPSHOT_FORMAT = "--format=%(if)%(symref)%(then)symref=%(symref)%(else)%(objectname)%(end) %(refname)";

/** One ref's value in `REF_SNAPSHOT_FORMAT`'s spelling, `""` for an absent one; an unreadable ref throws (ADR 0526 決定2・3). */
export function refSnapshotValue(cwd: string, ref: string): string {
  const value = readingRefs(cwd, ref, () => refValues(git(cwd, "for-each-ref", "--count=1", REF_SNAPSHOT_FORMAT, ref)).get(ref));
  if (value !== undefined) return value;
  everyRef(cwd);
  throwIfDangling(cwd, ref);
  return "";
}

/** The refs of a place whose full name starts with `prefix`, name → sha. It narrows `everyRef`, so it throws when any ref there is unreadable. */
export function refsUnder(cwd: string, prefix: string, bounded = false): Map<string, string> {
  return new Map([...refValues(everyRef(cwd, "--format=%(objectname) %(refname)", bounded))].filter(([ref]) => ref.startsWith(prefix)));
}

/** The branches under `task/` in a named place that hold any of `commits`. ADR 0427 決定1: it throws when any ref there is unreadable; the listing
 *  narrowed by commit would pass over a broken branch. */
export function taskBranchesHolding(cwd: string, commits: readonly string[], readGit = git): string[] {
  everyRef(cwd);
  return readGit(cwd, "for-each-ref", "--format=%(refname:strip=2)", ...commits.map((commit) => `--contains=${commit}`), "refs/heads/task/").split("\n").filter(Boolean);
}

/** The value of each of `refs` in a named place, `""` for an absent one. ADR 0526 決定2: "absent" is answered only when every ref of the place
 *  reads, which is asked once for all of `refs`; a ref that reads is answered as it is. An unborn HEAD is absent (決定3). `bounded` is `everyRef`'s. */
export function refsOrAbsent(cwd: string, refs: readonly string[], bounded = false): Map<string, string> {
  let confirmed = false;
  return new Map(refs.map((ref) => {
    let value = "";
    if (!readingRefs(cwd, ref, () => gitAnswers(() => (value = placeGit(bounded)(cwd, "rev-parse", "--verify", "--quiet", ref))))) {
      if (!confirmed) everyRef(cwd, undefined, bounded);
      confirmed = true;
      if (ref !== "HEAD") throwIfDangling(cwd, ref, bounded);
    }
    return [ref, value];
  }));
}

/** ADR 0357 決定1: a workbench is read within the time limit, a named place without one. */
const placeGit = (bounded: boolean) => (bounded ? workerRepoGit : git);

/** The value of a ref that has to be there, as git resolves `rev` (`<ref>` or `<ref>^{commit}`; a sha passes through). ADR 0427 決定2: when git
 *  fails and the place holds a ref it cannot read, the throw names that ref; an absent ref fails in git's own words. */
export function requiredRef(cwd: string, rev: string, readGit = git, bounded = false): string {
  return namingUnreadableRef(cwd, rev, () => readGit(cwd, "rev-parse", "--verify", rev), bounded);
}

/** Runs a read of `rev`, which has to be there; `requiredRef` says how it fails. */
function namingUnreadableRef(cwd: string, rev: string, read: () => string, bounded = false): string {
  try {
    return read();
  } catch (err) {
    // ADR 0526 決定2: a sha asks no ref
    const unreadable = err instanceof GitToolError && !/^[0-9a-f]{40,64}\b/.test(rev) ? unreadableRefIn(cwd, [rev], bounded) : undefined;
    throw unreadable ?? err;
  }
}

/** The failure that names a ref the place cannot read, or undefined when every ref there reads. ADR 0526 決定3: a symref to nowhere is in no
 *  listing, so the refs that `args`, a failed git's arguments, name (a full name, `task/<id>`, either side of `a..b`) are asked themselves; any
 *  other dangling symref does not count. A failure to ask leaves the caller with the failure it had. */
export function unreadableRefIn(cwd: string, args: readonly string[] = [], bounded = false): UnreadableRefError | undefined {
  try {
    everyRef(cwd, undefined, bounded);
    for (const name of args.flatMap((arg) => arg.split("..")).map((rev) => rev.replace(/\^\{.*$/, ""))) {
      if (/^(refs|task)\//.test(name)) throwIfDangling(cwd, name.startsWith("task/") ? `refs/heads/${name}` : name, bounded);
    }
  } catch (err) {
    if (err instanceof UnreadableRefError) return err;
  }
  return undefined;
}

/** Where the symref `ref` points, or undefined when it is not one: a detached HEAD, a plain ref, an absent ref. git also says "no" for a ref it
 *  cannot read, so a "no" is answered only once `ref` reads, or is absent while every ref does (ADR 0526 決定2). */
export function symrefTargetOf(cwd: string, ref: string, bounded = false): string | undefined {
  let target: string | undefined;
  if (!readingRefs(cwd, ref, () => gitAnswers(() => (target = placeGit(bounded)(cwd, "symbolic-ref", "-q", ref))))) refsOrAbsent(cwd, [ref], bounded);
  return target;
}

/** The refs whose full name starts with `prefix`, name → sha, where a ref whose object is missing is unreadable too: `show-ref` over every ref
 *  stops on one, and `everyRef` does not (#3826). No pattern: `show-ref` matches one against the end of a name. */
export function refsWithObjectsUnder(cwd: string, prefix: string, bounded = false): Map<string, string> {
  let refs = "";
  // exit 1: the place has no ref
  readingRefs(cwd, "a ref", () => gitAnswers(() => (refs = gitListing(cwd, ["show-ref"], bounded))));
  return new Map([...refValues(refs)].filter(([ref]) => ref.startsWith(prefix)));
}

/** ADR 0427 決定1: fetches every ref of `source` under `from` to the same name under `to`. A wildcard refspec passes over a ref git cannot read
 *  with exit 0, so every ref of `source` is read first. `fetch` is the command up to the source; `refspecs` go along. `bounded` is `everyRef`'s. */
export function fetchRefsUnder(cwd: string, fetch: readonly string[], source: string, { from, to, refspecs = [], bounded = false }: { from: string; to: string; refspecs?: readonly string[]; bounded?: boolean }): void {
  everyRef(resolve(cwd, source), undefined, bounded);
  git(cwd, ...fetch, source, `+${from}*:${to}*`, ...refspecs);
}

/** ADR 0526 決定3: a symref to nowhere is unreadable, not absent, when it is the ref being read. */
export function throwIfDangling(cwd: string, ref: string, bounded = false): void {
  let target = "";
  if (readingRefs(cwd, ref, () => gitAnswers(() => (target = placeGit(bounded)(cwd, "symbolic-ref", "--quiet", "--no-recurse", ref))))) {
    throw new UnreadableRefError(`git could not read ${ref} in ${cwd} (it is a symbolic ref to ${target}, which does not resolve: point it at a ref that exists, or delete it)`);
  }
}

/** ADR 0357 決定1: the one runner for the git the board runs on a worker's tree or repo, bounded by one constant. ADR 0364 決定3: a call
 *  inside one bounded stage runs on what remains before the stage's `deadline`, and its expiry names the constant. It spawns with `run`,
 *  or with `gitReporting` when the caller reads stderr (`gitListing`). */
function runOnWorkerTree<T = Buffer>(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  input?: string | Buffer,
  deadline = Date.now() + WORKER_TREE_GIT_TIMEOUT_MS,
  spawn = run as (cwd: string, args: string[], env: NodeJS.ProcessEnv | undefined, input: string | Buffer | undefined, timeout: number, bound: number) => T,
): T {
  const remaining = deadline - Date.now();
  // execFileSync の timeout 0 は無期限 —— 使い切った段では撃たない
  if (remaining <= 0) throw new WorkerTreeGitTimeoutError(subcommandOf(args), WORKER_TREE_GIT_TIMEOUT_MS, "");
  return spawn(cwd, args, env, input, remaining, WORKER_TREE_GIT_TIMEOUT_MS);
}

/** ADR 0357 決定1 / ADR 0364 決定3: bounded Git for worker bytes, including reads and fetches from board-owned copies. */
export function workerRepoGit(cwd: string, ...args: string[]): string {
  return runOnWorkerTree(cwd, args).toString().trim();
}

/** ADR 0357 決定1 / ADR 0462 決定3: read worker commits with the time limit, using the recorded message and parents. */
export function workerRepoGitWithoutHistoryOverrides(cwd: string, ...args: string[]): string {
  return workerRepoTextWithoutHistoryOverrides(cwd, ...args).trim();
}

/** The same read on what remains before the `deadline` that several reads share. */
export function workerRepoGitWithoutHistoryOverridesUntil(deadline: number, cwd: string, ...args: string[]): string {
  return runWithoutHistoryOverrides(boundedRunner(deadline), cwd, args).toString().trim();
}

/** The same bounded read, preserving the text's whitespace. */
export function workerRepoTextWithoutHistoryOverrides(cwd: string, ...args: string[]): string {
  return runWithoutHistoryOverrides(runOnWorkerTree, cwd, args).toString();
}

/** ADR 0364 決定3: git inside the copy-and-verify stage, all bounded by the stage's one `deadline`. */
export function workerRepoGitUntil(deadline: number, cwd: string, args: string[], input?: string | Buffer): string {
  return runOnWorkerTree(cwd, args, undefined, input, deadline).toString().trim();
}

/** Node は cwd が無いときも git が PATH に無いときも在り処を言わない「spawnSync git ENOENT」だけを投げ、それが quarantine の理由にそのまま
 *  載る(issue #2722)—— cwd が無いほうだけを在り処を名指す git の道具の失敗(ADR 0433 決定3)にする。 */
const missingCwd = (code: string | undefined, cwd: string, args: string[], cause: unknown) =>
  code === "ENOENT" && !existsSync(cwd) ? missingDirectory(args, cwd, { cause }) : undefined;

/** その失敗そのもの —— clone は cwd でなく宛先の親が無いことを、撃つ前にこれで言う(ADR 0443 決定4)。 */
export const missingDirectory = (args: string[], dir: string, options?: ErrorOptions) =>
  new GitToolError(`\`git ${subcommandOf(args)}\` cannot run: the directory ${dir} does not exist`, options);

/** The fields a failed git call carries — `execFileSync`'s, or `gitReporting`'s `status` and `stderr`. */
type GitToolFields = Pick<GitToolError, "status" | "stderr" | "stdout" | "code" | "pid">;

/** ADR 0433 決定3: 盤面の git が非零で終わった・起動できなかった・cwd が無い・exit 0 で件を落とした(ADR 0526 決定1)失敗。message と欄は `execFileSync` の失敗のまま —— 述語の答え
 *  (`status` 1)と stderr を読む手が今までどおり読む。path は持たない —— どの場所かは段の帰責が決める。 */
export class GitToolError extends Error {
  static readonly [FAILURE_FAMILY]: FailureFamily = "gitTool";
  status?: number | null;
  stderr?: Buffer | string;
  stdout?: Buffer | string;
  code?: string;
  pid?: number;
  /** 落ちた git に渡した引数 —— 人間の扉が、読めなかった ref 自身に訊く(`unreadableRefIn`)。 */
  args?: string[];
}

/** ADR 0433 決定3・5: `throwFailure` の失敗 `err` の出所 —— disk が満ちた失敗は host の失敗、残りは git の道具の失敗。元の失敗は欄に写すので
 *  cause に持たない(cwd が無い失敗だけが今までどおり持つ)。`network` は `Launch` のもの。 */
function gitFailure(cwd: string, args: string[], err: Error & GitToolFields, network: boolean): Error {
  const { message, status, stderr, stdout, code, pid } = err;
  const missing = missingCwd(code, cwd, args, err);
  if (missing) return missing;
  // 述語の「no」(exit 1)は答え —— 空き 0 を返す fs でも host の失敗にしない。空きを見るのは git が容量切れと言わない失敗だけ
  if (saysOutOfSpace(network ? { code, stderr: ownLines(stderr) } : err) || (status !== 1 && noFreeSpace(cwd))) {
    // `stderr` と `code` も持つ —— 写す段の `outOfSpace` が同じ欄で読む。staging と写す段はこの型を見て段の文で包み直す
    return Object.assign(new GitOutOfSpaceError(`the host is out of space: ${message}`), { code, stderr, ranOut: { at: cwd, resource: exhaustedAt(cwd) } });
  }
  // ADR 0441 決定4: 網に出る git の一般の失敗は git が投げたまま返す —— remote の側の失敗の型は github-auth が付ける(ADR 0443 決定1)
  return network ? err : Object.assign(new GitToolError(message), { status, stderr, stdout, code, pid, args });
}

/** ADR 0441 決定4: 網に出る git の stderr のうち手元の git の行 —— 相手が書いた行(`remote: …`、`fatal: remote error: …`)は相手の disk の話。 */
const ownLines = (stderr: Buffer | string | undefined) =>
  String(stderr ?? "").split("\n").filter((line) => !/^(remote: |fatal: remote error: )/.test(line)).join("\n");
