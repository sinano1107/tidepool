import { relative } from "node:path";
import ts from "typescript";
import { valueSymbolOf } from "./ts-program.js";

/** A receiver of a failure that does not go through the failure table. `site` says what it does, without its line, so a list can name it. */
export interface UntabledSite {
  file: string;
  line: number;
  fn: string;
  site: string;
}

/** Sites that may stay, and why. `sites` has one entry per site, so a second one in the same function is not covered. */
export type ListedSites = { fn: string; sites: string[]; reason: string };

/** A site that may stay out of the table. A catch that cleans up and rethrows needs no entry: it conforms as it is. */
export type Exception = ListedSites & {
  kind:
    | "typesAtSource" // puts a type on the failure where it is thrown, so it is not a receiver
    | "answerOnly" // reads an exit code, an errno or a parse failure as an answer and folds nothing else
    | "notAFamilyQuestion" // reads a family type for another answer than the family; its callers are not reads
    | "conformsOutOfSight" // hands over or rethrows all but what ADR 0522 決定8 lets it settle, on a path this check cannot follow
    | "humanDoor" // reached by a human door, alone or along with agents' verbs, and by no unattended process (ADR 0522 決定1)
    | "agentVerb" // reached only by an agent's verb (ADR 0522 決定1)
    | "outsideStages" // reached from an entrance with no stage, start-up or the poll's trigger, and from no unattended process (ADR 0522 決定1)
    | "readAfterWrite" // a read that also runs in a transaction after its first write, where `tryRead` may not; its declaration is in `FAILED_READS`
    | "ownedByAnotherAdr"; // another ADR put the stop here, or owns the span
};

/** The sites no entry covers, and the entries and the `outside` files (file → why no unattended process receives a failure there) no site answers to. */
export function compareWithLists(found: UntabledSite[], lists: Record<string, ListedSites[]>, outside: Record<string, string> = {}): { unlisted: string[]; stale: string[] } {
  const entries = Object.entries(lists).flatMap(([file, exceptions]) => exceptions.flatMap(({ fn, sites }) => sites.map((site) => `${file} ${fn}: ${site}`)));
  const unlisted = found.filter(({ file, fn, site }) => {
    if (file in outside) return false;
    const at = entries.indexOf(`${file} ${fn}: ${site}`);
    if (at >= 0) entries.splice(at, 1);
    return at < 0;
  });
  const empty = Object.keys(outside).filter((file) => !found.some((site) => site.file === file));
  return { unlisted: unlisted.map(({ file, line, fn, site }) => `${file}:${line} ${fn}: ${site}`), stale: [...entries, ...empty] };
}

/**
 * ADR 0522 決定9: the receivers that settle a failure without the failure table. A receiver conforms when, on every path, the
 * failure is handed to the table or rethrown as it was caught. `notFamilyQuestions` (`file function`) names the helpers that read a family type
 * for another answer than the family; calling one is not a read.
 */
