import { expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { DEFAULT_AUDITOR_NAME } from "../src/defaults.js";
import { listEventsOfKinds } from "../src/events.js";
import { type HumanMemoryDoorDeps, humanMemoryDoor } from "../src/human-memory-door.js";
import { listMemoryEntries } from "../src/memory.js";
import { logDecision, registerTask } from "../src/tasks.js";
import { declared } from "./declared.js";
import { FakeClock } from "./fakes.js";
import { HUMAN_WEBUI, registryOf } from "./harness.js";
import { makeRegistryAgentCheck } from "./registry-fixture.js";

/** 人間の記憶の書き込みの扉(ADR 0525 決定4・5)の domain 層: 名義、参照名の門、宣言の読み直し。口の写し(応答・status・tool error)は
 *  tests/memory-settings-endpoints.test.ts、store の書き込みそのものは tests/memory.test.ts が言う。 */
function board(registry: Omit<HumanMemoryDoorDeps, "db" | "clock"> = {}) {
  const db = openDb(":memory:");
  const clock = new FakeClock();
  const task = registerTask(db, { type: "work", title: "t", purpose: "p", completion_criteria: "c" }, clock.now(), ...HUMAN_WEBUI);
  const source_event_id = logDecision(db, task, "split the migration", "deckhand", clock.now(), "worker");
  const door = humanMemoryDoor({ db, clock, ...registry }, "mcp");
  /** `write` が店に残した event を id 順に。 */
  const storeEventsOf = (write: () => unknown) => {
    const kinds = ["memory_entry_created", "memory_entry_invalidated"] as const;
    const before = listEventsOfKinds(db, kinds).at(-1)?.id ?? 0;
    write();
    return listEventsOfKinds(db, kinds, { after: before });
  };
  return { db, clock, door, source_event_id, storeEventsOf };
}

/** 4つの記録を、path を変えながら撃つ(Definition は枝ごとに1つ)。 */
function recorders({ door, source_event_id }: ReturnType<typeof board>) {
  let n = 0;
  const path = () => `habits/${n++}`;
  const annotations = [{ anchor: "whole" as const, polarity: "imitate" as const, text: "Split it." }];
  return {
    addressed: {
      behavior: (workspace: string | null, addressee: string | null) => door.recordBehavior({ workspace, addressee, path: path(), title: "t", text: "x" }),
      exemplar: (workspace: string | null, addressee: string | null) => door.recordExemplar({ workspace, addressee, path: path(), title: "t", source_event_id, annotations }),
    },
    unaddressed: {
      knowledge: (workspace: string | null) => door.recordKnowledge({ workspace, path: path(), title: "t", text: "x" }),
      definition: (workspace: string | null) => door.defineBranch({ workspace, path: path(), text: "x" }),
    },
  };
}

it("4つの記録は人間が書き手のエントリを、渡された経路の人間の event として残す", () => {
  const b = board();
  const { addressed, unaddressed } = recorders(b);

  for (const record of [...Object.values(addressed), ...Object.values(unaddressed)]) {
    expect(b.storeEventsOf(() => record(null, null))).toMatchObject([
      { kind: "memory_entry_created", actor_id: "human", origin: "mcp", payload: { entry: { state: "approved", author: { activity: "human", name: "human" } } } },
    ]);
  }
});

it("畳み・無効化・移動・枝の移動・復元は、人間の event として残す", () => {
  const { door, storeEventsOf } = board();
  const write = (text: string) => door.recordKnowledge({ workspace: null, path: "notes", title: "t", text }).entry_id;
  const [replaced, kept, dropped] = [write("x"), write("y"), write("z")];
  const human = { actor_id: "human", origin: "mcp", payload: { activity: "human" } };

  expect(storeEventsOf(() => door.fold({ replaces: [replaced], successor_id: kept }))).toMatchObject([{ kind: "memory_entry_invalidated", ...human }]);
  expect(storeEventsOf(() => door.move({ entry_id: kept, workspace: null, path: "alone" }))).toMatchObject([human, human]);
  expect(storeEventsOf(() => door.moveBranch({ workspace: null, path: "alone", to_workspace: null, to_path: "carried" }))).toMatchObject([human, human]);
  // 後継の無い無効化は、印ではなく actor だけが人間を名指す
  const [invalidated] = storeEventsOf(() => door.invalidate({ entry_id: dropped, reason: "capability" }));
  expect(invalidated).toMatchObject({ kind: "memory_entry_invalidated", actor_id: "human", origin: "mcp" });
  expect(invalidated?.payload).not.toHaveProperty("activity");
  expect(storeEventsOf(() => door.restore({ entry_id: dropped }))).toMatchObject([{ kind: "memory_entry_created", ...human }]);
});

it("4つの記録は registry に無い宛先・workspace を名前つきで拒み、null と registry にある名前は通す(ADR 0173 決定1)", () => {
  const { addressed, unaddressed } = recorders(board(registryOf(new Set(["deckhand"]), new Set(["tidepool"]), undefined, { declareRepos: true })));

  for (const record of Object.values(addressed)) {
    expect(() => record("tidepool", "deckhnad")).toThrow("unknown agent: deckhnad");
    expect(() => record("tidepol", "deckhand")).toThrow("unknown workspace: tidepol");
    expect(() => record("tidepool", "deckhand")).not.toThrow();
    expect(() => record(null, null)).not.toThrow();
  }
  for (const record of Object.values(unaddressed)) {
    expect(() => record("tidepol")).toThrow("unknown workspace: tidepol");
    expect(() => record("tidepool")).not.toThrow();
    expect(() => record(null)).not.toThrow();
  }
});

it("組み込みの auditor は registry の合成エントリとして宛先に通る(ADR 0173 決定1)", async () => {
  const { addressed } = recorders(board({ agentRegistered: await makeRegistryAgentCheck() }));

  for (const record of Object.values(addressed)) {
    expect(() => record(null, DEFAULT_AUDITOR_NAME)).not.toThrow();
    expect(() => record(null, "ghost")).toThrow("unknown agent: ghost");
  }
});

it("移動と枝の移動の門は行き先の workspace だけに掛かる —— 移動元の workspace が消えた枝も生きた行き先へ移せる(ADR 0173 決定2)", () => {
  const workspaces = new Set(["reef", "charts"]);
  const { door } = board(registryOf(new Set(), workspaces, undefined, { declareRepos: true }));
  const { entry_id } = door.recordKnowledge({ workspace: "reef", path: "build", title: "t", text: "x" });

  expect(() => door.move({ entry_id, workspace: "reeef", path: "x" })).toThrow("unknown workspace: reeef");
  expect(() => door.moveBranch({ workspace: "reef", path: "build", to_workspace: "reeef", to_path: "ci" })).toThrow("unknown workspace: reeef");

  workspaces.delete("reef");
  const { moved } = door.moveBranch({ workspace: "reef", path: "build", to_workspace: "charts", to_path: "ci" });
  expect(moved).toEqual([{ entry_id, successor_id: expect.any(Number) }]);
  workspaces.delete("charts");
  expect(() => door.move({ entry_id: moved[0]!.successor_id, workspace: null, path: "ci" })).not.toThrow();
});

it("registry の無い盤面では、記録・移動・枝の移動はどの名前も通す(ADR 0173 決定1)", () => {
  const b = board();
  const { addressed, unaddressed } = recorders(b);
  for (const record of Object.values(addressed)) expect(() => record("tidepol", "deckhnad")).not.toThrow();
  for (const record of Object.values(unaddressed)) expect(() => record("tidepol")).not.toThrow();

  const { entry_id } = b.door.recordKnowledge({ workspace: null, path: "build", title: "t", text: "x" });
  expect(() => b.door.move({ entry_id, workspace: "reeef", path: "ci" })).not.toThrow();
  expect(() => b.door.moveBranch({ workspace: "reeef", path: "ci", to_workspace: "charrts", to_path: "ci" })).not.toThrow();
});

it("宛先の agent と scope の workspace が registry から消えたエントリも、畳み・無効化・復元できる —— 同じ宛先のままの編集は拒み、生きた宛先への付け替えは通す(ADR 0173 決定2・3)", () => {
  const agents = new Set(["deckhand", "anemone"]);
  const workspaces = new Set(["reef"]);
  const { db, door } = board(registryOf(agents, workspaces, undefined, { declareRepos: true }));
  const behavior = { workspace: "reef", path: "habits", title: "t", text: "x", addressee: "deckhand" };
  const write = (text: string) => door.recordBehavior({ ...behavior, text }).entry_id;
  const [replaced, kept, dropped] = [write("x"), write("y"), write("z")];
  agents.delete("deckhand");
  workspaces.delete("reef");

  door.fold({ replaces: [replaced], successor_id: kept });
  door.invalidate({ entry_id: dropped, reason: "capability" });
  const { entry_id: restored } = door.restore({ entry_id: dropped });
  expect(listMemoryEntries(db, {}).map((e) => [e.id, e.addressee, e.scope, e.invalidation_reason])).toEqual([
    [replaced, "deckhand", "reef", "superseded"],
    [kept, "deckhand", "reef", null],
    [dropped, "deckhand", "reef", "capability"],
    [restored, "deckhand", "reef", null],
  ]);

  workspaces.add("reef");
  const edit = { ...behavior, text: "w", supersedes: [restored] };
  expect(() => door.recordBehavior(edit)).toThrow("unknown agent: deckhand");
  expect(() => door.recordBehavior({ ...edit, addressee: "anemone" })).not.toThrow();
});

it("2つの検査に落ちる書き込みは門の文で拒む —— 宛先、workspace、それから原文・本文・置き場・対象の検査", () => {
  const { door } = board(registryOf(new Set(), new Set()));
  const place = { workspace: "reeef", path: "a//b" };

  expect(() => door.recordBehavior({ ...place, title: "t", text: "x", addressee: "ghost" })).toThrow("unknown agent: ghost");
  for (const write of [
    () => door.recordKnowledge({ ...place, title: "t", text: "x", original_text: "title の無い原文" }),
    () => door.defineBranch({ ...place, text: "x\ny" }),
    () => door.recordExemplar({ ...place, title: "t", addressee: null, annotations: [] }),
    () => door.move({ ...place, entry_id: 999 }),
    () => door.moveBranch({ workspace: null, path: "a//b", to_workspace: "reeef", to_path: "a//b" }),
  ]) {
    expect(write).toThrow("unknown workspace: reeef");
  }
});

it("扉を組んだ後に workspace が別の repo で登録し直されると、次の書き込みは新しい宣言で記録を付け、時刻も書くたびに読む(ADR 0435 決定1)", async () => {
  let repo = "fixture/reef";
  const { clock, door, storeEventsOf } = board({ resolveWorkspace: (name) => ({ ...declared(name ?? "tidepool"), repo }) });
  const record = () => storeEventsOf(() => door.recordKnowledge({ workspace: "reef", path: "notes", title: "t", text: "x" }));

  expect(record()).toMatchObject([{ created_at: "1970-01-01T00:00:00.000Z", payload: { entry: { declared_repo: "fixture/reef" } } }]);
  repo = "fixture/reef-next";
  await clock.advance(1000);
  expect(record()).toMatchObject([{ created_at: "1970-01-01T00:00:01.000Z", payload: { entry: { declared_repo: "fixture/reef-next" } } }]);
});
