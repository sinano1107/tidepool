import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "sandboxRuntimeBoardSandbox", sites: ["on error folds", "on error folds"], kind: "agentVerb", reason: "a sandbox process that did not start, and a write to one that ended: both reach the verb that waits for it as the reason the board sandbox ended" },
] satisfies Exception[];
