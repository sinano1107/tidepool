import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "readNext", sites: ["catch folds"], kind: "answerOnly", reason: "only decoding the cursor is inside: one that does not parse is refused below" },
] satisfies Exception[];
