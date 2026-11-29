import type { BoardCallAnswer, BoardCallSetting } from "./board-call-usage.js";
import type { Cause } from "./cause.js";
import type { Db } from "./db.js";
import { type EventPayload, getEvent, listEvents } from "./events.js";
import { episodeMarkerKinds, type MarkerKind } from "./precedent.js";
import { type Tier, tierNameOf } from "./tier.js";

/** 「この結果に対する実行設定は適切だったか」の4値(GLOSSARY.md「配分評価」)。
 *  `overpowered` は成功 episode からの唯一の下方向信号(ADR 0111 決定4)。 */
export const ALLOCATIONS = ["appropriate", "underpowered", "overpowered", "uncertain"] as const;
export type Allocation = (typeof ALLOCATIONS)[number];

/** Board call の構造化出力(spec #541「配分評価」)。 */
export interface AllocationJudgment {
  allocation: Allocation;
  cause: Cause;
  evidence: string;
}

type Exited = Extract<EventPayload, { kind: "worker_exited" }>;

/** Board call に渡す入力。**model 名を持つのは Board call だけ** —— review session
 *  はこれを見ない(ADR 0111 決定4)。`usage` の null は worker_exited の usage 欠測、`actions` の null は Precedent の
 *  episode 行が無い session。`output_observations` の null は exit が無いか復旧が transcript を読めなかった session(ADR 0432 決定2)、
 *  `output_observations.advisor.usage` の null は測れなかった費用。Codex の session は `output_observations` と `actions` の欄を
 *  持たない —— 構造的に観測できない欄は外し、null は観測できたが観測しなかったときに限る(ADR 0432 決定4)。 */
export interface AllocationReviewInput {
  verdict: string | null;
  findings: string | null;
  setting: Pick<
    Extract<EventPayload, { kind: "worker_spawned" }>,
    "provider" | "model" | "effort" | "advisor" | "source"
  >;
  tier: Tier;
  usage: Exited["usage"];
  output_observations?: Pick<Exited, "model_swaps" | "refusals" | "advisor"> | null;
  actions?: { advisor_consultations: number; compactions: number; commits: number } | null;
}

/** The Board call seam (draft / translation client と同型): `setting` は盤面が
 *  表から解決した Board call 自身の model / effort であり、`input.setting` (判定
 *  対象の worker が走った設定)とは別物。 */
export interface AllocationClient {
  judge(
    input: AllocationReviewInput,
    setting: BoardCallSetting,
  ): Promise<BoardCallAnswer<AllocationJudgment>>;
}

/** 入力の組み立て(ドメイン層の純関数、spec #541)。verdict と findings は統合レビューの判断の行(ADR 0278 決定5)、実行設定と出所は
 *  被レビュー task の対象 `worker_spawned`、走った段はその `tier_id` の名前、usage はその session の `worker_exited`、
 *  行動列は Precedent のマーカー(相談 / compaction / commit)の計数。 */
export function buildAllocationReviewInput(data: {
  verdict: string | null;
  findings: string | null;
  tier: Tier;
  spawned: Extract<EventPayload, { kind: "worker_spawned" }>;
  exited: Exited | undefined;
  markers: readonly MarkerKind[] | null;
}): AllocationReviewInput {
  const { exited, markers } = data;
  const count = (kind: MarkerKind) => markers!.filter((m) => m === kind).length;
  const common = {
    verdict: data.verdict,
    findings: data.findings,
    setting: {
      provider: data.spawned.provider,
      model: data.spawned.model,
      effort: data.spawned.effort,
      advisor: data.spawned.advisor,
      source: data.spawned.source,
    },
    tier: data.tier,
    usage: exited?.usage ?? null,
  };
  // ADR 0432 決定4: Codex は差し替え・拒否・行動列を構造的に観測しないので、欄ごと外す(JSON にキーが無い)
  if (data.spawned.harness === "codex") return common;
  return {
    ...common,
    // ADR 0432 決定2: 読めなかった session の `[]` / null は観測ではない —— 欄ごとの null だと advisor の null が「相談なし」と読まれる
    output_observations:
      exited === undefined || exited.stream_read === false
        ? null
        : { model_swaps: exited.model_swaps, refusals: exited.refusals, advisor: exited.advisor },
    actions:
      markers === null ? null : { advisor_consultations: count("advisor"), compactions: count("compaction"), commits: count("commit") },
  };
}

/** 配分評価の sweep の対象(ADR 0172 決定1): 統合点レビューの `task_completed`(書き手は問わない)のうち、被レビュー task に
 *  その完了より前の `worker_spawned` があり、その review を指す `allocation_reviewed` がまだ無いもの。評価する session は
 *  完了より前の最新の spawn に固定する —— 撃ち直しの時点で再 spawn されていても同じ session を問う。 */
export interface AllocationTarget {
  completed_event_id: number;
  review_task_id: string;
  reviewed_task_id: string;
  spawned_event_id: number;
}
// shortcut: poll の sweep のたびに全 review 完了と全注釈を json_extract で走査する。event が数万に育ったら索引か結果の不在の表に寄せる
export function allocationTargets(db: Db): AllocationTarget[] {
  return (
    db
      .prepare(
        `SELECT c.id AS completed_event_id, c.task_id AS review_task_id, t.parent_id AS reviewed_task_id,
                (SELECT MAX(s.id) FROM events s WHERE s.task_id = t.parent_id AND s.kind = 'worker_spawned' AND s.id < c.id) AS spawned_event_id
           FROM events c JOIN tasks t ON t.id = c.task_id
          WHERE c.kind = 'task_completed'
            AND EXISTS (SELECT 1 FROM events r WHERE r.task_id = c.task_id AND r.kind = 'task_registered' AND json_extract(r.payload, '$.integration_review') = 1)
            AND NOT EXISTS (SELECT 1 FROM events a WHERE a.kind = 'allocation_reviewed' AND json_extract(a.payload, '$.review_task_id') = c.task_id)
          ORDER BY c.id`,
      )
      .all() as Array<Omit<AllocationTarget, "spawned_event_id"> & { spawned_event_id: number | null }>
  ).filter((r): r is AllocationTarget => r.spawned_event_id !== null);
}

/** 対象1件の入力: verdict と findings は review の判断の行(値と findings)、実行設定は固定した session の
 *  spawn、走った段はその id の名前(消した段も含む)、usage はその session の `worker_exited`、行動列はその session の Precedent のマーカー。 */
export function allocationInput(db: Db, target: AllocationTarget): AllocationReviewInput {
  const spawned = getEvent(db, target.spawned_event_id)!.payload as Extract<EventPayload, { kind: "worker_spawned" }>;
  const exited = listEvents(db, target.reviewed_task_id)
    .map((e) => e.payload)
    .find(
      (p): p is Extract<EventPayload, { kind: "worker_exited" }> =>
        p.kind === "worker_exited" && p.worker_spawned_event_id === target.spawned_event_id,
    );
  const judgment = listEvents(db, target.review_task_id)
    .flatMap(({ payload }) => (payload.kind === "decision_logged" && payload.judgment?.kind === "integration_review" ? [payload.judgment] : []))
    .at(-1);
  return buildAllocationReviewInput({
    verdict: judgment?.value ?? null,
    findings: judgment?.findings ?? null,
    tier: tierNameOf(db, spawned.tier_id),
    spawned,
    exited,
    markers: episodeMarkerKinds(db, target.spawned_event_id),
  });
}
