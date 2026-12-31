import { BASE_BOARD_VERBS, type BoardVerbs } from "../src/task-verbs.js";

export type Verb = BoardVerbs extends ReadonlySet<infer V> ? V : never;

/** 盤面 verb の集合の期待値: 基本の一覧から `without` を外し、`plus` を足したもの。 */
export const baseVerbs = (without: readonly (typeof BASE_BOARD_VERBS)[number][] = [], plus: readonly Verb[] = []): BoardVerbs =>
  new Set<Verb>([...BASE_BOARD_VERBS.filter((verb) => !without.includes(verb)), ...plus]);
