import { readFileSync } from "node:fs";
import { join } from "node:path";

/** ADR 0520 決定3: 盤面の node の版の宣言(checkout の `.nvmrc`)。 */
export function declaredBoardNode(repoRoot: string): string {
  return readFileSync(join(repoRoot, ".nvmrc"), "utf8").trim();
}

/** ADR 0520 決定3: 実行中の node の版(`process.versions.node`)と宣言の完全一致。一致すれば null、外れれば両方の版と入れ方。
 *  盤面の起動(`main.ts`)とテストの preflight が共有する。 */
export function boardNodeMismatch(running: string, declared: string): string | null {
  return running === declared
    ? null
    : `Node ${running} is running, but this checkout's .nvmrc declares Node ${declared}. ` +
        "Install and switch to the declared version (`nvm install && nvm use` in the checkout), then run the command again.";
}
