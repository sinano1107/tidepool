import { beforeAll, describe, expect, it } from "vitest";
import { findErrorClassesNamingNoKind, findKindedClassReads } from "./registry-door-refusal-guard.js";
import { programOf, root, srcProgram } from "./ts-program.js";
import { compareWithLists, type ListedSites } from "./unattended-catch-guard.js";

const ERRORS = {
  "/fixture/registry-door-refusal.ts": `
    export const REGISTRY_DOOR_REFUSAL: unique symbol = Symbol("registry door refusal");
    export declare function registryDoorRefusalOf(error: unknown): { kind: string; message: string } | undefined;`,
  "/fixture/errors.ts": `
    import { REGISTRY_DOOR_REFUSAL } from "./registry-door-refusal.js";
    export class DomainError extends Error {}
    export class NameError extends Error { static readonly [REGISTRY_DOOR_REFUSAL]: string = "correctable"; }
    export class MissingError extends DomainError { static readonly [REGISTRY_DOOR_REFUSAL]: string = "notFound"; }
    export const Alias = NameError;`,
};

function fixture(source: string) {
  const program = programOf({ ...ERRORS, "/fixture/a.ts": source });
  expect(program.getSemanticDiagnostics().map((diagnostic) => diagnostic.messageText)).toEqual([]);
  return program;
}

describe("an error class that a registry door's module declares", () => {
  const PRELUDE = `
    import { DomainError, NameError } from "./errors.js";
    import { REGISTRY_DOOR_REFUSAL } from "./registry-door-refusal.js";`;
  const unnamed = (source: string) => findErrorClassesNamingNoKind(fixture(PRELUDE + source), "/fixture", ["a.ts"]);

  it.each([
    ["extends Error", "export class FetchError extends Error {}"],
    ["extends a class that names no kind", "export class FetchError extends DomainError {}"],
    ["is not exported", "class FetchError extends Error {}"],
    ["is a class expression", "export const FetchError = class extends Error {};"],
    ["is declared in a function", "export function door() { class FetchError extends Error {} return new FetchError(); }"],
  ])("fails when it names no kind and %s", (_, source) => {
    expect(unnamed(source).map(({ fn, site }) => `${fn}: ${site}`)).toEqual(["FetchError: names no kind"]);
  });

  it.each([
    ["names its kind", `export class IconError extends Error { static readonly [REGISTRY_DOOR_REFUSAL]: string = "correctable"; }`],
    ["inherits its kind", "export class IconError extends NameError {}"],
    ["is no error", `export class Registry { message = ""; }`],
  ])("passes when it %s", (_, source) => {
    expect(unnamed(source)).toEqual([]);
  });

  it("passes when it is listed, and the entry fails once the class names a kind", () => {
    const listed = { "a.ts": [{ fn: "FetchError", sites: ["names no kind"], reason: "the fetch failed" }] };
    expect(compareWithLists(unnamed("export class FetchError extends Error {}"), listed)).toEqual({ unlisted: [], stale: [] });
    expect(compareWithLists(unnamed("export class FetchError extends NameError {}"), listed)).toEqual({ unlisted: [], stale: ["a.ts FetchError: names no kind"] });
  });
});

describe("a face that receives a registry door's failure", () => {
  const PRELUDE = `
    import { DomainError, MissingError, NameError } from "./errors.js";
    import * as errors from "./errors.js";
    import { registryDoorRefusalOf } from "./registry-door-refusal.js";
    declare const router: { post(path: string, handler: (error: unknown) => unknown): void; use(handler: (error: unknown) => unknown): void };`;
  const reads = (source: string) => findKindedClassReads(fixture(PRELUDE + source), "/fixture", ["a.ts"]);

  it.each([
    ["tests the failure for the class", "error instanceof NameError"],
    ["reaches the class through its module", "error instanceof errors.NameError"],
    ["compares the constructor", "(error as Error).constructor === NameError"],
    ["keeps the classes in a list", "[NameError].some((type) => error instanceof type)"],
    ["keeps the classes in an object", "(() => { const K = { NameError }; return error instanceof K.NameError; })()"],
    ["takes the class out of its module", "(() => { const { NameError } = errors; return error instanceof NameError; })()"],
    ["takes the class out of its module under another name", "(() => { const { NameError: Refusal } = errors; return error instanceof Refusal; })()"],
  ])("fails when it %s", (_, test) => {
    expect(reads(`export const status = (error: unknown) => (${test} ? 400 : 502);`).map(({ fn, site }) => `${fn}: ${site}`)).toEqual(["status: reads NameError"]);
  });

  it("fails when it reads a class that another module exports through a variable", () => {
    expect(reads("export const status = (error: unknown) => (error instanceof errors.Alias ? 400 : 502);").map(({ fn, site }) => `${fn}: ${site}`)).toEqual(["status: reads Alias"]);
  });

  it.each([
    ["reads the kind", `export const status = (error: unknown) => (registryDoorRefusalOf(error)?.kind === "correctable" ? 400 : 502);`],
    ["looks at a class that names no kind", "export const status = (error: unknown) => (error instanceof DomainError ? 409 : 502);"],
    ["only constructs the class or names it in a type", "export const refuse = (error: NameError): Error => new NameError(error.message);"],
  ])("passes when it %s", (_, source) => {
    expect(reads(source)).toEqual([]);
  });

  it("a read in a route is named by the route, so an entry for one route does not cover another", () => {
    const route = (path: string) => `router.post("${path}", (error) => [1].map(() => error instanceof MissingError));`;
    const face = (path: string) => `export function face() { ${route(path)} router.use((error) => error instanceof NameError); }`;
    expect(reads(face("/workbench")).map(({ fn, site }) => `${fn}: ${site}`)).toEqual(["post /workbench: reads MissingError", "face: reads NameError"]);
    const listed = {
      "a.ts": [
        { fn: "post /workbench", sites: ["reads MissingError"], reason: "it does not write to the registry" },
        { fn: "face", sites: ["reads NameError"], reason: "the last handler" },
      ],
    };
    expect(compareWithLists(reads(face("/workbench")), listed)).toEqual({ unlisted: [], stale: [] });
    expect(compareWithLists(reads(face("/agents")), listed)).toEqual({
      unlisted: [expect.stringMatching(/^a\.ts:\d+ post \/agents: reads MissingError$/)],
      stale: ["a.ts post /workbench: reads MissingError"],
    });
  });
});

