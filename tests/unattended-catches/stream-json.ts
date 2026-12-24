import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "parseStreamLine", sites: ["catch folds"], kind: "answerOnly", reason: "only JSON.parse is inside: a line that does not parse is no event" },
] satisfies Exception[];
