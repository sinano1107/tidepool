export { whyInvalidClockTime } from "./clock-time.js";
export { renderPassedCompletionDoc, renderTreeContext } from "./completion-records.js";
export { conversationBlocks, displayedToReport, messageIds } from "./conversation-messages.js";
export { EFFORT_LEVELS, whyInvalidEffort } from "./effort.js";
export { whyInvalidOffset } from "./pace-offset-rule.js";
export { whyNotPositiveInteger } from "./positive-integer.js";
export { whyInvalidPrice } from "./price.js";
export { whyInvalidProviderRank } from "./provider.js";
export { whyInvalidRegistryName } from "./registry-name.js";
export { normalizeText, whyBlank } from "./required-text.js";
export { whyInvalidSkillAllowlist } from "./skill-allowlist.js";
export { isSettled } from "./task-status.js";

import { HUMAN_ACTOR_ID } from "./actor-id.js";
// 完了時レビューの統合点と欄の規則の正本(ADR 0111 追記8 / ADR 0374 決定14・15)。
// WebUI へは scripts/build-webui-bundle.mjs が bundle して `TidepoolRules` として届ける(ADR 0209)ので、
// ここから届くファイルは DB や fs に触れてはならない。
import { normalizeText } from "./required-text.js";

/** 写した原文の言語の正本(ADR 0223 決定2、申告の無い書き込み —— ADR 0230 決定2): 原文が写した相手の原文と一致すれば、
 *  その言語が1つに揃うときだけそれを継ぎ、一致が無いか割れたら `current`(人間の面では今の表示言語)。Knowledge / Behavior /
 *  Definition は title と text の組で、Exemplar の注釈は title を持たず text だけで比べる。サーバの書き込みと、保存したときに
 *  付く言語を前もって出す WebUI の原文欄のラベル(ADR 0230 決定4)が同じ関数を呼ぶ。 */
export function copiedOriginalLanguage(
  typed: { title?: string; text: string },
  copied: ReadonlyArray<{ title?: string; text: string; language: string } | null | undefined>,
  current: string,
): string {
  const title = typed.title === undefined ? undefined : normalizeText(typed.title);
  const text = normalizeText(typed.text);
  const languages = new Set(copied.filter((c) => c?.text === text && c.title === title).map((c) => c!.language));
  return languages.size === 1 ? [...languages][0]! : current;
}

/** ADR 0015 精密化(同日の追記): 人間が書いたものはペイロードで訳さない —— 書き手は記録の event の actor(完了報告と木の文脈は
 *  完了を出した記録の主体、ADR 0466 決定1)。サーバの翻訳の拒否と WebUI の訳のスイッチが同じこれを読む。 */
export const writtenByHuman = (actorId: string): boolean => actorId === HUMAN_ACTOR_ID;

export interface ReviewSubject {
  type: string;
  /** ルートかどうかは親の有無で決まる。 */
  parent_id?: string | null;
  /** 空・未指定は既定の agent で、human でない側に入る。 */
  assignee?: string | null;
  review_flag?: boolean | number | null;
  risk_flag?: boolean | number | null;
  /** Interview の受験者か。親は無いが root ではない(ADR 0267 決定1)。 */
  examinee?: boolean;
}

function whyNotReviewableWork(t: ReviewSubject): string | undefined {
  if (t.type !== "work") return "completion review fires for work tasks only";
  if (t.examinee) return "an Interview examinee's answer is evaluated only by its Interview's scoring";
  return undefined;
}

function whyNotReviewPoint(t: ReviewSubject): string | undefined {
  if (t.parent_id && !t.review_flag && !t.risk_flag) {
    return "a child task's completion raises a review only with review_flag or risk_flag";
  }
  return undefined;
}

const HUMAN_REVIEW_FIELDS = "a human-assigned task accepts review fields only at completion with a task branch";

/** 登録・Edit で完了時レビューの指名欄が使えない理由(拒否の文の後半)。 */
export function whyReviewDesignationIsInert(t: ReviewSubject): string | undefined {
  return whyNotReviewableWork(t) ??
    (t.assignee === HUMAN_ACTOR_ID ? HUMAN_REVIEW_FIELDS : whyNotReviewPoint(t));
}