// ADR 0538 決定7: 静的な検査で、ADR 0107 決定1 の seam ではない(ADR 0404 決定5 の形)。
describe("the guard over src", () => {
  let program: ReturnType<typeof srcProgram>;
  beforeAll(() => void (program = srcProgram()), 60_000);

  // ADR 0538 決定7: only these modules are read. A module that pickup and others share (pickup-predicates, belonging-mark, workspace, board-state,
  // registry-unreadable-error) is not here, so an error class newly declared there that forgets its kind is not caught
  const doorModules = ["agent-create", "profile-create", "workspace-create", "registry-write", "registry", "repo-access"].map((name) => `src/${name}.ts`);
  const errorClassesNamingNoKind: Record<string, ListedSites[]> = {
    "src/registry-write.ts": [
      { fn: "RegistryFetchFailedError", sites: ["names no kind"], reason: "an outside step failed: the fetch before the write" },
      { fn: "RegistryPushFailedError", sites: ["names no kind"], reason: "an outside step failed: the push that lands the write" },
    ],
  };

  // src の型検査は数秒かかり、vitest の既定の 5 s に近い
  it("every error class of the doors' modules names its kind or is a listed exception, and no entry outlives its class", { timeout: 60_000 }, () => {
    const { unlisted, stale } = compareWithLists(findErrorClassesNamingNoKind(program, root, doorModules), errorClassesNamingNoKind);
    expect(unlisted, "name the kind on the class (`[REGISTRY_DOOR_REFUSAL]`, src/registry-door-refusal.ts), or list the class in `errorClassesNamingNoKind` with the reason").toEqual([]);
    expect(stale, "delete these entries from `errorClassesNamingNoKind`").toEqual([]);
  });

  const kindedClassReads: Record<string, ListedSites[]> = {
    "src/api.ts": [
      { fn: "get /github-issues", sites: ["reads UnknownWorkspaceError", "reads WorkspaceRepoMismatchError"], reason: "the list of open issues changes no registry (ADR 0538 決定6)" },
      { fn: "post /workspaces/:name/workbench", sites: ["reads UnknownWorkspaceError"], reason: "`open_workbench` changes no registry (ADR 0538 決定6)" },
      { fn: "createApiRouter>readOfKeptQuestion", sites: ["reads RegistryUnreadableError"], reason: "a kept-work read changes no registry (ADR 0538 決定6), and hands this failure to the 503 below" },
      { fn: "createApiRouter", sites: ["reads RegistryUnreadableError"], reason: "the 503 for any request that meets an unreadable registry, not only at these doors (ADR 0403 決定5)" },
    ],
  };

  it("HTTP and the management MCP read the kind and not the class, but for the listed exceptions, and no entry outlives its read", { timeout: 60_000 }, () => {
    const { unlisted, stale } = compareWithLists(findKindedClassReads(program, root, ["src/api.ts", "src/management-mcp.ts"]), kindedClassReads);
    expect(unlisted, "read the kind, not the class: `registryDoorRefusalOf(error)?.kind` (src/registry-door-refusal.ts). Only a door outside ADR 0538 決定6 goes in `kindedClassReads`, with the reason").toEqual([]);
    expect(stale, "delete these entries from `kindedClassReads`").toEqual([]);
  });
});
