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

/** ADR 0520 決定2・5: worker のコマンドが走る道具立ての node の置き場。`scripts/install-toolchain-node.sh` が入れる dir。 */
export const TOOLCHAIN_NODE_DIR = "/usr/local/lib/tidepool/toolchain-node";
export const TOOLCHAIN_NODE = `${TOOLCHAIN_NODE_DIR}/bin/node`;

/** 値を shell の1単語にする。 */
export const shellWord = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;

/** ADR 0520 決定2: 盤面が worker の中に置く hook の shell のコマンド —— 盤面の node を絶対 path で起こす(PATH の node は道具立てのもの)。 */
export const boardNodeCommand = (...args: string[]) => [process.execPath, ...args].map(shellWord).join(" ");
