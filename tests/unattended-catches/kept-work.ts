import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "readKeptWork", sites: ["catch reads WorkerTreeGitTimeoutError; rethrows"], kind: "humanDoor", reason: "only the WebUI's read of kept work runs it; it says the time limit with the kept work as the subject, not the worker's tree, and the rest is rethrown to the door" },
  { fn: "forkSourceForReading", sites: ["catch reads NoReturnLineageError; rethrows"], kind: "humanDoor", reason: "only the WebUI's read of kept work runs it; a task with no branch to return to has no fork source, and a human still reads its work; the rest is rethrown to the door" },
] satisfies Exception[];
