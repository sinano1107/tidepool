import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "readMoonshotApiKey", sites: ["catch folds"], kind: "typesAtSource", reason: "a key that cannot be read is thrown as the missing key's type below" },
  { fn: "scanCheckoutSubagentNames>walk", sites: ["catch folds"], kind: "answerOnly", reason: "only parsing the frontmatter is inside: what does not parse is noted" },
] satisfies Exception[];
