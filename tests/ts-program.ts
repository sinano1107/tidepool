/** The TS programs the static checks read (ADR 0404 決定5): a fixture's, and the one of `src`. */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, lib: ["lib.es2022.d.ts"], strict: true, types: [], noEmit: true };
// lib の .d.ts は fixture ごとに parse し直すと遅いので、program を跨いで使い回す
const libFiles = new Map<string, ts.SourceFile | undefined>();

/** `files` は path → 本文。path は絶対 path で、互いを相対 path で import してよい。 */
export function programOf(files: Record<string, string>): ts.Program {
  const host = ts.createCompilerHost(options);
  const defaultGetSourceFile = host.getSourceFile;
  host.getSourceFile = (fileName, languageVersion) => {
    const source = files[fileName];
    if (source !== undefined) return ts.createSourceFile(fileName, source, languageVersion);
    if (!libFiles.has(fileName)) libFiles.set(fileName, defaultGetSourceFile(fileName, languageVersion));
    return libFiles.get(fileName);
  };
  const defaultFileExists = host.fileExists;
  host.fileExists = (fileName) => fileName in files || defaultFileExists(fileName);
  // The fixture's directory is not on the disk, and a host that can say so stops resolving the files' imports of each other
  host.directoryExists = undefined;
  return ts.createProgram(Object.keys(files), options, host);
}

export const root = fileURLToPath(new URL("..", import.meta.url));

export function srcProgram(): ts.Program {
  const config = ts.getParsedCommandLineOfConfigFile(join(root, "tsconfig.json"), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
  if (!config) throw new Error("tsconfig.json did not parse");
  const sources = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts"))
    .map((name) => join(root, "src", name));
  return ts.createProgram(sources, config.options);
}

/** The symbol of the value an identifier stands for: in `{ now }` it is the variable's, where the checker answers with the property's. */
export function valueSymbolOf(checker: ts.TypeChecker, id: ts.Node): ts.Symbol | undefined {
  return ts.isShorthandPropertyAssignment(id.parent) ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
}