export function findUntabledSites(program: ts.Program, root: string, notFamilyQuestions: ReadonlySet<string> = new Set()): UntabledSite[] {
  const checker = program.getTypeChecker();
  const found: UntabledSite[] = [];

  const symbolOf = (node: ts.Node): ts.Symbol | undefined => {
    const symbol = checker.getSymbolAtLocation(node);
    return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  };
  const isTableEntry = (expression: ts.Expression, ...names: string[]): boolean => {
    const symbol = symbolOf(ts.isPropertyAccessExpression(expression) ? expression.name : expression);
    return symbol !== undefined && names.includes(symbol.getName()) && inTableModule(symbol.declarations?.[0]);
  };
  const functionOf = (expression: ts.Expression): ts.FunctionLikeDeclaration | undefined => {
    const at = bare(expression);
    if (isFunction(at)) return at;
    const declaration = symbolOf(ts.isPropertyAccessExpression(at) ? at.name : at)?.valueDeclaration;
    if (!declaration) return undefined;
    if (isFunction(declaration)) return declaration.body ? declaration : undefined;
    return (ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration)) && declaration.initializer && isFunction(declaration.initializer)
      ? declaration.initializer
      : undefined;
  };

  // The class says its family (ADR 0522 決定2), so a type is recognised here without a second list of names
  const marked = new Map<ts.Type, boolean>();
  const isFamilyClass = (type: ts.Type): boolean => {
    if (!marked.has(type)) marked.set(type, carriesMark(type, "FAILURE_FAMILY"));
    return marked.get(type)!;
  };
  /** The family type a value position names, or `failureFamilyOf`. Constructing, extending or importing the class is not a read. */
  const familyRead = (node: ts.Identifier): string | undefined => {
    if (!/^[A-Z]|^failureFamilyOf$/.test(node.text)) return undefined; // asking the checker about every identifier takes seconds
    if (!mayReadClass(node)) return undefined;
    if (node.text === "failureFamilyOf" && isTableEntry(node, "failureFamilyOf")) return node.text;
    const type = checker.getTypeAtLocation(node);
    return isFamilyClass(type) ? type.symbol.getName() : undefined;
  };

  /** The values `expression` may stand for: through a conditional's branches, and through `.cause` and the like unless `exact`. */
  const valuesOf = (expression: ts.Expression, exact: boolean): ts.Expression[] => {
    const at = bare(expression);
    if (ts.isConditionalExpression(at)) return [...valuesOf(at.whenTrue, exact), ...valuesOf(at.whenFalse, exact)];
    if (ts.isBinaryExpression(at) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(at.operatorToken.kind)) {
      return [...valuesOf(at.left, exact), ...valuesOf(at.right, exact)];
    }
    if (exact) return [at];
    if (ts.isPropertyAccessExpression(at)) return valuesOf(at.expression, exact);
    if (ts.isObjectLiteralExpression(at)) {
      return at.properties.flatMap((property) =>
        ts.isPropertyAssignment(property) ? valuesOf(property.initializer, exact) : ts.isShorthandPropertyAssignment(property) ? [property.name] : []);
    }
    return [at];
  };
  const standsFor = (expression: ts.Expression, names: ReadonlySet<ts.Symbol>, exact = false): boolean => {
    const named = (value: ts.Expression) => ts.isIdentifier(value) && names.has(valueSymbolOf(checker, value)!);
    return exact ? valuesOf(expression, exact).every(named) : valuesOf(expression, exact).some(named);
  };
  /** `names`, with the locals of `body` that stand for one of them. */
  const withAliases = (body: ts.Node, names: ts.Symbol[], exact = false, reassigned: ReadonlySet<ts.Symbol> = new Set()): Set<ts.Symbol> => {
    const all = new Set(names.filter((name) => !reassigned.has(name)));
    if (all.size > 0) {
      walk(body, (node) => {
        if (ts.isVariableDeclaration(node) && node.initializer && standsFor(node.initializer, all, exact)) {
          for (const name of boundNames(node.name)) if (!reassigned.has(checker.getSymbolAtLocation(name)!)) all.add(checker.getSymbolAtLocation(name)!);
        }
      });
    }
    return all;
  };

  /** What `body` assigns to: such a name no longer stands for the value it was bound to. */
  const reassignedIn = (body: ts.Node): Set<ts.Symbol> => {
    const all = new Set<ts.Symbol>();
    const target = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) all.add(valueSymbolOf(checker, node)!);
      else if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) ts.forEachChild(node, target);
    };
    walk(body, (node) => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) target(node.left);
      if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) target(node.initializer);
    });
    return all;
  };

  /** The parameters each function tests for a family type, in its own body or through another such function. */
  const tested = new Map<ts.Node, Set<number>>();
  const readsFamilyOf = (call: ts.CallExpression): ts.Expression[] => {
    const helper = functionOf(call.expression);
    const parameters = helper && tested.get(helper);
    return parameters ? call.arguments.filter((_, index) => parameters.has(index)) : [];
  };
  const findHelpers = () => {
    const functions: { fn: ts.FunctionLikeDeclaration; names: Set<ts.Symbol>[]; calls: ts.CallExpression[]; operands: ts.Expression[] }[] = [];
    for (const sourceFile of program.getSourceFiles()) {
      if (sourceFile.isDeclarationFile || program.isSourceFileFromExternalLibrary(sourceFile) || inTableModule(sourceFile)) continue;
      walk(sourceFile, (fn) => {
        if (!isFunction(fn) || !fn.body || fn.parameters.length === 0) return;
        if (notFamilyQuestions.has(`${relative(root, sourceFile.fileName)} ${pathOf(fn)}`)) return;
        const names = fn.parameters.map((parameter) => withAliases(fn.body!, boundNames(parameter.name).map((name) => checker.getSymbolAtLocation(name)!)));
        const known = new Set(names.flatMap((all) => [...all]));
        const calls: ts.CallExpression[] = [];
        const operands: ts.Expression[] = [];
        walk(fn.body, (node) => {
          if (ts.isCallExpression(node) && node.arguments.some((argument) => standsFor(argument, known))) calls.push(node);
          if (!ts.isIdentifier(node) || familyRead(node) === undefined) return;
          const around = ts.findAncestor(node, (at) => ts.isBinaryExpression(at) || ts.isCallExpression(at));
          if (around) operands.push(...(ts.isBinaryExpression(around) ? [around.left, around.right] : (around as ts.CallExpression).arguments));
        });
        functions.push({ fn, names, calls, operands });
      });
    }
    for (let grew = true; grew; ) {
      grew = false;
      for (const { fn, names, calls, operands } of functions) {
        const read = [...operands, ...calls.flatMap(readsFamilyOf)];
        const parameters = names.flatMap((all, index) => (read.some((expression) => standsFor(expression, all)) ? [index] : []));
        if (parameters.length > (tested.get(fn)?.size ?? 0)) {
          tested.set(fn, new Set(parameters));
          grew = true;
        }
      }
    }
  };
  findHelpers();

  // The family types and their base classes. A catch may look at a type of its own (ADR 0522 決定8), but one of these covers a family
  const families = new Set<ts.Symbol>();
  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile) continue;
    for (const statement of sourceFile.statements) {
      if (ts.isClassDeclaration(statement) && statement.name && isFamilyClass(checker.getTypeOfSymbolAtLocation(checker.getSymbolAtLocation(statement.name)!, statement))) {
        for (let base: ts.Type | undefined = checker.getTypeAtLocation(statement); base; base = checker.getBaseTypes(base as ts.InterfaceType)[0]) families.add(base.symbol);
      }
    }
  }
  const isNamedType = (type: ts.Expression): boolean => {
    const name = ts.isPropertyAccessExpression(type) ? type.name : type;
    if (ts.isIdentifier(name) && familyRead(name)) return true; // reported as a read, so its branch is not reported again
    const symbol = symbolOf(name);
    return symbol !== undefined && (symbol.flags & ts.SymbolFlags.Class) !== 0 && !families.has(symbol) && !isTableEntry(name as ts.Expression, "PickupGateError");
  };

  /** A read of a family type: naming one, or handing a failure to a helper that tests it for one. A text or an error built on the spot is no
   *  failure anybody caught. The table runs a hand, so what a hand calls is not a look of its own. */
  const readOf = (node: ts.Node): string | undefined => {
    if (ts.isIdentifier(node)) return familyRead(node);
    if (!ts.isCallExpression(node) || !readsFamilyOf(node).some(holdsFailure) || inHand(node)) return undefined;
    return calleeName(node);
  };
  const holdsFailure = (argument: ts.Expression): boolean =>
    !ts.isNewExpression(bare(argument)) && (checker.getTypeAtLocation(argument).flags & ts.TypeFlags.StringLike) === 0;
  const calleeName = (call: ts.CallExpression): string => (ts.isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression).getText();
  const inHand = (node: ts.Node): boolean =>
    ts.findAncestor(node.parent, (at) => ts.isCallExpression(at) && isTableEntry(at.expression, "settleFailure")) !== undefined;
  /** The bodies that receive a failure where they stand; a family type read elsewhere is a site of its own. */
  const receivers = new Set<ts.Node>();

  /** What `body` does with the failure bound to `binding`: nothing when the table or a rethrow takes it on every path. Otherwise also whether a path
   *  does so, so that a listed site changes its text when that path goes. */
  const outcomesOf = (body: ts.ConciseBody, binding: ts.Identifier | undefined): string[] => {
    const outcomes = new Set<string>();
    const names = binding ? [checker.getSymbolAtLocation(binding)!] : [];
    const reassigned = reassignedIn(body);
    const same = withAliases(body, names, true, reassigned);
    const failure = withAliases(body, names, false, reassigned);
    const isFailure = (expression: ts.Expression | undefined): boolean => expression !== undefined && standsFor(expression, same, true);
    const handsOver = (call: ts.CallExpression): boolean => {
      if (isTableEntry(call.expression, "settleFailure")) return isFailure(call.arguments[1]);
      const run = isTableEntry(call.expression, "tryRead", "tryReadAsync") && call.arguments[1];
      return run && isFunction(run) && ts.isBlock(run.body!) ? run.body.statements.some((statement) => ts.isThrowStatement(statement) && isFailure(statement.expression)) : false;
    };
    const gateWraps = (expression: ts.Expression): boolean => ts.isCallExpression(expression) && isTableEntry(expression.expression, "of") && isFailure(expression.arguments[1]);
    const rejects = (call: ts.CallExpression): boolean => call.expression.getText() === "Promise.reject" && isFailure(call.arguments[0]);
    // `live` = the failure can still be here, untaken and of a type nobody looked at. Each step answers whether it can be here after that step.
    /** Whether it can be here when `condition` holds, and when it does not. */
    const narrow = (condition: ts.Expression, live: boolean): [boolean, boolean] => {
      const at = bare(condition);
      if (ts.isPrefixUnaryExpression(at) && at.operator === ts.SyntaxKind.ExclamationToken) return narrow(at.operand, live).reverse() as [boolean, boolean];
      if (ts.isBinaryExpression(at)) {
        const [holds, fails] = narrow(at.left, live);
        if (at.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
          const right = narrow(at.right, holds);
          return [right[0], fails || right[1]];
        }
        if (at.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
          const right = narrow(at.right, fails);
          return [holds || right[0], right[1]];
        }
        if (at.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && standsFor(at.left, failure) && isNamedType(at.right)) return [false, live];
      }
      if (ts.isCallExpression(at) && readsFamilyOf(at).some((argument) => standsFor(argument, failure))) return [false, live];
      return [live, live];
    };
    const evaluate = (node: ts.Node, live: boolean): boolean => {
      if (!live || isFunction(node)) return live;
      if (ts.isConditionalExpression(node)) {
        const [holds, fails] = narrow(node.condition, evaluate(node.condition, live));
        const whenTrue = evaluate(node.whenTrue, holds);
        return evaluate(node.whenFalse, fails) || whenTrue;
      }
      if (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) {
        const [holds, fails] = narrow(node.left, evaluate(node.left, live));
        const [runs, skips] = node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? [holds, fails] : [fails, holds];
        return evaluate(node.right, runs) || skips;
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return evaluate(node.left, live);
      let after: boolean = live;
      ts.forEachChild(node, (child) => void (after = evaluate(child, after)));
      if (!after || !ts.isCallExpression(node)) return after;
      if (handsOver(node) || rejects(node)) return false;
      if ((checker.getTypeAtLocation(node).flags & ts.TypeFlags.Never) === 0) return true;
      outcomes.add("rewraps"); // a function that never returns throws its own failure
      return false;
    };
    const thrown = (expression: ts.Expression, live: boolean) => {
      const at = bare(expression);
      if (ts.isConditionalExpression(at)) {
        const [holds, fails] = narrow(at.condition, evaluate(at.condition, live));
        thrown(at.whenTrue, holds);
        thrown(at.whenFalse, fails);
      } else if (evaluate(at, live) && !isFailure(at) && !gateWraps(at)) outcomes.add("rewraps");
    };
    const sequence = (statements: readonly ts.Statement[], live: boolean): boolean => statements.reduce<boolean>((still, next) => flow(next, still), live);
    const flow = (statement: ts.Statement, live: boolean): boolean => {
      if (!live) return false;
      if (ts.isBlock(statement)) return sequence(statement.statements, live);
      if (ts.isThrowStatement(statement)) {
        thrown(statement.expression, live);
        return false;
      }
      if (ts.isReturnStatement(statement)) {
        if (!statement.expression || evaluate(statement.expression, live)) outcomes.add("folds");
        return false;
      }
      if (ts.isIfStatement(statement)) {
        const [holds, fails] = narrow(statement.expression, evaluate(statement.expression, live));
        const whenTrue = flow(statement.thenStatement, holds);
        return (statement.elseStatement ? flow(statement.elseStatement, fails) : fails) || whenTrue;
      }
      if (ts.isTryStatement(statement)) {
        const tried = flow(statement.tryBlock, live);
        const recovered = statement.catchClause !== undefined && flow(statement.catchClause.block, live);
        return statement.finallyBlock ? flow(statement.finallyBlock, tried || recovered) : tried || recovered;
      }
      if (ts.isLabeledStatement(statement)) {
        let left = false;
        walk(statement.statement, (node) => void (left ||= ts.isBreakStatement(node) && node.label?.text === statement.label.text));
        return flow(statement.statement, live) || left;
      }
      // A loop may not run its body and a switch may match no clause, so the failure is still here after either
      if (ts.isIterationStatement(statement, false)) {
        flow(statement.statement, live);
        return live;
      }
      if (ts.isSwitchStatement(statement)) {
        for (const clause of statement.caseBlock.clauses) sequence(clause.statements, live);
        return live;
      }
      if (ts.isBreakOrContinueStatement(statement)) {
        const label = statement.label?.text;
        const target = ts.findAncestor(statement, (at) =>
          at === body ? "quit" : label ? ts.isLabeledStatement(at) && at.label.text === label : ts.isIterationStatement(at, false) || (ts.isBreakStatement(statement) && ts.isSwitchStatement(at)));
        if (!target) outcomes.add("folds");
        return false;
      }
      return evaluate(statement, live);
    };
    if (ts.isBlock(body) ? flow(body, true) : evaluate(body, true)) outcomes.add("folds");

    const reads = new Set<string>();
    const conforming = new Set<string>();
    const visit = (node: ts.Node) => {
      if (node !== body && receivers.has(node)) return;
      const read = readOf(node);
      if (read) reads.add(read);
      if (ts.isThrowStatement(node)) {
        const values = valuesOf(node.expression, true);
        if (values.some(isFailure)) conforming.add("rethrows");
        if (values.some(gateWraps)) conforming.add("wraps as the gate does");
      }
      if (ts.isCallExpression(node) && handsOver(node)) conforming.add("hands over");
      if (ts.isCallExpression(node) && rejects(node)) conforming.add("rethrows");
      ts.forEachChild(node, visit);
    };
    visit(body);
    if (reads.size === 0 && outcomes.size === 0) return [];
    return [...(reads.size > 0 ? [`reads ${[...reads].sort().join(", ")}`] : []), ...[...outcomes].sort(), ...[...conforming].sort()];
  };

  const receiverCall = (call: ts.CallExpression): { shape: string; handler?: ts.Expression } | undefined => {
    if (!ts.isPropertyAccessExpression(call.expression)) return undefined;
    const [first, second] = call.arguments;
    const receiver = call.expression.expression;
    const method = call.expression.name.text;
    if (method === "allSettled" && receiver.getText() === "Promise") return { shape: "allSettled" };
    if (["on", "once", "addListener"].includes(method) && first && ts.isStringLiteralLike(first) && first.text === "error") return { shape: "on error", handler: second };
    const isPromise = () => checker.getNonNullableType(checker.getTypeAtLocation(receiver)).getProperty("then") !== undefined;
    if (method === "catch" && first && isPromise()) return { shape: ".catch", handler: first };
    if (method === "then" && second && isPromise()) return { shape: ".then", handler: second };
    return undefined;
  };
  /** Every reason read from the results of this `allSettled` is thrown or handed to the table, and one is read. The reason a table read answered with
   *  (`ReadResult`, which has `ok`) is not one of them. */
  const reasonsReachTable = (call: ts.Node): boolean => {
    const isReadAnswer = (node: ts.Expression) => checker.getTypeAtLocation(node).getProperty("ok") !== undefined;
    const results = new Set<ts.Symbol>();
    const fromCall = (node: ts.Node): boolean => {
      let from = false;
      walk(node, (at) => void (from ||= at === call || (ts.isIdentifier(at) && results.has(valueSymbolOf(checker, at)!))));
      return from;
    };
    const bind = (name: ts.BindingName) => {
      for (const bound of boundNames(name)) results.add(checker.getSymbolAtLocation(bound)!);
    };
    const reasons: ts.Expression[] = [];
    walk(ts.findAncestor<ts.Node>(call, isFunction) ?? call.getSourceFile(), (node) => {
      if (ts.isVariableDeclaration(node) && node.initializer && !isFunction(node.initializer) && fromCall(node.initializer)) bind(node.name);
      if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer) && fromCall(node.expression)) bind(node.initializer.declarations[0]!.name);
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && fromCall(node.expression.expression)) {
        for (const callback of node.arguments) if (isFunction(callback) && callback.parameters[0]) bind(callback.parameters[0].name);
      }
      if (ts.isPropertyAccessExpression(node) && node.name.text === "reason" && fromCall(node.expression) && !isReadAnswer(node.expression)) reasons.push(node);
    });
    return reasons.length > 0 && reasons.every(({ parent }) => ts.isThrowStatement(parent) || (ts.isCallExpression(parent) && isTableEntry(parent.expression, "settleFailure")));
  };

  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile || program.isSourceFileFromExternalLibrary(sourceFile)) continue;
    const file = relative(root, sourceFile.fileName);
    const report = (node: ts.Node, shape: string, does: string[]) => {
      if (does.length === 0) return;
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart());
      found.push({ file, line: line + 1, fn: pathOf(node.parent), site: `${shape} ${does.join("; ")}` });
    };
    const judge = (node: ts.Node, shape: string, body: ts.ConciseBody, binding: ts.BindingName | undefined) => {
      judged.push(() => report(node, shape, outcomesOf(body, binding && ts.isIdentifier(binding) ? binding : undefined)));
    };
    const judged: (() => void)[] = [];
    walk(sourceFile, (node) => {
      if (ts.isCatchClause(node)) {
        receivers.add(node.block);
        judge(node, "catch", node.block, node.variableDeclaration?.name);
      }
      const received = ts.isCallExpression(node) && receiverCall(node);
      if (!received) return;
      const handler = received.handler && functionOf(received.handler);
      if (received.shape === "allSettled") judged.push(() => report(node, "allSettled", reasonsReachTable(node) ? [] : ["folds"]));
      else if (!handler?.body) judged.push(() => report(node, received.shape, ["folds"]));
      else {
        if (handler === bare(received.handler!)) receivers.add(handler.body);
        judge(node, received.shape, handler.body, handler.parameters[0]?.name);
      }
    });
    for (const run of judged) run();
    walk(sourceFile, (node) => {
      const read = readOf(node);
      if (read && !ts.findAncestor(node, (at) => receivers.has(at))) report(node, "read", [read]);
    });
  }
  return found.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

