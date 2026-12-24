import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "boardCallSetting", sites: ["catch folds"], kind: "ownedByAnotherAdr", reason: "the Retrospective: why no Board call can be made at all, which is not a failed one and is not counted (ADR 0164 決定3)" },
  { fn: "fireSpan", sites: ["catch folds"], kind: "ownedByAnotherAdr", reason: "the Retrospective: this function owns the span, and every throw in it is a fired call that failed (ADR 0336 決定1・3)" },
  { fn: "fireAndForget", sites: [".catch folds"], kind: "ownedByAnotherAdr", reason: "the Retrospective: what reaches it is a board bug outside the span, which goes to the console (ADR 0336 決定3)" },
  { fn: "decidedSkip", sites: ["catch folds; rethrows"], kind: "ownedByAnotherAdr", reason: "the Retrospective: a decided skip is outside the span, and the rest passes on to the sweep's console (ADR 0336 決定1・3)" },
] satisfies Exception[];
