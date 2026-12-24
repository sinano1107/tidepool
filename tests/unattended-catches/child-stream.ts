import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "sendInput", sites: ["on error folds", "catch folds"], kind: "conformsOutOfSight", reason: "gives a failed write to its caller's callback, as it was thrown; both callers (`sendWorkerPrompt`, a Board call's `run`) hand it to the table" },
] satisfies Exception[];
