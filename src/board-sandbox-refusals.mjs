// Tells the board which destinations the board sandbox's proxy refused (ADR 0490). What is in the sandbox writes to the helper's stdout and stderr,
// so this goes over a pipe of its own. Nothing in the sandbox holds that pipe: node marks every descriptor it was started with close-on-exec.
// Plain JavaScript for the same reason as board-sandbox-helper.mjs.
import { writeSync } from "node:fs";

const PIPE = 3;
/** A program in the sandbox can have any number of hosts refused as fast as it likes. This many are told at once, each the first time it is refused;
 *  everything else waits for the next line, one each TELL_MS, and a line names no more than this many. */
const HOSTS = 100;
const TELL_MS = 100;

/** Counts one refusal. A line is [[host, times], …] since the line before; the host null stands for those past HOSTS. */
export function tellRefusals() {
  const met = new Set();
  let untold = new Map();
  let timer;
  const tell = () => {
    clearTimeout(timer);
    timer = undefined;
    const line = JSON.stringify([...untold]);
    untold = new Map();
    writeSync(PIPE, `${line}\n`); // synchronous: it reaches the board even if this process is killed next
  };
  return (host) => {
    const atOnce = !met.has(host) && met.size < HOSTS;
    const name = untold.has(host) || untold.size < HOSTS ? host : null;
    untold.set(name, (untold.get(name) ?? 0) + 1);
    if (!atOnce) {
      timer ??= setTimeout(tell, TELL_MS);
      return;
    }
    met.add(host);
    tell();
  };
}
