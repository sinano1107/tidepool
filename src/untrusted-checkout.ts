import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readlinkSync, readSync } from "node:fs";
import { join } from "node:path";
import type { BoardRef, CheckoutOrigins, GitDirOrigins, HeadOrigin, Operation } from "./beyond-branch.js";
import { CheckoutHostError, CheckoutUnreadableError, GitOutOfSpaceError } from "./git.js";
import { WORKER_TREE_GIT_TIMEOUT_MS, WorkerGitCopyTimeoutError, WorkerTreeGitTimeoutError } from "./worker-tree-git-timeout.js";

// 盤面が信じない checkout(task の checkout と作業台)の `.git` を、git に開かせずに読む読み手(ADR 0364 決定1、ADR 0481 決定2)。

/** 盤面が信じない checkout(task の checkout と作業台)を文の主語で名指す —— 主語は呼び手が決める。 */
export type UntrustedSubject = { checkout: string; noun: string };

export const unreadable = ({ checkout, noun }: UntrustedSubject, why: string, cause?: unknown) =>
  new CheckoutUnreadableError(`${noun} at ${checkout} cannot be read: ${why}`, cause === undefined ? undefined : { cause });

/** 盤面が信じない `.git` を読む1つの有界の段: 読む checkout とその主語、段全体の上限の時刻(ADR 0364 決定3 / ADR 0357 決定1)。 */
export type UntrustedRead = UntrustedSubject & { deadline: number; ofSession?: true };

export const untrustedRead = ({ path, noun, ofSession }: { path: string; noun: string; ofSession?: true }): UntrustedRead => ({ checkout: path, noun, ofSession, deadline: Date.now() + WORKER_TREE_GIT_TIMEOUT_MS });

export function assertBeforeDeadline({ deadline }: UntrustedRead): void {
  if (Date.now() > deadline) throw new WorkerGitCopyTimeoutError(WORKER_TREE_GIT_TIMEOUT_MS);
}

/** ADR 0364 決定1: worker の `.git` の `rel` を lstat し、あれば `kind` であることを確かめる(symlink を辿らない)。 */
export function untrustedEntry(read: UntrustedRead, rel: string, kind: "directory" | "regular file"): boolean {
  const stat = lstatSync(join(read.checkout, rel), { throwIfNoEntry: false });
  if (stat && !(kind === "directory" ? stat.isDirectory() : stat.isFile())) throw unreadable(read, `${rel} is not a ${kind}`);
  return stat !== undefined;
}

export const WORKER_FILE_CHUNK = 1 << 16;

/** ADR 0364 決定1・3: lstat で regular と確かめた file を symlink を辿らずに開き(FIFO は open しない)、段の上限の時刻まで chunk ごとに
 *  読む —— sparse file はサイズでなく時間で縛り、空の file の数でも上限を越えない。Linux では開いた実体が checkout の下にあることも
 *  確かめる: 途中の dir の lstat と open の間に symlink へ差し替えられても辿った先を読まない(盤面が worker を拾う host は Linux だけ、
 *  ADR 0100 決定6)。`use` が false で読み止める。 */
export function readUntrustedFile(read: UntrustedRead, rel: string, use: (chunk: Buffer) => boolean | void): void {
  const { checkout } = read;
  assertBeforeDeadline(read);
  if (!untrustedEntry(read, rel, "regular file")) throw unreadable(read, `${rel} is missing`);
  const fd = openSync(join(checkout, rel), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw unreadable(read, `${rel} is not a regular file`);
    if (process.platform === "linux" && !readlinkSync(`/proc/self/fd/${fd}`).startsWith(`${checkout}/`)) throw unreadable(read, `${rel} resolves outside ${read.noun}`);
    const buffer = Buffer.allocUnsafe(WORKER_FILE_CHUNK);
    for (let n = readSync(fd, buffer); n > 0; n = readSync(fd, buffer)) {
      if (use(buffer.subarray(0, n)) === false) return;
      assertBeforeDeadline(read);
    }
  } finally {
    closeSync(fd);
  }
}

/** worker の text file の行のうち `pick` が値を返す最初のもの。行の長さは縛る —— 改行の無い sparse file でメモリを埋めない。 */
export function findUntrustedLine(read: UntrustedRead, rel: string, pick: (line: string) => string | undefined): string | undefined {
  let rest = "";
  let found: string | undefined;
  readUntrustedFile(read, rel, (chunk) => {
    const lines = (rest + chunk.toString("latin1")).split("\n");
    rest = lines.pop()!;
    found = lines.map(pick).find((hit) => hit !== undefined);
    if (rest.length > WORKER_FILE_CHUNK) throw unreadable(read, `${rel} has a line longer than ${WORKER_FILE_CHUNK} bytes`);
    return found === undefined;
  });
  return found ?? pick(rest);
}

