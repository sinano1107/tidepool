/** Host relay の入口: `host-relay.ts <config file> <secret file> <port>`。Mac では scripts/host-relay-install.sh がこれを1ファイルに束ねて
 *  launchd に載せ、VM の中では盤面が子として起こす(src/board-relay.ts)。 */
import { runHostRelay } from "../src/host-relay.js";

const [configFile, secretFile, port] = process.argv.slice(2);
try {
  runHostRelay(configFile!, secretFile!, Number(port));
} catch (err) {
  console.error(`host relay: ${(err as Error).message}`);
  process.exit(1);
}
