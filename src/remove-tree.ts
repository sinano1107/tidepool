import { chmodSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { QUIETLY, settleFailure } from "./unattended-failure.js";

/** 盤面がディレクトリの木を消す1つの手(ADR 0486 決定2)。mode のせいで消せなければ(`EACCES` / `EPERM`)、木の中のディレクトリに所有者の
 *  rwx を足して同期に消し直す(決定3)。失敗は呼び手へ投げ、扱いは呼び手が持つ。`maxRetries` は呼び手が `rmSync` へ渡す option。 */
export function removeTree(path: string, options: { maxRetries?: number } = {}): void {
  const remove = () => rmSync(path, { recursive: true, force: true, ...options });
  try {
    remove();
  } catch (err) {
    if (!["EACCES", "EPERM"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    try {
      addOwnerPermissions(path);
    } catch (modeErr) {
      settleFailure("quietHand", modeErr, QUIETLY); // 呼び手へは削除の失敗を返す —— 足せなかったところは消し直しが名指す
    }
    remove();
  }
}

/** ADR 0486 決定2: `lstat` で実体と分かったディレクトリだけに所有者の rwx を足し、足してから中を辿る(mode 000 も上から開く)。symlink は
 *  辿らず、ファイルの mode は変えず、木の根より上の親には触れない。 */
function addOwnerPermissions(dir: string): void {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return;
  chmodSync(dir, (stat.mode & 0o7777) | 0o700);
  for (const name of readdirSync(dir)) addOwnerPermissions(join(dir, name));
}
