import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "directCancelDiscards", sites: ["catch folds; rethrows"], kind: "humanDoor", reason: "what the human surfaces show before a direct cancel" },
  { fn: "assertReviewFieldsTakeEffectWithCopy", sites: ["catch rewraps; rethrows"], kind: "notMoved", ticket: 5094, reason: "rewraps the failure" },
  { fn: "recipientCandidates", sites: ["catch reads RegistryUnreadableError; rethrows"], kind: "humanDoor", reason: "the display and the answer of the recipient question (ADR 0459 決定5)" },
] satisfies Exception[];