function inTableModule(node: ts.Node | undefined): boolean {
  return node?.getSourceFile().fileName.endsWith("/unattended-failure.ts") === true;
}

/** Whether `type`, the type of a class itself, has the static property that the unique symbol `mark` keys, its own or inherited. */
export function carriesMark(type: ts.Type, mark: string): boolean {
  return type.getProperties().some((property) => property.escapedName.toString().startsWith(`__@${mark}@`));
}

/** Whether `node`, if it names a class, stands where the class is looked at. Constructing, extending or importing the class is not a look. */
export function mayReadClass(node: ts.Identifier): boolean {
  let at: ts.Node = node;
  while (ts.isPropertyAccessExpression(at.parent) && at.parent.name === at) at = at.parent;
  const { parent } = at;
  if (ts.isShorthandPropertyAssignment(parent)) return true; // `{ X }` names a property and reads the class
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || (parent as Partial<ts.NamedDeclaration>).name === at) return false;
  if (ts.isNewExpression(parent) && parent.expression === at) return false;
  return !(ts.isExpressionWithTypeArguments(parent) || ts.isPropertyAccessExpression(parent) || ts.isTypeQueryNode(parent));
}

/** `expression` without parentheses, casts and `!`. */
function bare(expression: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression) || ts.isNonNullExpression(expression)
    ? bare(expression.expression)
    : expression;
}

export function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function boundNames(name: ts.BindingName): ts.Identifier[] {
  return ts.isIdentifier(name) ? [name] : name.elements.flatMap((element) => (ts.isBindingElement(element) ? boundNames(element.name) : []));
}

export function isFunction(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isAccessor(node) ||
    ts.isArrowFunction(node) || ts.isFunctionExpression(node)
  );
}

/** The named functions around `node` and `node` itself, outermost first: `createLanding>landRoot`, `WorkerSessions.launchChecked`. An unnamed one is left out. */
export function pathOf(node: ts.Node): string {
  const names: string[] = [];
  for (let at = node; at; at = at.parent) {
    if (!isFunction(at)) continue;
    const owner = ts.isArrowFunction(at) || ts.isFunctionExpression(at) ? at.parent : at;
    const own = ts.isConstructorDeclaration(owner) ? "constructor" : (owner as ts.NamedDeclaration).name?.getText();
    if (own === undefined) continue;
    names.unshift(ts.isClassLike(owner.parent) && owner.parent.name ? `${owner.parent.name.text}.${own}` : own);
  }
  return names.join(">") || "<module>";
}
