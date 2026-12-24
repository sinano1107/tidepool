import { describe, expect, it, vi } from "vitest";
import { openDb } from "../src/db.js";
import { RegistryUnreadableError } from "../src/registry-unreadable-error.js";
import { listBoard } from "../src/tasks.js";
import {
  resolveOrQuarantine,
  resolveUnlessDrifted,
  UnknownWorkspaceError,
  type WorkspaceConfig,
  workspaceNeedsHuman,
} from "../src/workspace.js";

const throwing = (failure: Error) => () => { throw failure; };

const NOT_A_DRIFT: [string, Error][] = [
  ["止まりを立て済みの失敗", new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "the registry does not parse" })],
  ["盤面のバグ", new TypeError("a board bug")],
];

describe("resolveOrQuarantine", () => {
  it("resolve が解決できるときはその WorkspaceConfig をそのまま返し、quarantine は起きない", () => {
    const db = openDb(":memory:");
    const ws: WorkspaceConfig = { name: "sandbox", path: "/home/pi/work/sandbox" };
    const resolved = resolveOrQuarantine(db, () => ws, "sandbox", new Date(0));
    expect(resolved).toEqual(ws);
    expect(listBoard(db)).toEqual([]);
  });

  it("resolve が UnknownWorkspaceError を投げるときは、その名前を quarantine して undefined を返す", () => {
    const db = openDb(":memory:");
    const resolve = () => {
      throw new UnknownWorkspaceError("ghost");
    };
    const resolved = resolveOrQuarantine(db, resolve, "ghost", new Date(0));
    expect(resolved).toBeUndefined();
    expect(workspaceNeedsHuman(db, "ghost")).toBe(true);
  });

  it("止めた資源を onStop に渡す", () => {
    const onStop = vi.fn();
    resolveOrQuarantine(openDb(":memory:"), throwing(new UnknownWorkspaceError("ghost")), "ghost", new Date(0), onStop);
    expect(onStop).toHaveBeenCalledExactlyOnceWith({ quarantine: "workspace", value: "ghost", reason: expect.stringContaining("ghost") });
  });

  it.each(NOT_A_DRIFT)("%sは、quarantine を立てずに同じ失敗のまま投げる", (_, failure) => {
    const db = openDb(":memory:");
    expect(() => resolveOrQuarantine(db, throwing(failure), "reef", new Date(0))).toThrow(failure);
    expect(listBoard(db)).toEqual([]);
  });
});

it("resolveUnlessDrifted は、drift のときだけ undefined を答え、ほかの失敗は同じ失敗のまま投げる", () => {
  const ws: WorkspaceConfig = { name: "reef", path: "/reef" };
  expect(resolveUnlessDrifted(() => ws, "reef")).toBe(ws);
  expect(resolveUnlessDrifted(throwing(new UnknownWorkspaceError("ghost")), "ghost")).toBeUndefined();
  for (const [name, failure] of NOT_A_DRIFT) expect(() => resolveUnlessDrifted(throwing(failure), "reef"), name).toThrow(failure);
});
