import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "repositoryLabel", sites: ["catch folds"], kind: "answerOnly", reason: "only parsing the URL can fail inside, the label is built from its parts: a URL that does not parse gets a fixed label" },
] satisfies Exception[];
