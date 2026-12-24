import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { DomainError } from "./domain-error.js";
import { tryRead } from "./unattended-failure.js";
import { WORKER_TREE_GIT_TIMEOUT_MS } from "./worker-tree-git-timeout.js";

// ADR 0485 決定3: 盤面が持つ checkout は、盤面が lstat で読んだ file の一覧と中身として人間に見せる —— git は使わない。

/** 一覧の件数の上限の初期値。 */
const HELD_LIST_LIMIT = 5_000;
/** 1 file の中身の上限の初期値 —— 超えれば先頭だけ。 */
const HELD_CONTENT_LIMIT = 256 * 1024;

/** 一覧の1行: checkout からの相対の path、lstat の大きさ、種類。 */
type HeldEntry = { path: string; size: number; kind: "file" | "symlink" | "other" };

/** 盤面が持つ checkout を lstat で歩いた一覧 —— symlink は辿らず、`.git` という名前の entry(本体と入れ子)の下は出さず、ignore の規則は見ない。
 *  件数か時間(ADR 0357 と同じ上限)で止まったか、読めない dir があれば `complete` が偽。 */
export function listHeldCheckout(checkout: string): { entries: HeldEntry[]; complete: boolean } {
  const deadline = Date.now() + WORKER_TREE_GIT_TIMEOUT_MS;
  const entries: HeldEntry[] = [];
  let complete = true;
  const pending = [""];
  while (pending.length > 0) {
    const dir = pending.shift()!;
    const names = tryRead("heldCheckoutFiles", () => readdirSync(join(checkout, dir)).sort());
    if (!names.ok) {
      complete = false;
      continue;
    }
    for (const name of names.value) {
      if (name === ".git") continue;
      if (entries.length >= HELD_LIST_LIMIT || Date.now() > deadline) return { entries, complete: false };
      const path = dir === "" ? name : `${dir}/${name}`;
      const read = tryRead("heldCheckoutFiles", () => lstatSync(join(checkout, path), { throwIfNoEntry: false }));
      if (!read.ok) {
        // x の無い dir の下(EACCES)—— 読めない dir と同じく数えず、一覧を下限にする
        complete = false;
        continue;
      }
      const stat = read.value;
      if (stat === undefined) continue;
      if (stat.isDirectory()) pending.push(path);
      else entries.push({ path, size: stat.size, kind: stat.isFile() ? "file" : stat.isSymbolicLink() ? "symlink" : "other" });
    }
  }
  return { entries, complete };
}

/** 一覧の regular file の数と合計の大きさ(`task_checkout_held` が記録する)—— 一覧が止まれば下限(`at_least`)。 */
export function countHeldCheckout(checkout: string): { files: number; bytes: number; at_least: boolean } {
  const { entries, complete } = listHeldCheckout(checkout);
  const files = entries.filter(({ kind }) => kind === "file");
  return { files: files.length, bytes: files.reduce((sum, { size }) => sum + size, 0), at_least: !complete };
}

/** 1 file の中身: binary(先頭に NUL を持つ)なら大きさだけ、ほかは UTF-8 として読み、UTF-8 でない byte は置き換え文字にする。 */
type HeldFile = { path: string; size: number; binary: boolean; truncated: boolean; content?: string };

/** `path` の中身を読む —— 一覧が出した regular file の path だけを受ける(worker が作った symlink を経由して checkout の外を読ませない)。
 *  途中の dir も lstat で dir と確かめ、file は `O_NOFOLLOW` で開いて開いた実体が regular file であることを確かめる。 */
export function readHeldFile(checkout: string, path: string): HeldFile {
  if (!listHeldCheckout(checkout).entries.some((entry) => entry.path === path && entry.kind === "file")) {
    throw new DomainError(`${JSON.stringify(path)} is not a regular file in the list of the held task checkout`);
  }
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) {
    if (!lstatSync(join(checkout, ...parts.slice(0, i)), { throwIfNoEntry: false })?.isDirectory()) throw new DomainError(`${JSON.stringify(path)} is not inside the held task checkout`);
  }
  const fd = openSync(join(checkout, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new DomainError(`${JSON.stringify(path)} is not a regular file`);
    const buffer = Buffer.alloc(Math.min(stat.size, HELD_CONTENT_LIMIT));
    let read = 0;
    for (let n = -1; n !== 0 && read < buffer.length; read += n) n = readSync(fd, buffer, read, buffer.length - read, read);
    const head = buffer.subarray(0, read);
    // git と同じ見分け方: 先頭 8000 byte に NUL があれば binary
    const binary = head.subarray(0, 8000).includes(0);
    return { path, size: stat.size, binary, truncated: stat.size > read, ...(!binary && { content: new TextDecoder("utf-8").decode(head) }) };
  } finally {
    closeSync(fd);
  }
}
