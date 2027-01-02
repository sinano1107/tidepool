/** 盤面の語の守り(ADR 0438 決定6)の照合と描画の部品。production に呼び手が無いのでテスト側に置く(ADR 0107 決定5)。 */
import { readFileSync } from "node:fs";
import { BOARD_ACTOR_ID } from "../src/actor-id.js";
import { authorityScope, BOARD_TERMS } from "../src/board-terms.js";
import type { Db } from "../src/db.js";
import { appendEvent, listEvents } from "../src/events.js";
import { humanEntryInput, recordBehavior, recordKnowledge } from "../src/memory.js";
import { registerMetaReview } from "../src/meta-review.js";
import { completeTask, getTask, listBoard, listChildren, pickupTask, poseProbe, registerResolver, registerTask, type Task } from "../src/tasks.js";
import { recordHumanStop } from "../src/watchdog.js";
import { declared, fixtureMemoryWrites } from "./declared.js";
import { auditorRcaOn, HUMAN_WEBUI, interviewExaminee, judgmentRepairTask, POSED_HEAD, poseAccepted, routingJudgmentRepairTask, WORK_COMPLETION, WORKER_SPAWNED } from "./harness.js";

const ENGLISH_TERM = /^[A-Za-z][A-Za-z0-9 '/.-]*$/;

/** `X(Y)` の英語の側、括弧の無い英語の語、` / ` で並べた見出しは語ごとに。英語の側が無い句(`**Interview の対象**`・`` **`off`** ``)は取らない。
 *  翻訳用の `parseGlossary` と違い、対訳のない語も照合する。 */
function englishSides(phrase: string): string[] {
  const pair = phrase.match(/^(.+?)[((](.+)[))]$/);
  const sides = pair ? [pair[1]!.trim(), pair[2]!.trim()] : phrase.split(" / ").map((side) => side.trim());
  return sides.filter((side) => ENGLISH_TERM.test(side));
}

/** 照合する盤面の語: GLOSSARY.md の見出しの語と、項目の中で太字で定義された英語の語(ADR 0438 決定6)。 */
export function glossaryTerms(markdown: string): Set<string> {
  const headings = [...markdown.matchAll(/^## (.+)$/gm)].map((m) => m[1]!.trim());
  const bold = [...markdown.matchAll(/\*\*([^*\n]+)\*\*/g)].map((m) => m[1]!.trim());
  // 見出しと太字で大文字小文字だけ違う語(Workspace / workspace)は1語 —— 照合は大文字小文字を区別しない
  const terms = new Map([...headings, ...bold].flatMap(englishSides).map((term) => [term.toLowerCase(), term] as const).reverse());
  return new Set(terms.values());
}

export const GLOSSARY_TERMS = glossaryTerms(readFileSync(new URL("../GLOSSARY.md", import.meta.url), "utf8"));

/** 大文字小文字を区別せず、派生形(settles / unsettled / reviewer)を含めて照合する。`_` も語の区切りに読む —— 欄名や verb の名前
 *  (`risk_flag`・`declare_premise_breach`)も読み手に語として届く。 */
export function termPattern(term: string): RegExp {
  const words = term.toLowerCase().split(/[\s-]+/);
  const last = words.pop()!;
  const stem = last.replace(/(ing|ed|es|e|s|d)$/, "");
  const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const body = [...words.map(escape), escape(stem.length >= 4 ? stem : last)].join("[\\s_-]+");
  return new RegExp(`(?<![a-z0-9])(?:un)?${body}[a-z]*(?![a-z0-9])`, "i");
}

const normalize = (text: string) => text.replace(/\s+/g, " ");
const PATTERNS = new Map([...GLOSSARY_TERMS].map((term) => [term, termPattern(term)]));
const DEFINITIONS: ReadonlyArray<readonly [string, string]> = [
  ...Object.values(BOARD_TERMS).map(({ glossary, definition }) => [glossary, normalize(definition)] as const),
  [BOARD_TERMS.authority.glossary, normalize(authorityScope)],
];

/** 文の変種1つに出た照合語のうち、出所の定義を運ばず例外にも無いもの(テスト2)。語は運んだ定義の文の外で数える —— 定義の文の中の語は
 *  出所が持ち、review が見る(ADR 0438 決定6: 内容の食い違いは review)。 */
export function undefinedTerms(text: string, exceptions: Readonly<Record<string, string>>): string[] {
  const prose = normalize(text);
  const carried = [...DEFINITIONS].filter(([, definition]) => prose.includes(definition));
  const outside = carried.reduce((rest, [, definition]) => rest.replaceAll(definition, " "), prose);
  return [...GLOSSARY_TERMS].filter((term) => !(term in exceptions) && PATTERNS.get(term)!.test(outside) && !carried.some(([glossary]) => glossary === term));
}

/** 描いた文の変種。同じ文は1度だけ照合し、`part` は描いた部品の名前(テスト3 の分子)。 */
export function variantSet() {
  const variants = new Map<string, string>();
  const rendered = new Set<string>();
  const add = (part: string, variant: string, text: string) => {
    if (text.trim() === "") return;
    rendered.add(part);
    if (![...variants.values()].includes(text)) variants.set(variant, text);
  };
  return { variants, rendered, add };
}

/** 2つのテストが同じ描画を読む(makeWorkspace・tempDir は test の中でしか呼べないので、最初の test が描く)。 */
export const once = <T>(render: () => Promise<T>) => {
  let rendering: Promise<T> | undefined;
  return () => (rendering ??= render());
};

/** テスト2: 変種ごとに、定義を運ばず例外にも無い照合語を並べる。 */
export const leaks = (variants: ReadonlyMap<string, string>) =>
  [...variants].flatMap(([variant, text]) => {
    const terms = undefinedTerms(text, TERM_EXCEPTIONS);
    return terms.length === 0 ? [] : [`${variant}: ${terms.join(", ")}`];
  });

/** #3977 の棚卸しの読み手(setup は db —— ADR 0107 決定4)。修理子の fixture は前の周期の meta-review を閉じるので、meta-review より先に作る。 */
export function boardReaders(db: Db, at: Date): Array<[string, Task]> {
  const work = (title: string) => registerTask(db, { type: "work", title, purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI);
  recordKnowledge(db, fixtureMemoryWrites(declared), { scope: null, path: "build", title: "Run the tests", text: "Run the tests.", source: { commit: "0a46a46" }, author: { activity: "worker_verb", name: "deckhand" } }, "worker", at);
  recordBehavior(db, declared, humanEntryInput(db, { workspace: null, path: "review", title: "Fold duplicates first", text: "x", addressee: null }), "webui", at);
  const ship = work("ship");
  // ADR 0481 決定6: 前の解放で取り置いた ref と項目を、開いた checkout の記録で注入する。保護ブランチの ref も同じ記録から出る(ADR 0560 決定3)。
  const ref = `refs/board/kept/${ship.id}/1/0`;
  const sha = "a".repeat(40);
  appendEvent(db, {
    taskId: ship.id, actorId: BOARD_ACTOR_ID, origin: "board", at, payload: {
      kind: "task_checkout_beyond_branch_kept", path: "/before", pickup: 1,
      items: [{ kind: "ref", ref: "refs/heads/side", sha }], refs: [{ ref, sha, holds: "refs/heads/side" }], outside_worktrees: [],
    },
  });
  appendEvent(db, { taskId: ship.id, actorId: BOARD_ACTOR_ID, origin: "board", at, payload: { kind: "task_checkout_opened", path: "/checkout", board_refs: [{ ref, value: sha }, { ref: "refs/board/protected", value: sha }] } });
  const shipped = work("shipped");
  completeTask(db, shipped, WORK_COMPLETION, "reef-crab", at, "worker");
  const resolver = registerResolver(db, getTask(db, shipped.id)!, {
    mark: { target: `task/${shipped.id}`, counterpart: "refs/heads/main" }, conflicted: ["feature.txt"], prNumber: null,
  }, at)!;
  const integration = listChildren(db, shipped.id).find((child) => child.type === "review")!;
  // 置き換えた指示の file を読む review(ADR 0448 決定5): この session の checkout に置き換えの記録がある
  for (const payload of [
    // task の差分の始点(ADR 0457 決定4)を持つ checkout
    { kind: "task_checkout_opened" as const, path: "/checkout", task_diff: { task: shipped.id, start: "0".repeat(40) } },
    { kind: "review_instruction_replacement" as const, checkout: "/checkout", tip: "0".repeat(40), versions: [{ path: "AGENTS.md", version: "1" }] },
  ])
    appendEvent(db, { taskId: integration.id, actorId: BOARD_ACTOR_ID, origin: "board", at, payload: payload as never });
  const interview = (fields = {}) =>
    registerTask(db, { type: "interview", title: "interview", hypothesis: "h", tier: "standard", interview_targets: [{ provider: "anthropic", model: "claude-opus-5-5", effort: "high" }], ...fields }, at, ...HUMAN_WEBUI);
  const probe = { title: "add a parser", probe: "write a parser", completion_criteria: "the parser works", rubric: "tests pass" };
  const posedRoot = interview();
  poseAccepted(db, posedRoot, probe, "auditor", at, "worker", POSED_HEAD);
  // 人間の停止を材料にした RCA(ADR 0310): complete_rca と propose_from_material が停止を指す
  const stopped = pickupTask(db, work("stopped"), "deckhand", at, { assignee: "deckhand" })!;
  appendEvent(db, { taskId: stopped.id, actorId: "deckhand", origin: "board", at, payload: WORKER_SPAWNED });
  recordHumanStop(db, stopped.id, "wrong approach", at, "webui");
  const stop = listEvents(db, stopped.id).find((event) => event.kind === "session_stopped_by_human")!;
  const stopRca = registerTask(db, { type: "review", title: "rca", purpose: "p", completion_criteria: "c", parent_id: stopped.id, assignee: "deckhand", opened_on_event_ids: [stop.id] }, at, ...HUMAN_WEBUI);
  // 盤面が purpose と完了基準を書かない review(ADR 0461 決定3): 人間が親を名指した review 子と、親の無い独立監査
  const reviewChild = registerTask(db, { type: "review", title: "look again", purpose: "p", completion_criteria: "c", parent_id: shipped.id }, at, ...HUMAN_WEBUI);
  const independentAudit = pickupTask(db, registerTask(db, { type: "review", title: "audit", purpose: "p", completion_criteria: "c" }, at, ...HUMAN_WEBUI), "deckhand", at, { assignee: "deckhand" })!;
  const memoryRepair = judgmentRepairTask(db, at, { rows: "both" });
  // 差分の始点が無い checkout(ADR 0457 決定4): 修理が完了せずに決着した
  appendEvent(db, { taskId: memoryRepair.id, actorId: BOARD_ACTOR_ID, origin: "board", at, payload: { kind: "task_checkout_opened", path: "/repair", task_diff: { task: shipped.id, none: "repair_not_completed" } } });
  const routingRepair = routingJudgmentRepairTask(db, at);
  registerMetaReview(db, "memory", at);
  registerMetaReview(db, "routing", at);
  const metaReview = (subject: string) => getTask(db, listBoard(db).find((task) => task.meta_review_subject === subject && task.status === "todo")!.id)!;
  return [
    ["work", ship],
    ["conflict resolver", resolver],
    ["integration review", integration],
    ["interview root", interview({ evidence_task_ids: [ship.id] })],
    ["posed interview root", posedRoot],
    ["examinee", interviewExaminee(db, at)],
    ["audit", poseProbe(db, interview(), probe, "auditor", at, "worker", POSED_HEAD)],
    ["auditor rca", auditorRcaOn(db, work("objected"), at)],
    ["stop rca", stopRca],
    ["review child", reviewChild],
    ["independent audit", independentAudit],
    ["memory_repair", memoryRepair],
    ["routing_repair", routingRepair],
    ["memory meta-review", metaReview("memory")],
    ["routing meta-review", metaReview("routing")],
  ];
}

/** 例外の一覧: 入力の中身が意味を語るので名前のままの語(c —— ADR 0438 決定2)と、平叙の英語として使う語(d —— #3977 の spec)。
 *  語ごとに理由の1行。名前だけで、それに依る行為が無い語は例外にせず言い換える(ADR 0438 決定2)。 */
export const TERM_EXCEPTIONS: Readonly<Record<string, string>> = {
  Task: "(d) 平叙の英語: 盤面の task は「頼まれた仕事の1単位」の普通の意味のまま読んで行為が変わらない",
  read: "(d) 平叙の英語「読む」: 太字の read(read_memory が本文を返した記憶の id)はその普通の意味と同じで、読み手の行為を変えない",
  Board: "(d) 平叙の英語: 「盤面」は読み手に仕事を渡し記録する側を指す普通の名詞で、management の instructions は自分で定義を持つ",
  Review: "(d) 平叙の英語「見直し」: review task の読み手には自分の purpose が何を見直すかを言う",
  list: "(d) 平叙の英語「一覧」: 太字の (list) は review_by が list の欄だという注記で、盤面固有の意味を持たない",
  Worker: "(d) 平叙の英語: 仕事をした agent。Board call と RCA は入力の actor と decision log がその worker を示す",
  Workspace: "(d) 平叙の英語「作業場所」: worker には protocol が「cwd が task の workspace」と言い、management の欄は名前で引く",
  Memory: "(d) 平叙の英語「記憶」: 盤面の記憶を読み書きする文は verb の説明と Memory 節の前置きが種類と読み方を言う",
  next: "(d) 平叙の英語「次の」と、読み口の続きの印 `next`: 続きの印を使う文は自分で「next だけを渡して呼び直す」と言う",
  Question: "(d) 平叙の英語「問い」: 盤面が人間に立てる問いで、読み手の行為(提案・escalate)は verb の説明が言う",
  Registry: "(d) 平叙の英語「登録簿」: Board call の registry_commit の欄は自分で「agent 定義と authority profile を持つ git の repository」と言う",
  purpose: "(d) 平叙の英語「目的」: task prompt の Purpose: の欄名で、中身は入力そのもの",
  Assignee: "(d) 平叙の英語「割り当てられた者」",
  "Decision log": "(d) 平叙の英語「判断の記録」: worker は log_decision でそれを書く本人で、Board call には欄の record が行の形を言う",
  Provider: "(d) 平叙の英語: model を提供する事業者(anthropic / openai)。行の鍵の値として出る",
  Decompose: "(d) 平叙の英語「分ける」: 子 task への分割と、その分割を決めた判断(decomposition decision)。その名の verb を持つ読み手には verb 自身の説明がある",
  Commit: "(d) git の commit の普通の意味",
  shadow: "(d) routing の読み手にだけ「shadow rows」として出て、同じ文の Learner の定義が「shadow で記録する」意味を言う",
  Edit: "(d) 平叙の英語「編集」",
  "Allocation review": "(c) 読み手が読む list_allocations の行が評価の判定と cause を運び、その説明が欄を言う",
  Landing: "(d) 平叙の英語「着く」(issues land as repair tasks 等)と、merge を問う question の種別の名前: 使う文が merge の答えで言う。着地の手順を読み手が選ぶ文は無い",
  "Completion report": "(d) 平叙の英語「完了の報告」: complete_task の欄の説明が何を書くかを言う",
  "Task log": "(c) 書く worker には共通の指示が「この session の判明・決定・指摘の記録」と中身を言い、management の get_task は記録の event の名前で言う",
  "PR body": "(d) 平叙の英語「PR の本文」: worker に形を渡す節の見出しで、続く文が「その pull request の description」と言う",
  "Execution setting": "(d) 平叙の英語: provider / model / effort の組で、使う文が括弧でその組を言う",
  Workbench: "(d) human の読み手(management)の open_workbench が「the board があなたに作る checkout」と言い、他は同じ面で名前として出る",
  Cancel: "(d) 平叙の英語「取り消す」",
  Dependency: "(d) 平叙の英語「依存」: issue がほかの issue の決着を待つ関係で、GitHub の issue の依存と同じ意味のまま読んで行為が変わらない",
  Seed: "(d) routing の材料と list_routing_shadow の文が、使う場所で seed が何か(受理された採点・人間が足した観測の行)を言う",
  Subagent: "(d) 平叙の英語: harness の subagent 機能。doctrine は adapter の機構の名前で言う(ADR 0157 決定2)",
  retry: "(d) 平叙の英語「やり直す」",
  protected: "(d) 平叙の英語: protected branch は git の保護された branch の普通の意味",
  blocked: "(d) 平叙の英語「止められる」: verb の結果として task が待つことを言うだけ",
  defer: "(d) 平叙の英語「先送り」: 使う文自身が「人間が決めなかった提案」と言う",
  "Human stop": "(d) 平叙の英語「人間が止めた」: Board call と材料は人間の理由(human_stop.reason)を入力に持つ",
  "Instruction file": "(d) 使う文自身が「agents read them as instructions」と言う",
  "Worker session": "(d) 平叙の英語「worker の1回の実行」",
  Claude: "(d) model の名前(claude-sonnet-5-5 等)と製品名で、盤面の語ではない",
  Codex: "(d) path の名前(`.codex/skills/**`)の中にだけ出て、盤面の語ではない",
  "stop attribution": "(c) management の halted refire の行の種別の名前で、同じ文が target(人間の停止の event id)を言う",
  type: "(d) 平叙の英語「種類」: task の type の値(work / review / interview)を名指す",
  "Interview room": "(d) 使う文自身が「your checkout of the interview room」と、読み手の作業ディレクトリとして言う",
  Auditor: "(c) review の値 auditor としてだけ出て、欄の record が誰に割り当てたか(board の reviewer の役)を言う(ADR 0324 決定4)。RCA の題の印も同じ",
  "Head repo": "(d) 使う文自身が括弧で「a fork of the workspace's repo」と言う",
  "Default agent": "(d) 平叙の英語「既定の agent」: 受験者を走らせるのは盤面で、読み手はどの agent かを選ばない",
  Precedent: "(d) 平叙の英語「先例」: list_precedents の行として出て、その説明が行の中身を言う",
  "Instruction maintainer": "(d) 使う文が「only an instruction maintainer may change them」と、行為の可否で言う",
  Maintainer: "(d) Instruction maintainer の文の中でだけ出る",
  Held: "(d) 平叙の英語「止め置かれる」: declare_premise_breach が何が放すか(分解判断の書き手の判断)を言う",
  Status: "(d) 平叙の英語「状態」: task の status の値を返す欄名",
  Teardown: "(d) 平叙の英語「片付け」: list_queue の欄名(teardown)の説明",
  Episode: "(d) 平叙の英語「出来事」: record_behavior の欄が event id で何を引くかを言う",
  Harness: "(d) 平叙の英語: worker を走らせる CLI(doctrine の拒否の出所)",
  Role: "(d) 平叙の英語「役」: 欄の record の「board's reviewer role」で、誰に割り当てたかの事実として言う",
  "Issue-backed task": "(d) 平叙の英語: GitHub issue に連動した task として、登録の門の prompt が自分で言う",
  "Trusted writer": "(d) 平叙の英語「信頼された書き手」: 文は盤面がその判断をした結果だけを言う",
  "Dangerous value": "(d) 使う文自身が括弧で値の一覧を言う",
  "Management MCP": "(d) instructions 自身が「a human-facing control surface」と言う",
  Escalation: "(d) 平叙の英語「上申」: その名の verb を持つ読み手には verb の説明がある",
  "Queue order": "(d) 平叙の英語「列の順」",
  Transcript: "(d) 平叙の英語「記録」",
  reclaimed: "(d) list_queue の欄名(pendingReclaim)の説明",
  "force reclaim": "(d) list_queue の欄名(pendingReclaim)の説明",
  Intake: "(d) 使う文自身が「`take in` の答えが tip を書く question」と言う",
  absent: "(d) 平叙の英語「無い」",
  "Start work": "(d) その名の verb 自身の説明",
};
