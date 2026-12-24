import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "locateSkillFile", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "a missing path means the skill is not there; the rest is rethrown" },
  { fn: "codexSkillNameOf", sites: ["catch folds"], kind: "answerOnly", reason: "only parsing the frontmatter is inside: metadata that does not parse names no skill" },
  { fn: "skillDirectories", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "a missing path means no skills there; the rest is rethrown" },
  { fn: "copyUnlockedSkill", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "a missing path means the skill has no policy file; the rest is rethrown" },
] satisfies Exception[];
