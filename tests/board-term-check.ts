/** 盤面の語の守り(ADR 0438 決定6)の照合の部品。production に呼び手が無いのでテスト側に置く(ADR 0107 決定5)。 */
import { readFileSync } from "node:fs";
import { BOARD_TERMS } from "../src/board-terms.js";

const ENGLISH_TERM = /^[A-Za-z][A-Za-z0-9 '/.-]*$/;

/** `X(Y)` の英語の側、括弧の無い英語の語、` / ` で並べた見出しは語ごとに。英語の側が無い句(`**Interview の対象**`・`` **`off`** ``)は取らない。
 *  `parseGlossary` は括弧の前を英語と読む(日本語が先の見出しを逆に取る —— #3979)ので使わない。 */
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

/** 大文字小文字を区別せず、派生形(settles / unsettled / reviewer)を含めて照合する。snake_case の識別子(`task_id`)は語として数えない。 */
export function termPattern(term: string): RegExp {
  const words = term.toLowerCase().split(/[\s-]+/);
  const last = words.pop()!;
  const stem = last.replace(/(ing|ed|es|e|s|d)$/, "");
  const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const body = [...words.map(escape), escape(stem.length >= 4 ? stem : last)].join("[\\s-]+");
  return new RegExp(`(?<![\\w])(?:un)?${body}[a-z]*(?![\\w])`, "i");
}

const normalize = (text: string) => text.replace(/\s+/g, " ");

/** 文の変種1つに出た照合語のうち、出所の定義を運ばず例外にも無いもの(テスト2)。 */
const PATTERNS = new Map([...GLOSSARY_TERMS].map((term) => [term, termPattern(term)]));
const DEFINITIONS = new Map<string, string>(Object.values(BOARD_TERMS).map(({ glossary, definition }) => [glossary, normalize(definition)]));

export function undefinedTerms(text: string, exceptions: Readonly<Record<string, string>>): string[] {
  const prose = normalize(text);
  const definitions = DEFINITIONS;
  return [...GLOSSARY_TERMS].filter((term) => {
    if (term in exceptions || !PATTERNS.get(term)!.test(prose)) return false;
    const definition = definitions.get(term);
    return definition === undefined || !prose.includes(definition);
  });
}

/** 例外の一覧(ADR 0438 決定2): 入力の中身が意味を語る語(c)と、平叙の英語として使う語(d)。語ごとに理由の1行。 */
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
  Interview: "(c) Interview を測る読み手は自分の purpose(hypothesis)と出題の verb を持つ。他の読み手には seed や score の出所の名前として出るだけで、行為はそれに依らない",
  Definition: "(d) 平叙の英語「定義」: agent の定義は本文、枝の定義は「そこに何を置くか」と使う文自身(Memory 節の前置き・list_memory_branches)が言う",
  "Meta-review": "(c) meta-review の読み手は自分の purpose が、修理子は親の題(purpose の引用)がそれを示す。management では周期の設定の名前として出るだけ",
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
  Attribution: "(c) 帰責の判定そのものは読み手の入力の行(cause・evidence)が運び、Board call の判事には prompt が判定の中身を言う",
  "Completion report": "(d) 平叙の英語「完了の報告」: complete_task の欄の説明が何を書くかを言う",
  "Execution setting": "(d) 平叙の英語: provider / model / effort / advisor の組で、使う文が括弧でその組を言う",
  Workbench: "(d) human の読み手(management)の open_workbench が「the board があなたに作る checkout」と言い、他は同じ面で名前として出る",
  Cancel: "(d) 平叙の英語「取り消す」",
  Seed: "(d) routing の材料と list_routing_shadow の文が、使う場所で seed が何か(受理された採点・人間が足した観測の行)を言う",
  Subagent: "(d) 平叙の英語: harness の subagent 機能。doctrine は adapter の機構の名前で言う(ADR 0157 決定2)",
  Advisor: "(d) execution setting の欄の値(advisor の有無)で、使う文が括弧で組を言う。advisor を使うかは読み手の選択ではない",
  Slot: "(d) どの文も verb の結果として slot を空ける、または slot を占める task と言うだけで、slot について読み手が選ぶ行為は無い",
  retry: "(d) 平叙の英語「やり直す」",
  protected: "(d) 平叙の英語: protected branch は git の保護された branch の普通の意味",
  blocked: "(d) 平叙の英語「止められる」: verb の結果として task が待つことを言うだけ",
  defer: "(d) 平叙の英語「先送り」: 使う文自身が「人間が決めなかった提案」と言う",
  "Board call": "(d) management の設定と routing の設定の欄名の中でだけ出て、どの設定が何に効くかは同じ文が括弧で言う",
  "Human stop": "(d) 平叙の英語「人間が止めた」: Board call と材料は人間の理由(human_stop.reason)を入力に持つ",
  "Instruction file": "(d) 使う文自身が「agents read them as instructions」と言う",
  seen: "(d) 平叙の英語「見た」",
  "Worker session": "(d) 平叙の英語「worker の1回の実行」",
  Claude: "(d) model の名前(claude-sonnet-5-5 等)と製品名で、盤面の語ではない",
  "stop attribution": "(c) management の halted refire の行の種別の名前で、同じ文が target(人間の停止の event id)を言う",
  type: "(d) 平叙の英語「種類」: task の type の値(work / review / interview)を名指す",
  Floor: "(d) Tier の定義の「quality floor」(品質の下限)でだけ出る。盤面の床(安全の下限)の意味では使わない",
  "Interview room": "(d) 使う文自身が「your checkout of the interview room」と、読み手の作業ディレクトリとして言う",
  Auditor: "(c) review の値 auditor としてだけ出て、欄の record が誰に割り当てたか(board の reviewer の役)を言う(ADR 0324 決定4)。RCA の題の印も同じ",
  "Head repo": "(d) 使う文自身が括弧で「a fork of the workspace's repo」と言う",
  "Default agent": "(d) 平叙の英語「既定の agent」: 受験者を走らせるのは盤面で、読み手はどの agent かを選ばない",
  Precedent: "(d) 平叙の英語「先例」: list_precedents の行として出て、その説明が行の中身を言う",
  "Instruction maintainer": "(d) 使う文が「only an instruction maintainer may change them」と、行為の可否で言う",
  Maintainer: "(d) Instruction maintainer の文の中でだけ出る",
  Triage: "(d) Triage session の文の中でだけ出る",
  "Triage session": "(d) 人間が log を流し読みする場の名前で、読み手(management・halted refire の行)の行為はそれに依らない",
  Held: "(d) 平叙の英語「止め置かれる」: declare_premise_breach が何が放すか(分解判断の書き手の判断)を言う",
  Status: "(d) 平叙の英語「状態」: task の status の値を返す欄名",
  "Built-in agent": "(d) 平叙の英語「組み込みの agent」: 設定を拒む条件として出るだけ",
  Teardown: "(d) 平叙の英語「片付け」: list_queue の欄名(teardown)の説明",
  Episode: "(d) 平叙の英語「出来事」: record_behavior の欄が event id で何を引くかを言う",
  "Tree context": "(d) complete_task の欄名(tree_context)で、欄の説明が中身を言う",
  Harness: "(d) 平叙の英語: worker を走らせる CLI(doctrine の拒否の出所)",
  Role: "(d) 平叙の英語「役」: 欄の record の「board's reviewer role」で、誰に割り当てたかの事実として言う",
  "Issue-backed task": "(d) 平叙の英語: GitHub issue に連動した task として、登録の門の prompt が自分で言う",
  "Trusted writer": "(d) 平叙の英語「信頼された書き手」: 文は盤面がその判断をした結果だけを言う",
  "Dangerous value": "(d) 使う文自身が括弧で値の一覧を言う",
  "Management MCP": "(d) instructions 自身が「a human-facing control surface」と言う",
  Escalation: "(d) 平叙の英語「上申」: その名の verb を持つ読み手には verb の説明がある",
  Watchdog: "(d) 平叙の英語: 失敗 question の出所の名前として出るだけ",
  "Queue order": "(d) 平叙の英語「列の順」",
  Transcript: "(d) 平叙の英語「記録」",
  Selector: "(d) list_routing_shadow の欄(selector の source)の名前として出るだけで、routing の読み手の判断は Learner と行の実績に依る",
  Quarantine: "(d) 平叙の英語「隔離」: 提案を拒む条件(走れる行が無い)として出るだけで、同じ文が括弧で言う",
  reclaimed: "(d) list_queue の欄名(pendingReclaim)の説明",
  "force reclaim": "(d) list_queue の欄名(pendingReclaim)の説明",
  Intake: "(d) 使う文自身が「`take in` の答えが tip を書く question」と言う",
  absent: "(d) 平叙の英語「無い」",
  Throttle: "(d) throttled の文の中でだけ出る",
  throttled: "(d) 平叙の英語「絞られている」: advisor の値 fable_then_opus の説明で、窓が絞られている間 opus に落ちることを同じ文が言う",
  "Risk flag": "(d) complete_task の結果の条件として出るだけ",
  "Start work": "(d) その名の verb 自身の説明",
};
