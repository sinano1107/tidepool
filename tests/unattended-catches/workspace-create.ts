import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "readHeadRepoIdAndParent", sites: ["catch reads GhVersionError; rewraps"], kind: "humanDoor", reason: "the door that sets a head repo" },
  { fn: "writeHeadRepo", sites: ["catch rewraps; rethrows", "catch folds"], kind: "humanDoor", reason: "the door that sets a head repo" },
  { fn: "sendTaskBranches", sites: ["catch folds", "catch reads UnreadableRefError; folds; rewraps"], kind: "humanDoor", reason: "the door that sets a head repo" },
  { fn: "publishWorkspace", sites: ["catch reads UnreadableRefError; rethrows"], kind: "humanDoor", reason: "the door that publishes a workspace" },
  { fn: "pushAndDeclareRepo", sites: ["catch folds; rethrows"], kind: "humanDoor", reason: "the door that publishes a workspace" },
  { fn: "pushAndDeclareRepo>publish", sites: ["catch rewraps; rethrows"], kind: "humanDoor", reason: "the door that publishes a workspace" },
  { fn: "pushAndDeclareRepo>publish>attempt", sites: ["catch folds"], kind: "humanDoor", reason: "the door that publishes a workspace" },
  { fn: "settingsDeclareHooks", sites: ["catch folds"], kind: "humanDoor", reason: "the door that registers a workspace" },
  { fn: "settingsTracked", sites: ["catch folds"], kind: "humanDoor", reason: "the door that registers a workspace" },
  { fn: "settingsPlaced", sites: ["catch folds"], kind: "humanDoor", reason: "the door that registers a workspace" },
  { fn: "hasSubagentDefinitions", sites: ["catch folds"], kind: "humanDoor", reason: "the door that registers a workspace" },
  { fn: "liveCheckoutSignals", sites: ["catch folds", "catch folds"], kind: "humanDoor", reason: "the door that registers a workspace" },
  { fn: "unhideableSettingsWarning", sites: ["catch folds"], kind: "humanDoor", reason: "the door that registers a workspace" },
  { fn: "whyUnfinished", sites: ["catch reads GitDirNotADirectoryError, NoOwnGitDirError, ShallowRepositoryError, UnreadableRefError; rethrows"], kind: "humanDoor", reason: "the door that registers a workspace" },
  { fn: "assertUsableRepository", sites: ["catch rewraps"], kind: "humanDoor", reason: "the door that registers a workspace" },
] satisfies Exception[];