/** review_flag が意味を持たない理由。持つなら undefined。 */
export function whyReviewFlagIsInert(t: ReviewSubject): string | undefined {
  const refusal = whyNotReviewableWork(t);
  if (refusal) return refusal;
  if (t.assignee === HUMAN_ACTOR_ID) return HUMAN_REVIEW_FIELDS;
  return t.parent_id ? undefined : "every root is already reviewed on completion";
}

/** ADR 0374 決定14 / ADR 0111 Status 追記: 起票は指名欄の出し分けから独立して統合点を読む。 */
export function raisesCompletionReview(t: ReviewSubject & { has_task_branch: boolean }): boolean {
  return (t.assignee !== HUMAN_ACTOR_ID || t.has_task_branch) &&
    whyNotReviewableWork(t) === undefined && whyNotReviewPoint(t) === undefined;
}

/** ADR 0374 決定14・15: 人間担当の work はタスクブランチがあるときだけ、完了の扉で指名する。 */
export function humanCompletionReviewFields(t: ReviewSubject & { has_task_branch: boolean }): { flag: boolean; designation: boolean } {
  const eligible = t.assignee === HUMAN_ACTOR_ID && t.has_task_branch && whyNotReviewableWork(t) === undefined;
  return {
    flag: eligible && !!t.parent_id && !t.risk_flag,
    designation: eligible && whyNotReviewPoint(t) === undefined,
  };
}

/** tier / priority が意味を持たない理由。持つなら undefined。review task の要求は review_tier だけである
 *  (ADR 0111 追記10)。Interview の root の tier は測る段で、priority は review と同じく効かない(ADR 0273 決定6)。
 *  登録の拒否と #1552 の Edit が同じ関数を呼ぶ。 */
export function whyExecutionRequestIsInert(t: Pick<ReviewSubject, "type">, field: "tier" | "priority"): string | undefined {
  if (t.type === "interview" && field === "priority") return "an Interview root runs at the board's review priority; its tier is the measured tier";
  return t.type === "review" ? "a review task runs at its review_tier; tier and priority are for work tasks only" : undefined;
}

/** その名前が type の assignee に取れない理由。取れるなら undefined。組み込み agent が取れるのは reviewer 定数の授権で
 *  走れる type(review / interview / memory_repair / routing_repair、ADR 0275 決定1 / ADR 0279 決定4)なので、組み込みに解決される名前は
 *  work / question に取れない。
 *  登録・Edit・decompose の門と、WebUI の Assignee 候補の出し分けが同じ関数を呼ぶ(ADR 0235 決定3)。 */
export function whyAssigneeCannotTake(name: string, type: string, resolvesToBuiltIn: boolean): string | undefined {
  return (type === "work" || type === "question") && resolvesToBuiltIn
    ? `agent ${name} is the built-in agent, which runs only reviews, Interviews, memory repairs and routing repairs`
    : undefined;
}

/** registry の候補のうち、その type の assignee に取れる名前 —— 登録 form・下書き・宛先の question が同じ規則で並べる(ADR 0235 決定3)。 */
export function assigneesThatCanTake(candidates: { assignees: string[]; builtIns: string[] }, type: string): string[] {
  return candidates.assignees.filter((name) => whyAssigneeCannotTake(name, type, candidates.builtIns.includes(name)) === undefined);
}

/** workspace を選べるのは根だけで、親を持つ task は type を問わず workspace の欄を持たない(ADR 0384 決定1)。
 *  人間の登録・分解・Edit の門と、WebUI の Edit 画面の Workspace 欄の出し分けが同じ関数を呼ぶ。 */
export const hasWorkspaceField = (t: Pick<ReviewSubject, "parent_id">): boolean => !t.parent_id;

/** 「CI の赤を追わない」を持てるのは、盤面が PR を開く根の work だけ(ADR 0516 決定8)—— 受験者は着地しない。登録と Edit の門と、WebUI の
 *  登録画面と編集画面の欄の出し分けが同じ関数を呼ぶ。 */
export const leaveCiRedCarriesMeaning = (t: Pick<ReviewSubject, "type" | "parent_id" | "examinee">): boolean => t.type === "work" && !t.parent_id && !t.examinee;

export const reviewDesignationCarriesMeaning = (t: ReviewSubject): boolean => whyReviewDesignationIsInert(t) === undefined;
export const reviewFlagCarriesMeaning = (t: ReviewSubject): boolean => whyReviewFlagIsInert(t) === undefined;
