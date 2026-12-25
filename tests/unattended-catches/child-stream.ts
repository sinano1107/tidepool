import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "sendInput", sites: ["on error folds", "catch folds"], kind: "conformsOutOfSight", reason: "gives its caller's callback the failed write, wrapped in an `Error` when what was thrown is not one, or its own `Error` when there is no stdin; both callers (`sendWorkerPrompt`, a Board call's `run`) hand it to the table" },
] satisfies Exception[];
