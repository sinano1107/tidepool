import type { z } from "zod";
import { HUMAN_ACTOR_ID } from "./actor-id.js";
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { DomainError } from "./domain-error.js";
import type { EventOrigin } from "./events.js";
import { CheckoutHostError, GitToolError, UnreadableRefError } from "./git.js";
import { assertMemoryReferencesKnown, type MemoryReferenceDeps } from "./human-verbs.js";
import {
  currentDeclarations,
  defineMemoryBranch,
  foldMemoryEntries,
  HUMAN_AUTHOR,
  type humanBehaviorSchema,
  type humanDefinitionSchema,
  humanEntryInput,
  type humanExemplarSchema,
  type humanKnowledgeSchema,
  invalidateMemoryEntry,
  type invalidationSchema,
  type memoryBranchMoveSchema,
  type memoryFoldSchema,
  type memoryMoveSchema,
  memoryWriteDeps,
  moveMemory,
  moveMemoryBranch,
  recordBehavior,
  recordExemplar,
  recordKnowledge,
  restoreMemoryEntry,
} from "./memory.js";

export type HumanMemoryDoorDeps = MemoryReferenceDeps & { db: Db; clock: Clock };

/** ADR 0427 決定3: a write into a workspace reads the protected branch its record stands on (ADR 0435 決定2). When git or the host fails that read,
 *  the human is refused with what failed; only a ref git could not read is for them to repair. The answers to a proposal need no such refusal:
 *  what an approval writes keeps its record or goes to the whole board. */
const refusingUnreadable = <I, R>(write: (input: I) => R) => (input: I): R => {
  try {
    return write(input);
  } catch (err) {
    if (err instanceof UnreadableRefError) throw new DomainError(`${err.message}. Repair it by hand, then write again.`);
    if (err instanceof GitToolError || err instanceof CheckoutHostError) throw new DomainError(err.message);
    throw err;
  }
};

/** 人間が記憶に書く9つの操作の扉(ADR 0525 決定4)。2つの口(settings の HTTP / 管理MCP)は操作と入力だけを渡し、人間の名義・参照名の門・
 *  宣言・時刻は扉が持つ。拒否は例外のまま通す(決定5)。門が掛かるのは4つの記録と、移動・枝の移動の行き先だけ(ADR 0173 決定2)。 */
export function humanMemoryDoor(deps: HumanMemoryDoorDeps, origin: EventOrigin) {
  const { db, clock } = deps;
  // 名前ごとに1度だけ引いて覚える値なので、扉でなく操作ごとに組む(ADR 0435 決定1)
  const declarations = () => currentDeclarations(deps);
  /** 直書きの入力: 参照名の門を通してから humanEntryInput。編集(supersedes)も同じ門を通り、削除済みの宛先・scope のままの編集は
   *  拒む(ADR 0173 決定3)。 */
  const gated = <T extends Parameters<typeof humanEntryInput>[1] & { addressee?: string | null }>(input: T) => {
    assertMemoryReferencesKnown(deps, input);
    return humanEntryInput(db, input);
  };
  return {
    recordKnowledge: refusingUnreadable((input: z.infer<typeof humanKnowledgeSchema>) => recordKnowledge(db, memoryWriteDeps(declarations()), gated(input), origin, clock.now())),
    defineBranch: refusingUnreadable((input: z.infer<typeof humanDefinitionSchema>) => defineMemoryBranch(db, declarations(), gated(input), origin, clock.now())),
    recordBehavior: refusingUnreadable((input: z.infer<typeof humanBehaviorSchema>) => recordBehavior(db, declarations(), gated(input), origin, clock.now())),
    recordExemplar: refusingUnreadable((input: z.infer<typeof humanExemplarSchema>) => recordExemplar(db, declarations(), gated(input), origin, clock.now())),
    /** ADR 0162 決定1: 既にある後継への畳み。畳んだ者は無効化 event の activity に載る。 */
    fold: (input: z.infer<typeof memoryFoldSchema>) => foldMemoryEntries(db, declarations(), { ...input, author: HUMAN_AUTHOR }, origin, clock.now()),
    invalidate: (input: z.infer<typeof invalidationSchema> & { entry_id: number }) => ({ event_id: invalidateMemoryEntry(db, input, HUMAN_ACTOR_ID, origin, clock.now()) }),
    /** ADR 0162 決定4: 盤面が本文を写す移動。移した者は event の activity に載り、書き手は旧を継ぐ。 */
    move: refusingUnreadable(({ entry_id, workspace, path }: z.infer<typeof memoryMoveSchema> & { entry_id: number }) => {
      assertMemoryReferencesKnown(deps, { workspace });
      return moveMemory(db, declarations(), { entry_id, scope: workspace, path, mover: HUMAN_AUTHOR }, origin, clock.now());
    }),
    /** 門は行き先だけ —— 移動元が消えた workspace の孤立を生きた置き場へ移せるように(ADR 0173 決定2)。 */
    moveBranch: refusingUnreadable(({ workspace, path, record, to_workspace, to_path, merge }: z.infer<typeof memoryBranchMoveSchema>) => {
      assertMemoryReferencesKnown(deps, { workspace: to_workspace });
      return moveMemoryBranch(db, declarations(), { scope: workspace, path, record, to_scope: to_workspace, to_path, merge, mover: HUMAN_AUTHOR }, origin, clock.now());
    }),
    /** ADR 0163: 無効化済みのエントリの本文の側を同じ置き場に写す復元。復元した者は作成 event の activity に載る。 */
    restore: ({ entry_id }: { entry_id: number }) => restoreMemoryEntry(db, declarations(), { entry_id, restorer: HUMAN_AUTHOR }, origin, clock.now()),
  };
}
