import { join } from "node:path";
import ts from "typescript";
import { valueSymbolOf } from "./ts-program.js";
import { carriesMark, isFunction, mayReadClass, pathOf, type UntabledSite, walk } from "./unattended-catch-guard.js";

const namesKind = (type: ts.Type): boolean => carriesMark(type, "REGISTRY_DOOR_REFUSAL");

/** ADR 0538 決定7 (a): the error classes `files` declare that neither name the kind of a registry door refusal nor inherit one. */
export function findErrorClassesNamingNoKind(program: ts.Program, root: string, files: string[]): UntabledSite[] {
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
 *  helper of another module, a comparison of `error.name`, a class reached by a string key (`errors["X"]`) and one taken out by an assignment
 *  (`({ X } = errors)`) are not seen. */
export function findKindedClassReads(program: ts.Program, root: string, files: string[]): UntabledSite[] {
  const checker = program.getTypeChecker();
  return sitesIn(program, root, files, (node) => {
    if (!ts.isIdentifier(node)) return undefined;
    // `const { X } = errors` and `const { X: Y } = errors` declare a variable, and read the property X of `errors`
    const { parent } = node;
    const takenOut = ts.isBindingElement(parent) && parent.name === node && ts.isObjectBindingPattern(parent.parent) ? (parent.propertyName ?? node) : undefined;
    if (!takenOut && !mayReadClass(node)) return undefined;
    const type = checker.getTypeAtLocation(node);
    if (!namesKind(type)) return undefined;
    const symbol = takenOut ? checker.getPropertyOfType(checker.getTypeAtLocation(parent.parent), takenOut.getText()) : valueSymbolOf(checker, node);
    if (!symbol) return undefined;
    const named = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    // A variable or property of this file that holds the class is no second read: the class is named where the variable or property gets it
    const holdsClass = named !== type.symbol && named.declarations?.some((declaration) => declaration.getSourceFile() === node.getSourceFile());
    return holdsClass ? undefined : { fn: doorOf(node), site: `reads ${named.getName()}` };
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
