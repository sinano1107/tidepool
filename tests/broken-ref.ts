import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkspaceConfig } from "../src/workspace.js";
import { git } from "./harness.js";

// The ways one ref of a place can break (ADR 0427 / ADR 0526). What git itself answers to each is in #3913.

/** Breaks `ref` in a place; the result repairs it by hand. */
export type Break = (workspace: Pick<WorkspaceConfig, "path">, ref: string) => () => void;

const looseHolding = (content: string): Break => ({ path }, ref) => {
  const sha = git(path, "rev-parse", ref);
  const file = join(path, ".git", ref);
  writeFileSync(file, content);
  return () => writeFileSync(file, `${sha}\n`);
};

const withoutPermission: Break = ({ path }, ref) => {
  const file = join(path, ".git", ref);
  chmodSync(file, 0o000);
  return () => chmodSync(file, 0o644);
};

/** Packs every ref and spoils the sha on the line of `ref`. */
export const packedLine: Break = ({ path }, ref) => {
  git(path, "pack-refs", "--all");
  const packed = join(path, ".git", "packed-refs");
  const whole = readFileSync(packed, "utf8");
  writeFileSync(packed, whole.replace(new RegExp(`^[0-9a-f]+ ${ref}$`, "m"), `zzzz ${ref}`));
  return () => writeFileSync(packed, whole);
};

export const danglingSymref: Break = ({ path }, ref) => {
  const sha = git(path, "rev-parse", ref);
  git(path, "symbolic-ref", ref, "refs/heads/gone");
  return () => void git(path, "update-ref", "--no-deref", ref, sha);
};

export const garbage = looseHolding("garbage\n");

/** The damage to a loose ref, whichever ref it is. */
export const BROKEN_LOOSE: Array<[form: string, breaks: Break]> = [
  ["ゴミの入った loose ref", garbage],
  ["空の loose ref", looseHolding("")],
  // root reads a file without permission, so nothing breaks
  ...(process.getuid?.() === 0 ? [] : [["権限で読めない loose ref", withoutPermission] satisfies [string, Break]]),
];
