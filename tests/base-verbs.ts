import { BASE_BOARD_VERBS, type BoardVerb, type BoardVerbs } from "../src/task-verbs.js";

/** 盤面 verb の集合の期待値: 基本の一覧から `without` を外し、`plus` を足したもの。 */
export const baseVerbs = (without: readonly (typeof BASE_BOARD_VERBS)[number][] = [], plus: readonly BoardVerb[] = []): BoardVerbs =>
  new Set<BoardVerb>([...BASE_BOARD_VERBS.filter((verb) => !without.includes(verb)), ...plus]);
