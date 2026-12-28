import { join } from "node:path";
import ts from "typescript";
import { carriesMark, isFunction, mayReadClass, pathOf, type UntabledSite, walk } from "./unattended-catch-guard.js";

const namesKind = (type: ts.Type): boolean => carriesMark(type, "REGISTRY_DOOR_REFUSAL");

/** ADR 0538 決定7 (a): the error classes `files` declare that neither name the kind of a registry door refusal nor inherit one. */
export function findUnnamedRefusals(program: ts.Program, root: string, files: string[]): UntabledSite[] {
  const checker = program.getTypeChecker();
  const isError = (type: ts.Type): boolean => type.symbol?.getName() === "Error" || (type.getBaseTypes() ?? []).some(isError);
  return sitesIn(program, root, files, (node) => {
    if (!ts.isClassLike(node)) return undefined;
    const { symbol } = checker.getTypeAtLocation(node);
    if (!isError(checker.getDeclaredTypeOfSymbol(symbol)) || namesKind(checker.getTypeOfSymbol(symbol))) return undefined;
    const name = node.name ?? (node.parent as Partial<ts.NamedDeclaration>).name;
    return { fn: name?.getText() ?? "<anonymous>", site: "names no kind" };
  });
}

/** ADR 0538 決定7 (b): where `files` look at a class that names the kind of a registry door refusal. A base class that names none (`DomainError`), a
 *  helper of another module and a comparison of `error.name` are not seen. */
export function findKindedClassReads(program: ts.Program, root: string, files: string[]): UntabledSite[] {
  const checker = program.getTypeChecker();
  return sitesIn(program, root, files, (node) => {
    if (!ts.isIdentifier(node) || !mayReadClass(node)) return undefined;
    const type = checker.getTypeAtLocation(node);
    if (!namesKind(type)) return undefined;
    // A variable that holds the class is no second read: the class is named where the variable gets it
    const symbol = checker.getSymbolAtLocation(node)!;
    const named = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    return named === type.symbol ? { fn: doorOf(node), site: `reads ${named.getName()}` } : undefined;
  });
}

/** The route or tool whose handler `node` is in, `post /workspaces`; outside of any, the named functions around it. */
function doorOf(node: ts.Node): string {
  let door: string | undefined;
  for (let at = node; at.parent; at = at.parent) {
    const { parent } = at;
    if (!isFunction(at) || !ts.isCallExpression(parent) || !ts.isPropertyAccessExpression(parent.expression)) continue;
    const [path] = parent.arguments;
    if (path && ts.isStringLiteralLike(path)) door = `${parent.expression.name.text} ${path.text}`;
  }
  return door ?? pathOf(node);
}

function sitesIn(program: ts.Program, root: string, files: string[], siteAt: (node: ts.Node) => Pick<UntabledSite, "fn" | "site"> | undefined): UntabledSite[] {
  return files.flatMap((file) => {
    const sourceFile = program.getSourceFile(join(root, file));
    if (!sourceFile) throw new Error(`${file} is gone; name the module that took its place`);
    const found: UntabledSite[] = [];
    walk(sourceFile, (node) => {
      const site = siteAt(node);
      if (site) found.push({ file, line: sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1, ...site });
    });
    return found;
  });
}
