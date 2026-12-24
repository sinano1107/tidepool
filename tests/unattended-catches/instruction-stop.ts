import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "judgeIntakeInstructions>readInput", sites: ["catch folds; rewraps; rethrows", "catch rewraps; rethrows"], kind: "answerOnly", reason: "git's exit 128 in the named place means reading the same input from the verified copy, and there it means that the first failure stands; the rest is rethrown (ADR 0425 決定1)" },
] satisfies Exception[];
