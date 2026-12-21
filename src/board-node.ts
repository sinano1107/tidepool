import { readFileSync } from "node:fs";

/** ADR 0520 決定3: 盤面の node の版の宣言(checkout の `.nvmrc`)。ADR 0186 の CLI の版と同じく module の位置から読む。 */
export function declaredBoardNode(): string {
  return readFileSync(new URL("../.nvmrc", import.meta.url), "utf8").trim();
}

/** ADR 0520 決定3: 実行中の node の版(`process.versions.node`)と宣言の完全一致。一致すれば null、外れれば両方の版と
 *  呼び手が渡す入れ方。入れ方は場所で違う(開発の Mac は nvm、盤面の host は nvm を持たない)。 */
export function boardNodeMismatch(running: string, declared: string, howToInstall: string): string | null {
  return running === declared ? null : `Node ${running} is running, but this checkout's .nvmrc declares Node ${declared}. ${howToInstall}`;
}
