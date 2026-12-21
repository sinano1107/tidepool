/** 本文を中の backtick の列より長い fence で包む —— 包んだ文の見出しや fence が外の節と混ざらない。 */
export function fenced(text: string, info = ""): string {
  const fence = "`".repeat(Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length)) + 1);
  return `${fence}${info}\n${text}\n${fence}`;
}
