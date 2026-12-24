import { readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { programOf, root, srcProgram } from "./ts-program.js";
import { compareWithLists, type Exception, findUntabledSites } from "./unattended-catch-guard.js";

const TABLE = {
  "/fixture/failure-family.ts": `export const FAILURE_FAMILY: unique symbol = Symbol("failure family");`,
  "/fixture/unattended-failure.ts": `
    export class PickupGateError extends Error {
      static of(place: string, cause: unknown): unknown { return cause; }
    }
    export declare function failureFamilyOf(error: unknown): string;
    export declare function settleFailure<R>(stage: string, error: unknown, hands: Record<string, (failure: { cause: unknown }) => R>): R;
    export type ReadResult<T> = { ok: true; value: T } | { ok: false; reason: unknown };
    export declare function tryRead<T>(read: string, run: () => T): ReadResult<T>;
    export declare function tryReadAsync<T>(read: string, running: Promise<T>): Promise<ReadResult<T>>;`,
  "/fixture/errors.ts": `
    import { FAILURE_FAMILY } from "./failure-family.js";
    export class DomainError extends Error {}
    export class HostError extends Error { static readonly [FAILURE_FAMILY]: string = "host"; }
    export class SpaceError extends HostError {}
    export class GhError extends DomainError { static readonly [FAILURE_FAMILY]: string = "gh"; }
    export class OwnSignal extends Error {}
    export const isHost = (cause: unknown): boolean => cause instanceof HostError;`,
};

const PRELUDE = `
  import { DomainError, GhError, HostError, isHost, OwnSignal, SpaceError } from "./errors.js";
  import { failureFamilyOf, PickupGateError, settleFailure, tryRead, tryReadAsync } from "./unattended-failure.js";
  declare const classes: (typeof HostError)[];
  declare function work(): string;
  declare function start(): Promise<string>;
  declare function log(...said: unknown[]): void;
`;

/** The sites of `a.ts`, the only target, as `function: what it does`. */
function detect(source: string, more: Record<string, string> = {}, notFamilyQuestions?: ReadonlySet<string>): string[] {
  const program = programOf({ ...TABLE, ...more, "/fixture/a.ts": PRELUDE + source });
  const broken = program.getSemanticDiagnostics().filter((diagnostic) => diagnostic.code !== 2584).map((diagnostic) => diagnostic.messageText);
  expect(broken).toEqual([]);
  return findUntabledSites(program, "/fixture", new Set(["a.ts"]), notFamilyQuestions).map(({ fn, site }) => `${fn}: ${site}`);
}

/** A function whose catch has this body. */
const caught = (body: string) => `export function run(): unknown { for (;;) { try { return work(); } catch (error) { ${body} } } }`;

describe("a catch", () => {
  it.each([
    ["folds without looking at the type", "return undefined;", "folds"],
    ["falls off its end", "log(error);", "folds"],
    ["chooses a destination for every failure but a type of its own", "if (error instanceof OwnSignal) throw error; log(error); return null;", "folds"],
    ["takes a base class the family types share for a type of its own", "if (error instanceof DomainError) return null; throw error;", "folds"],
    ["takes the gate's wrapper for a type of its own", "if (error instanceof PickupGateError) return null; throw error;", "folds"],
    ["folds on a condition that is not a type", `if ((error as { code?: string }).code === "ENOENT") return null; throw error;`, "folds"],
    ["rewraps the failure", "throw new OwnSignal(String(error));", "rewraps"],
    ["rewraps one of its branches", "throw error instanceof OwnSignal ? error : new OwnSignal(String(error));", "rewraps"],
    ["hands over on one path only", `if (work()) return settleFailure("stage", error, {}); return null;`, "folds"],
    ["hands something else over", `return settleFailure("stage", new Error("another"), {});`, "folds"],
    ["leaves a loop with the failure", "log(error); break;", "folds"],
    ["reads a family type, though it rethrows the rest", "if (error instanceof HostError) return null; throw error;", "reads HostError"],
    ["reads the subclass of a family type", "if (error instanceof SpaceError) return null; throw error;", "reads SpaceError"],
    ["reads a family type and folds the rest", "if (error instanceof HostError) throw error; return null;", "reads HostError; folds"],
    ["compares a class instead of instanceof", "if ((error as Error).constructor === HostError) return null; throw error;", "reads HostError; folds"],
    ["asks which family it is", `if (failureFamilyOf(error) === "host") throw error; return null;`, "reads failureFamilyOf; folds"],
    ["asks a helper that reads a family type", "if (isHost(error)) throw error; return null;", "reads isHost; folds"],
    ["looks at a class it was handed, which may carry a family", "const type: typeof HostError = classes[0]!; if (error instanceof type) return null; throw error;", "folds"],
    ["hands over a value that is not always the failure", `return settleFailure("stage", work() ? error : new Error("another"), {});`, "folds"],
    ["rethrows inside a read that hands nothing over", `tryRead("read", () => log(error)); return null;`, "folds"],
    ["reads a family type in a hand", `return settleFailure("stage", error, { stop: ({ cause }) => cause instanceof HostError });`, "reads HostError"],
  ])("fails when it %s", (_, body, site) => {
    expect(detect(caught(body))).toEqual([`run: catch ${site}`]);
  });

  it.each([
    ["hands the failure to the table", `return settleFailure("stage", error, { stop: () => null });`],
    ["cleans up and rethrows the same failure", "log(error); throw error;"],
    ["hands it to a declared read", `return tryRead("read", () => { throw error; });`],
    ["hands it to a declared read that is running", `return tryReadAsync("read", Promise.reject(error));`],
    ["wraps it as the gate does", `throw PickupGateError.of("reef", error);`],
    ["rethrows what it caught under another name", "const failure = error; throw failure;"],
    ["looks at a type of its own and rethrows the rest", "if (error instanceof OwnSignal && work()) return null; throw error;"],
    ["looks at a type of its own and hands the rest over", `if (!(error instanceof OwnSignal)) return settleFailure("stage", error, {}); return null;`],
    ["rethrows from a cleanup's own try", "try { work(); } finally { log(error); } throw error;"],
    ["hands the failure over in a branch and rethrows in the other", `return work() ? settleFailure("stage", error, {}) : Promise.reject(error);`],
    ["leaves a loop of its own", "for (;;) { if (work()) break; } throw error;"],
  ])("passes when it %s", (_, body) => {
    expect(detect(caught(body))).toEqual([]);
  });
});

describe("the other shapes that receive a failure", () => {
  /** A handler that conforms, one that folds, and one that reads a family type. */
  const HANDLERS = [
    [`(error: unknown) => settleFailure("stage", error, { stop: () => null })`, undefined],
    ["(error: unknown) => { log(error); throw error; }", undefined],
    ["() => undefined", "folds"],
    ["(error: unknown) => { if (error instanceof HostError) throw error; return null; }", "reads HostError; folds"],
  ] as const;
  const EMITTER = "declare const child: { on(event: string, listener: (error: Error) => unknown): void };";

  it.each([
    [".catch", (handler: string) => `export const run = async () => start().catch(${handler});`],
    [".then", (handler: string) => `export const run = async () => start().then((value) => value, ${handler});`],
    ["on error", (handler: string) => `${EMITTER} export const run = () => child.on("error", ${handler});`],
  ])("%s: the handler is judged like a catch", (shape, receive) => {
    for (const [handler, site] of HANDLERS) expect(detect(receive(handler))).toEqual(site ? [`run: ${shape} ${site}`] : []);
  });

  it("a named handler is judged where it is attached, and its own read of a family type fails too", () => {
    expect(detect(`
      const unreadable = (error: unknown) => { if (error instanceof HostError) throw error; return null; };
      export const run = async () => start().catch(unreadable);
      function toTable(error: unknown) { return settleFailure("stage", error, {}); }
      export const conforming = async () => start().catch(toTable);
    `)).toEqual(["unreadable: read HostError", "run: .catch reads HostError; folds"]);
  });

  it("a handler whose body cannot be found fails", () => {
    expect(detect(`declare const fail: (error: unknown) => null; export const run = async () => start().catch(fail);`)).toEqual(["run: .catch folds"]);
  });

  it("a promise that may be absent is a receiver too", () => {
    expect(detect("export const run = (running?: Promise<string>) => running?.catch(() => undefined);")).toEqual(["run: .catch folds"]);
  });

  it("a listener of another event, and a catch method of something other than a promise, are not receivers", () => {
    expect(detect(`${EMITTER} declare const schema: { catch(value: () => string): string };
      export const run = () => { child.on("exit", () => null); return schema.catch(() => "default"); };`)).toEqual([]);
  });

  it.each([
    ["passes when every reason goes to the table or is thrown", `if (result.status === "rejected") settleFailure("stage", result.reason, {});`, []],
    ["fails when the reason is folded", `if (result.status === "rejected") log(result.reason);`, ["run: allSettled folds"]],
    ["fails when the reasons are never looked at", `if (result.status === "fulfilled") log(result.value);`, ["run: allSettled folds"]],
    ["fails when a family type is read from the reason", `if (result.status === "rejected") { if (result.reason instanceof HostError) throw result.reason; }`, ["run: allSettled folds", "run: read HostError"]],
  ])("allSettled %s", (_, body, sites) => {
    expect(detect(`export async function run() { for (const result of await Promise.allSettled([start()])) { ${body} } }`)).toEqual(sites);
  });
});

describe("a family type read away from the catch", () => {
  it("fails on a value the catch returned", () => {
    expect(detect(`
      const held = async () => start().then((value) => ({ value }), (error: unknown) => { throw error; });
      export async function run() { const result: { value?: string; error?: unknown } = await held(); return result.error instanceof HostError; }
    `)).toEqual(["run: read HostError"]);
  });

  it("fails in a helper's body, and in the catch that calls it, through one helper more", () => {
    expect(detect(`
      const hostFailure = (cause: unknown) => (cause instanceof HostError ? cause : undefined);
      const resourceFailure = (error: Error) => hostFailure(error.cause);
      ${caught("if (resourceFailure(error as Error)) throw error; return null;")}
    `)).toEqual(["hostFailure: read HostError", "run: catch reads resourceFailure; folds"]);
  });

  it("a helper that asks something other than the family is a read in its own body only", () => {
    const source = `
      export const ranOut = (cause: unknown) => (cause instanceof SpaceError ? "disk" : undefined);
      ${caught(`if (ranOut(error)) log(error); throw error;`)}`;
    expect(detect(source, {}, new Set(["a.ts ranOut"]))).toEqual(["ranOut: read SpaceError"]);
  });

  it("fails on a helper of a file outside the check, which no list can hold", () => {
    expect(detect("export const run = (held: { error: unknown }) => isHost(held.error);")).toEqual(["run: read isHost"]);
  });

  it("passes when a type is only constructed, extended, exported or named in a type", () => {
    expect(detect(`
      export { HostError } from "./errors.js";
      export class DiskError extends HostError {}
      export function run(held: HostError | GhError): Error { return new HostError(held.message); }
    `)).toEqual([]);
  });

  it("passes in the hand of the table when a helper of the checked files does the reading", () => {
    expect(detect(`
      const stop = (cause: unknown) => { log(cause instanceof HostError); return null; };
      ${caught(`return settleFailure("stage", error, { stop: () => stop(error) });`)}
    `)).toEqual(["stop: read HostError"]);
  });
});

describe("the names and lines of the sites", () => {
  it("a function that a human door calls too is checked, and a file that is not a target is not", () => {
    const readPlace = "export function readPlace(): string | null { try { return work(); } catch { return null; } }";
    const door = `import { readPlace } from "./a.js"; export function door() { try { return readPlace(); } catch { return null; } }`;
    expect(detect(`${readPlace} export const pickup = () => readPlace();`, { "/fixture/human-verbs.ts": door })).toEqual(["readPlace: catch folds"]);
  });

  it("a site is named by the named functions around it", () => {
    expect(detect(`
      export function createLanding() {
        return { async tick() { const gate = () => { [1].forEach(() => { try { work(); } catch {} }); }; gate(); } };
      }
      export class Worker { constructor() { try { work(); } catch {} } start() { try { work(); } catch {} } }
      try { work(); } catch {}
    `)).toEqual(["createLanding>tick>gate: catch folds", "Worker.constructor: catch folds", "Worker.start: catch folds", "<module>: catch folds"]);
  });
});

describe("the lists of exceptions", () => {
  const folds = (...lines: number[]) => lines.map((line) => ({ file: "src/a.ts", line, fn: "read", site: "catch folds" }));
  const listed = (...sites: string[]): Record<string, Exception[]> => ({ "src/a.ts": [{ fn: "read", sites, kind: "answerOnly", reason: "ENOENT means absent" }] });

  it("a listed site passes", () => {
    expect(compareWithLists(folds(3), listed("catch folds"))).toEqual({ unlisted: [], stale: [] });
  });

  it("a second catch in a listed function fails, whether it does the same or something else", () => {
    expect(compareWithLists(folds(3, 9), listed("catch folds")).unlisted).toEqual(["src/a.ts:9 read: catch folds"]);
    expect(compareWithLists([...folds(3), { file: "src/a.ts", line: 9, fn: "read", site: "catch rewraps" }], listed("catch folds")).unlisted).toEqual(["src/a.ts:9 read: catch rewraps"]);
  });

  it("an entry whose site is gone fails, one of its sites or its function or its file", () => {
    expect(compareWithLists(folds(3), listed("catch folds", "catch folds")).stale).toEqual(["src/a.ts read: catch folds"]);
    expect(compareWithLists([], listed("catch folds")).stale).toEqual(["src/a.ts read: catch folds"]);
  });

  it("a listed function that starts to read a family type fails", () => {
    const found = [{ file: "src/a.ts", line: 3, fn: "read", site: "catch reads HostError; folds" }];
    expect(compareWithLists(found, listed("catch folds"))).toEqual({ unlisted: ["src/a.ts:3 read: catch reads HostError; folds"], stale: ["src/a.ts read: catch folds"] });
  });
});

// ADR 0522 決定9: 表を通らない catch を src から拒む。振る舞いを assert しない静的な検査で、ADR 0107 決定1 の seam ではない(ADR 0404 決定5 の形)。
describe("the guard over the files the unattended processes pass through", () => {
  // The files #5080 found the four processes in. A receiver in one of them is checked unless its list says otherwise
  const targets = [
    "agent", "allotments", "belonging-mark", "board-call-usage", "board-state", "cgroup-container", "child-stream", "claude-board-call-runner",
    "claude-cli-auth", "claude-worker", "codex-app-server", "codex-stream-reader", "codex-worker", "declarations", "execution-setting",
    "failed-teardown", "gh-cli-version", "gh-version-signal", "git", "github", "github-auth", "held-checkout", "instruction-stop", "landing",
    "pickup-predicates", "precedent", "quarantine", "registry", "registry-unreadable", "remove-tree", "repo-access", "response-budget",
    "retrospective", "scheduler", "server", "session-close", "skill-frontmatter", "skill-injection", "stream-json", "tasks", "teardown",
    "transcript-store", "translation", "watchdog", "withheld-sections", "workbench", "worker-area", "workspace", "workspace-create",
  ].map((name) => `src/${name}.ts`);
  const listDir = join(root, "tests", "unattended-catches");
  const lists: Record<string, Exception[]> = {};
  beforeAll(async () => {
    for (const name of readdirSync(listDir)) lists[`src/${name}`] = ((await import(join(listDir, name))) as { default: Exception[] }).default;
  });

  // src の型検査は数秒かかり、vitest の既定の 5 s に近い
  it("every receiver goes through the failure table or is a listed exception, and no entry outlives its site", { timeout: 60_000 }, () => {
    const notFamilyQuestions = Object.entries(lists).flatMap(([file, exceptions]) => exceptions.filter(({ kind }) => kind === "notAFamilyQuestion").map(({ fn }) => `${file} ${fn}`));
    const program = srcProgram();
    expect(targets.filter((target) => program.getSourceFile(join(root, target)) === undefined)).toEqual([]);
    const { unlisted, stale } = compareWithLists(findUntabledSites(program, root, new Set(targets), new Set(notFamilyQuestions)), lists);
    expect(unlisted, "hand the failure to `settleFailure`, or run the read through `tryRead` / `tryReadAsync` (src/unattended-failure.ts)").toEqual([]);
    expect(stale, "delete these entries from tests/unattended-catches").toEqual([]);
  });
});