/** 写しの tmp に書けない —— worker でも名前の場所でもない host の失敗(ADR 0364 決定2、pickup と同じ線)。 */
export const copyHostError = (noun: string, cause: unknown) =>
  new CheckoutHostError(`the board cannot make its copy of ${noun}'s git files: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });

/** 写す段の失敗は信じない checkout(task の checkout か作業台)の故障に包む。上限超過と host の失敗は型のまま(ADR 0357 決定2 / ADR 0364 決定2)
 *  —— disk が満ちた git は写しの host の失敗の文で包み直す(ADR 0433 決定5)。 */
export function asUntrustedFailure(subject: UntrustedSubject, cause: unknown): Error {
  if (cause instanceof GitOutOfSpaceError) return copyHostError(subject.noun, cause);
  if (cause instanceof CheckoutUnreadableError || cause instanceof WorkerTreeGitTimeoutError || cause instanceof CheckoutHostError) return cause;
  return unreadable(subject, cause instanceof Error ? cause.message : String(cause), cause);
}

export const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** worker の text file の行を全部(行の長さは `findUntrustedLine` と同じく縛る)。 */
function untrustedLines(read: UntrustedRead, rel: string): string[] {
  const lines: string[] = [];
  findUntrustedLine(read, rel, (line) => void lines.push(line));
  return lines.at(-1) === "" ? lines.slice(0, -1) : lines;
}

/** `findUntrustedLine` は byte を latin1 で読む(行の長さを byte で縛る)—— ref の名前は git が書いた UTF-8 で読み直す。 */
export const utf8 = (latin1: string) => Buffer.from(latin1, "latin1").toString("utf8");

/** ref の file の値: sha か symref の先。ほかは読めない。 */
function untrustedRefValue(read: UntrustedRead, rel: string): HeadOrigin {
  const line = utf8(findUntrustedLine(read, rel, (line) => line) ?? "");
  if (OID.test(line)) return { sha: line };
  if (line.startsWith("ref: refs/")) return { symref: line.slice("ref: ".length) };
  throw unreadable(read, `${rel} is not a ref`);
}

/** ref の名前 → 値(sha か symref)。 */
type RefValues = Map<string, HeadOrigin>;

/** `dir` の下の `under` から loose の ref を名前 → 値で集める。`.lock` は git の書きかけで ref ではない。 */
function untrustedLooseRefs(read: UntrustedRead, dir: string, under: string, refs: RefValues): void {
  assertBeforeDeadline(read);
  if (!untrustedEntry(read, `${dir}/${under}`, "directory")) return;
  for (const name of readdirSync(join(read.checkout, dir, under)).filter((name) => !name.endsWith(".lock"))) {
    const rel = `${dir}/${under}/${name}`;
    if (lstatSync(join(read.checkout, rel)).isDirectory()) untrustedLooseRefs(read, dir, `${under}/${name}`, refs);
    else refs.set(`${under}/${name}`, untrustedRefValue(read, rel));
  }
}

/** symref を先の ref の sha まで辿る —— git と同じく5段で止め、着かなければ commit が無い。 */
function resolvedSha(refs: RefValues, value: HeadOrigin, depth = 0): string | undefined {
  if (value.sha !== undefined || value.symref === undefined || depth === 5) return value.sha;
  const next = refs.get(value.symref);
  return next && resolvedSha(refs, next, depth + 1);
}

const OPERATION_MARKS = [["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"]] as const;

/** ADR 0481 決定1・2: git dir `dir`(`.git` か `.git/worktrees/<name>`)の HEAD・見える ref・進行中の操作。`shared` は `dir` の loose の ref の下に
 *  見える ref —— 本体では packed-refs、linked worktree では本体の ref(loose は symref でも同じ名前を覆う)。 */
function untrustedGitDirOrigins(read: UntrustedRead, dir: string, shared: RefValues = new Map()): GitDirOrigins & { values: RefValues } {
  const values = new Map(shared);
  untrustedLooseRefs(read, dir, "refs", values);
  const value = untrustedRefValue(read, `${dir}/HEAD`);
  const sha = resolvedSha(values, value);
  const head = { ...value, ...(sha !== undefined && { sha }) };
  const operations: { operation: Operation; shas: string[] }[] = [];
  for (const [mark, operation] of OPERATION_MARKS) {
    if (!untrustedEntry(read, `${dir}/${mark}`, "regular file")) continue;
    const shas = untrustedLines(read, `${dir}/${mark}`);
    if (!shas.every((sha) => OID.test(sha))) throw unreadable(read, `${dir}/${mark} is not a list of object names`);
    operations.push({ operation, shas });
  }
  // 複数の commit の cherry-pick / revert は、止まった1つを `git commit` で解くと印の file が消え、sequencer だけが残る —— git status は途中と言う
  if (!operations.some(({ operation }) => operation === "cherry-pick" || operation === "revert") && untrustedEntry(read, `${dir}/sequencer`, "directory")) {
    const todo = untrustedEntry(read, `${dir}/sequencer/todo`, "regular file") ? findUntrustedLine(read, `${dir}/sequencer/todo`, (line) => line) : undefined;
    operations.push({ operation: todo?.startsWith("revert") ? "revert" : "cherry-pick", shas: [] });
  }
  if (untrustedEntry(read, `${dir}/rebase-merge`, "directory")) operations.push({ operation: "rebase", shas: [] });
  if (untrustedEntry(read, `${dir}/rebase-apply`, "directory")) {
    operations.push({ operation: untrustedEntry(read, `${dir}/rebase-apply/applying`, "regular file") ? "am" : "rebase", shas: [] });
  }
  const refs = new Map([...values].flatMap(([name, { sha }]) => (sha === undefined ? [] : [[name, sha] as const])));
  return { head, refs, operations, values };
}

/** ADR 0481 決定1・2: checkout の起点を `readUntrustedTip` と同じ規律で読む —— git に worker の `.git` を開かせない。packed-refs の行が
 *  壊れていれば読めない(#3826 —— git は黙って飛ばす)。loose の ref が packed-refs の同じ名前に勝つ。symref は先の ref が数えるので起点に持たない。
 *  ただし盤面が書いた名前の symref は解いた値を数え、名前と値の両方で除外する(ADR 0481 決定6)。
 *  linked worktree の見える ref は本体の ref を含む(在るかを確かめるだけで、項目にはしない)。
 *  shortcut: ref と行をメモリに全部持ち、縛るのは段の上限の時刻だけ —— ref が数十万に積まれた checkout が出れば件数でも縛る。 */
export function readCheckoutOrigins(read: UntrustedRead, boardRefs: readonly BoardRef[] = []): CheckoutOrigins {
  if (!untrustedEntry(read, ".git", "directory")) throw new CheckoutUnreadableError(`${read.noun} at ${read.checkout} has no git repository`);
  const packed: RefValues = new Map();
  if (untrustedEntry(read, ".git/packed-refs", "regular file")) {
    for (const line of untrustedLines(read, ".git/packed-refs").map(utf8)) {
      if (line.startsWith("#") || (line.startsWith("^") && OID.test(line.slice(1)))) continue;
      const [oid, name, ...rest] = line.split(" ");
      if (!OID.test(oid ?? "") || !name?.startsWith("refs/") || rest.length > 0) throw unreadable(read, `.git/packed-refs has a line that is not a packed ref: ${line}`);
      packed.set(name, { sha: oid! });
    }
  }
  const { values, ...main } = untrustedGitDirOrigins(read, ".git", packed);
  for (const { ref } of boardRefs) {
    const alias = values.get(ref);
    if (alias?.symref === undefined) continue;
    const sha = resolvedSha(values, alias);
    if (sha !== undefined) main.refs.set(ref, sha);
  }
  const stash: string[] = [];
  if (untrustedEntry(read, ".git/logs/refs/stash", "regular file")) {
    for (const line of untrustedLines(read, ".git/logs/refs/stash")) {
      const [, sha] = line.split(" ");
      if (!OID.test(sha ?? "")) throw unreadable(read, `.git/logs/refs/stash has a line that is not a reflog entry: ${line}`);
      if (!/^0+$/.test(sha!)) stash.unshift(sha!);
    }
  }
  const worktrees: CheckoutOrigins["worktrees"] = [];
  if (untrustedEntry(read, ".git/worktrees", "directory")) {
    for (const name of readdirSync(join(read.checkout, ".git", "worktrees")).sort()) {
      untrustedEntry(read, `.git/worktrees/${name}`, "directory");
      const { values: _, ...worktree } = untrustedGitDirOrigins(read, `.git/worktrees/${name}`, values);
      worktrees.push({ name, ...worktree });
    }
  }
  return { ...main, stash, worktrees };
}
