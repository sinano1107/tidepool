import { join } from "node:path";

/** host relay のテストが使う偽の stdio MCP の起動コマンド。 */
export const FAKE = `${process.execPath} ${join(import.meta.dirname, "fixtures", "fake-stdio-mcp.mjs")}`;

/** relay へ body をそのまま送る。 */
export const send = (url: string, authorization: string, body: string, signal?: AbortSignal) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization }, body, signal });

/** 応答の message の JSON を、relay が書いた文字のまま読む —— SDK の client は知らない欄を落としうる。 */
export async function answerOf(response: Response): Promise<string> {
  const body = await response.text();
  return body.split("\n").find((line) => line.startsWith("data: "))!.slice("data: ".length);
}

/** その pid の process が居るか。 */
export function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}
