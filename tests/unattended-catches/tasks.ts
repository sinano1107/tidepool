import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "directCancelDiscards", sites: ["catch folds; rethrows"], kind: "humanDoor", reason: "what the human surfaces show before a direct cancel" },
  { fn: "assertReviewFieldsTakeEffectWithCopy", sites: ["catch rewraps; rethrows"], kind: "typesAtSource", reason: "adds to a refusal, where it is thrown, that the assignee was copied from the lineage (ADR 0459 決定1); the rest is rethrown" },
  { fn: "recipientCandidates", sites: ["catch reads RegistryUnreadableError; rethrows"], kind: "humanDoor", reason: "the display and the answer of the recipient question (ADR 0459 決定5)" },
] satisfies Exception[];
