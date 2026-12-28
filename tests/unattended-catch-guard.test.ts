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
    export declare function tryReadAsync<T>(read: string, run: () => Promise<T>): Promise<ReadResult<T>>;`,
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

/** The sites of `a.ts` as `function: what it does`. */
function detect(source: string, more: Record<string, string> = {}, notFamilyQuestions?: ReadonlySet<string>): string[] {
  const program = programOf({ ...TABLE, ...more, "/fixture/a.ts": PRELUDE + source });
  const broken = program.getSemanticDiagnostics().filter((diagnostic) => diagnostic.code !== 2584).map((diagnostic) => diagnostic.messageText);
  expect(broken).toEqual([]);
  return findUntabledSites(program, "/fixture", notFamilyQuestions).filter(({ file }) => file === "a.ts").map(({ fn, site }) => `${fn}: ${site}`);
}

/** A function whose catch has this body. */
const caught = (body: string) => `export function run(): unknown { for (;;) { try { return work(); } catch (error) { ${body} } } }`;

describe("a catch", () => {
  it.each([
    ["folds without looking at the type", "return undefined;", "folds"],
    ["falls off its end", "log(error);", "folds"],
    ["chooses a destination for every failure but a type of its own", "if (error instanceof OwnSignal) throw error; log(error); return null;", "folds; rethrows"],
    ["takes a base class the family types share for a type of its own", "if (error instanceof DomainError) return null; throw error;", "folds; rethrows"],
    ["takes the gate's wrapper for a type of its own", "if (error instanceof PickupGateError) return null; throw error;", "folds; rethrows"],
    ["folds on a condition that is not a type", `if ((error as { code?: string }).code === "ENOENT") return null; throw error;`, "folds; rethrows"],
    ["rewraps the failure", "throw new OwnSignal(String(error));", "rewraps"],
    ["rewraps one of its branches", "throw error instanceof OwnSignal ? error : new OwnSignal(String(error));", "rewraps; rethrows"],
    ["hands over on one path only", `if (work()) return settleFailure("stage", error, {}); return null;`, "folds; hands over"],
    ["only builds the gate's wrapper", `log(PickupGateError.of("reef", error)); return null;`, "folds"],
    ["returns what it made of the gate's wrapper", `return log(PickupGateError.of("reef", error));`, "folds"],
    ["throws another failure under the same name", `error = new Error("another"); throw error;`, "rewraps"],
    ["throws another failure under an alias of it", `let failure = error; failure = new Error("another"); throw failure;`, "rewraps"],
    ["looks at a type of its own on another failure", "[error] = [new OwnSignal()]; if (error instanceof OwnSignal) return null; throw error;", "folds; rewraps"],
    ["folds inside a label", "attempt: for (;;) { if (work()) return null; break attempt; } throw error;", "folds; rethrows"],
    ["leaves a labeled block with the failure", "attempt: { if (work()) break attempt; throw error; } return null;", "folds; rethrows"],
    ["hands something else over", `return settleFailure("stage", new Error("another"), {});`, "folds"],
    ["leaves a loop with the failure", "log(error); break;", "folds"],
    ["reads a family type, though it rethrows the rest", "if (error instanceof HostError) return null; throw error;", "reads HostError; rethrows"],
    ["reads the subclass of a family type", "if (error instanceof SpaceError) return null; throw error;", "reads SpaceError; rethrows"],
    ["reads a family type and folds the rest", "if (error instanceof HostError) throw error; return null;", "reads HostError; folds; rethrows"],
    ["compares a class instead of instanceof", "if ((error as Error).constructor === HostError) return null; throw error;", "reads HostError; folds; rethrows"],
    ["asks which family it is", `if (failureFamilyOf(error) === "host") throw error; return null;`, "reads failureFamilyOf; folds; rethrows"],
    ["asks a helper that reads a family type", "if (isHost(error)) throw error; return null;", "reads isHost; folds; rethrows"],
    ["looks at a class it was handed, which may carry a family", "const type: typeof HostError = classes[0]!; if (error instanceof type) return null; throw error;", "folds; rethrows"],
    ["hands over a value that is not always the failure", `return settleFailure("stage", work() ? error : new Error("another"), {});`, "folds"],
    ["rethrows inside a read that hands nothing over", `tryRead("read", () => log(error)); return null;`, "folds"],
    ["reads a family type in a hand", `return settleFailure("stage", error, { stop: ({ cause }) => cause instanceof HostError });`, "reads HostError; hands over"],
  ])("fails when it %s", (_, body, site) => {
    expect(detect(caught(body))).toEqual([`run: catch ${site}`]);
  });

  it.each([
    ["hands the failure to the table", `return settleFailure("stage", error, { stop: () => null });`],
    ["cleans up and rethrows the same failure", "log(error); throw error;"],
    ["hands it to a declared read", `return tryRead("read", () => { throw error; });`],
    ["hands it to a declared read that is awaited", `return tryReadAsync("read", async () => { throw error; });`],
    ["wraps it as the gate does", `throw PickupGateError.of("reef", error);`],
    ["rethrows what it caught under another name", "const failure = error; throw failure;"],
    ["looks at a type of its own and rethrows the rest", "if (error instanceof OwnSignal && work()) return null; throw error;"],
    ["looks at a type of its own and hands the rest over", `if (!(error instanceof OwnSignal)) return settleFailure("stage", error, {}); return null;`],
    ["rethrows from a cleanup's own try", "try { work(); } finally { log(error); } throw error;"],
    ["hands the failure over in a branch and rethrows in the other", `return work() ? settleFailure("stage", error, {}) : Promise.reject(error);`],
    ["rethrows inside a label", "attempt: { throw error; }"],
    ["adds to the failure's own text and rethrows it", "(error as Error).message += work(); throw error;"],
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
    ["(error: unknown) => { if (error instanceof HostError) throw error; return null; }", "reads HostError; folds; rethrows"],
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
    `)).toEqual(["unreadable: read HostError", "run: .catch reads HostError; folds; rethrows"]);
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

