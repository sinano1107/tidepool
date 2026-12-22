/** 値を shell の1単語にする。 */
export const shellWord = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;

/** ADR 0520 決定2: 盤面が worker の中に置く hook の shell のコマンド —— 盤面の node を絶対 path で起こす(PATH の node は道具立てのもの)。 */
export const boardNodeCommand = (...args: string[]) => [process.execPath, ...args].map(shellWord).join(" ");
