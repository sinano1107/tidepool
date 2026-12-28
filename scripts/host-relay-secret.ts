/** 盤面の家にある host relay の共有 secret を stdout に出す。無ければ作る。scripts/host-relay-install.sh が Mac へ運ぶのに撃つ。 */
import { BoardHomeMissingError, requireBoardHome, resolveBoardPlaces } from "../src/board-home.js";
import { ensureRelaySecret } from "../src/board-relay.js";

try {
  const { home, hostRelaySecretFile } = resolveBoardPlaces(process.env);
  requireBoardHome(home);
  console.log(ensureRelaySecret(hostRelaySecretFile));
} catch (err) {
  if (!(err instanceof BoardHomeMissingError)) throw err;
  process.stderr.write(`Error: ${err.message}\n`);
  process.exitCode = 1;
}
