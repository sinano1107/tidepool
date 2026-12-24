import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "assertRegistryAgent", sites: ["catch rewraps"], kind: "humanDoor", reason: "a change of the execution settings checks that the agent exists" },
  { fn: "settleStaleProposals>notSeenGone", sites: ["catch folds"], kind: "notMoved", ticket: 5085, reason: "folds a failed read" },
] satisfies Exception[];