it("an allSettled of reads through the table passes when it throws what a read lets through; the reason in a read's answer is no reason of its own", () => {
  const run = (rejected: string) => `
    export async function run() {
      for (const result of await Promise.allSettled([tryReadAsync("read", start)])) {
        if (result.status === "rejected") ${rejected}
        else if (!result.value.ok) log(result.value.reason);
      }
    }`;
  expect(detect(run("throw result.reason;"))).toEqual([]);
  expect(detect(run("log(result.reason);"))).toEqual(["run: allSettled folds"]);
  expect(detect(run("continue;"))).toEqual(["run: allSettled folds"]);
});

it("each allSettled is judged by its own reasons", () => {
  expect(detect(`
    export async function run() {
      const read = await Promise.allSettled([start()]);
      await Promise.allSettled([start()]);
      for (const result of read) if (result.status === "rejected") throw result.reason;
    }
    export async function numbered() {
      const all = await Promise.allSettled([start()]);
      for (const [i, one] of all.entries()) if (one.status === "rejected") settleFailure(String(i), one.reason, {});
    }
    export async function mapped() {
      const all = await Promise.allSettled([start()]);
      return all.map((one) => (one.status === "rejected" ? settleFailure("stage", one.reason, {}) : one.value));
    }
  `)).toEqual(["run: allSettled folds"]);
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
    `)).toEqual(["hostFailure: read HostError", "resourceFailure: read hostFailure", "run: catch reads resourceFailure; folds; rethrows"]);
  });

  it("fails where a held failure is handed to such a helper, and not where the argument is a text or was built on the spot", () => {
    expect(detect(`
      const reasonOf = (cause: unknown) => (cause instanceof HostError ? "host" : "other");
      export const run = (held: { reason: unknown }) => reasonOf(held.reason);
      export const named = (task: string) => [reasonOf(\`${"$"}{task} is unfinished\`), reasonOf(new Error(task))];
    `)).toEqual(["reasonOf: read HostError", "run: read reasonOf"]);
  });

  it("a helper that asks something other than the family is a read in its own body only", () => {
    const source = `
      export const ranOut = (cause: unknown) => (cause instanceof SpaceError ? "disk" : undefined);
      ${caught(`if (ranOut(error)) log(error); throw error;`)}`;
    expect(detect(source, {}, new Set(["a.ts ranOut"]))).toEqual(["ranOut: read SpaceError"]);
  });

  it("fails on a helper of another file", () => {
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
  it("a function that a human door calls too is checked", () => {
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

  it("an outside file needs no entries, a file nobody named is checked, and an outside file with no site left fails", () => {
    const outside = { "src/door.ts": "a human door", "src/gone.ts": "a human door" };
    const found = [{ file: "src/door.ts", line: 3, fn: "open", site: "catch folds" }, { file: "src/new.ts", line: 5, fn: "read", site: "catch folds" }];
    expect(compareWithLists(found, {}, outside)).toEqual({ unlisted: ["src/new.ts:5 read: catch folds"], stale: ["src/gone.ts"] });
  });

  it("a listed function that starts to read a family type fails", () => {
    const found = [{ file: "src/a.ts", line: 3, fn: "read", site: "catch reads HostError; folds" }];
    expect(compareWithLists(found, listed("catch folds"))).toEqual({ unlisted: ["src/a.ts:3 read: catch reads HostError; folds"], stale: ["src/a.ts read: catch folds"] });
  });
});

// ADR 0522 決定9: 表を通らない catch を src から拒む。振る舞いを assert しない静的な検査で、ADR 0107 決定1 の seam ではない(ADR 0404 決定5 の形)。
describe("the guard over src", () => {
  // The files where no unattended process receives a failure, and why. Every other file is checked, a new or split-off one too
  const outside: Record<string, string> = {
    "src/api.ts": "the WebUI's doors",
    "src/auth.ts": "start-up, and the human surface's own login",
    "src/board-home.ts": "start-up and the set-up commands",
    "src/board-relay.ts": "start-up, which a relay failure does not stop",
    "src/board-revision.ts": "start-up, which it refuses (ADR 0476 決定4)",
    "src/claude-cli-conformance.ts": "the conformance commands",
    "src/claude-draft-client.ts": "the drafts and the issue inspection a human door asks for",
    "src/github-login.ts": "the login command; the processes take only the App's slug from it",
    "src/github-verbs.ts": "the agent's GitHub verbs; the processes take only their surface and the signature from it, which catch nothing",
    "src/host-relay.ts": "the host relay, a process of its own with no board DB",
    "src/human-verbs.ts": "the human doors, and the checks that run when a Quarantine is answered",
    "src/issue-view.ts": "the issue text the human surface shows",
    "src/main.ts": "start-up",
    "src/management-mcp.ts": "the management MCP's doors",
    "src/push.ts": "the notifications, which run on an interval of their own (ADR 0522 決定1)",
    "src/registry-write.ts": "the doors that change the registry",
    "src/subagent-ledger.ts": "the guard of the agent's final verbs; the adapters take only the ledgers' paths from it",
    "src/unattended-failure.ts": "the entry to the table itself",
  };
  const listDir = join(root, "tests", "unattended-catches");
  const lists: Record<string, Exception[]> = {};
  beforeAll(async () => {
    for (const name of readdirSync(listDir)) lists[`src/${name}`] = ((await import(join(listDir, name))) as { default: Exception[] }).default;
  });

  // src の型検査は数秒かかり、vitest の既定の 5 s に近い
  it("every receiver goes through the failure table or is a listed exception, and no entry outlives its site", { timeout: 60_000 }, () => {
    const notFamilyQuestions = Object.entries(lists).flatMap(([file, exceptions]) => exceptions.filter(({ kind }) => kind === "notAFamilyQuestion").map(({ fn }) => `${file} ${fn}`));
    const { unlisted, stale } = compareWithLists(findUntabledSites(srcProgram(), root, new Set(notFamilyQuestions)), lists, outside);
    expect(unlisted, "hand the failure to `settleFailure`, or run the read through `tryRead` / `tryReadAsync` (src/unattended-failure.ts)").toEqual([]);
    expect(stale, "delete these entries from tests/unattended-catches, or the file from `outside`").toEqual([]);
  });
});
