import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkspaceConfig } from "../src/workspace.js";
import { git } from "./harness.js";

/** The branch most forms break: neither the first ref of its place nor the last. */
export const KEEP = "refs/heads/keep";

/** Breaks `ref` in a place; the result repairs it by hand. */
export type Break = (workspace: Pick<WorkspaceConfig, "path">, ref: string) => () => void;

export const looseHolding = (content: string): Break => ({ path }, ref) => {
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
const packedLine: Break = ({ path }, ref) => {
  git(path, "pack-refs", "--all");
  const packed = join(path, ".git", "packed-refs");
  const whole = readFileSync(packed, "utf8");
  writeFileSync(packed, whole.replace(new RegExp(`^[0-9a-f]+ ${ref}$`, "m"), `zzzz ${ref}`));
  return () => writeFileSync(packed, whole);
};

const danglingSymref: Break = ({ path }, ref) => {
  const sha = git(path, "rev-parse", ref);
  git(path, "symbolic-ref", ref, "refs/heads/gone");
  return () => void git(path, "update-ref", "--no-deref", ref, sha);
};

type Damage = [form: string, ref: string, breaks: Break];

/** The damage that makes the whole place unreadable, whichever of its refs is read. */
export const BROKEN: Damage[] = [
  ["ゴミの入った loose ref", KEEP, looseHolding("garbage\n")],
  ["空の loose ref", KEEP, looseHolding("")],
  // root reads a file without permission, so nothing breaks
  ...(process.getuid?.() === 0 ? [] : [["権限で読めない loose ref", KEEP, withoutPermission] satisfies Damage]),
  ["packed-refs の先頭の壊れた行", "refs/heads/aaa", packedLine],
  ["packed-refs の途中の壊れた行", KEEP, packedLine],
];
export const DANGLING: Damage = ["行き先の無い symref", KEEP, danglingSymref];

/** For a test that picks the ref: git passes over the first form with a warning, and over the second, on the first of the refs asked for, without a word. */
export const FORMS: [form: string, breaks: Break][] = [
  ["ゴミの入った loose ref", looseHolding("garbage\n")],
  ["packed-refs の壊れた行", packedLine],
];
