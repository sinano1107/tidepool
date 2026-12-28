import { type ChildProcess, fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BoardHomePlaces } from "./board-home.js";
import { relayEnv } from "./host-relay.js";

const ROOT = join(import.meta.dirname, "..");

/** VM の中の relay の port。Lima は VM の loopback の port を Mac の同じ番号の loopback へ転送するので、Mac の relay の 4591
 *  (scripts/host-relay-install.sh)とは別の番号にする —— 同じなら、後から bind する方が Mac で取れない。 */
export const BOARD_RELAY_PORT = 4592;

/** host relay の共有 secret を読む。無ければ作る。 */
export function ensureRelaySecret(file: string): string {
  try {
    writeFileSync(file, `${randomBytes(32).toString("base64url")}\n`, { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const secret = readFileSync(file, "utf8").trim();
  if (!secret) throw new Error(`the host relay's shared secret file is empty — delete ${file} and run this again`);
  return secret;
}

/** 家に設定があれば、Mac と同じ host relay を盤面の子として起こす(ADR 0327 決定2)—— Mac に縛られない stdio の MCP サーバのため。
 *  relay の故障は盤面を止めない。盤面が終われば IPC が切れて relay も終わる。 */
export function startBoardRelay(
  { hostRelayConfig, hostRelaySecretFile }: Pick<BoardHomePlaces, "hostRelayConfig" | "hostRelaySecretFile">,
  port: number,
): ChildProcess | undefined {
  if (!existsSync(hostRelayConfig)) return undefined;
  const failed = (why: string) => console.error(`the board runs without its host relay (${hostRelayConfig}): ${why}`);
  try {
    ensureRelaySecret(hostRelaySecretFile);
    // shortcut: 落ちた relay を起こし直すのは盤面の次の起動。上流1つの死は relay が自分で起こし直すので、relay ごと落ちる事例が観測されたら足す
    return fork(join(ROOT, "scripts", "host-relay.ts"), [hostRelayConfig, hostRelaySecretFile, String(port)], {
      cwd: ROOT,
      env: relayEnv(),
      execArgv: ["--import", "tsx"],
    })
      .on("error", (err) => failed(err.message))
      .on("exit", (code, signal) => failed(`it ended (${signal ?? `exit code ${code}`})`));
  } catch (err) {
    failed((err as Error).message);
    return undefined;
  }
}
