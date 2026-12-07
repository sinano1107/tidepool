import type { Allocation } from "./allocation-review.js";
import type { Cause } from "./cause.js";
import type { Db } from "./db.js";
import { type Declarations, declaredSight, taskRecordOf } from "./declarations.js";
import { type EventPayload, type EventRow, isWorkerEvent, listEventsOfKinds, objectionBundles, SESSION_WINDOW_KINDS, sessionWindow, stopJudgments, swapsMain } from "./events.js";
import { type ExecutionSetting, matchesRowKey } from "./execution-setting.js";
import type { Provider } from "./provider.js";
import { acceptedSql, type Task, workSideTypeSql } from "./tasks.js";
import type { TierId } from "./tier.js";

/** 学習器のセル(GLOSSARY.md「学習器」/ ADR 0110 決定4): spawn 時の pin の綴りの
 *  (provider, model id, effort, advisor model)—— 表の行は具体 id だけなので、main の pin が世代を
 *  名指す(ADR 0182 決定3)。advisor の綴りは `fable` か具体 id で、alias なら世代が進んでも同じセルに
 *  数え続ける(ADR 0200 決定6)。advisor も spawn 時の **pin**
 *  であって相談回数ではない —— 「pin あり・相談0回」を advisor 無しのセルに
 *  合流させると両セルの受理率が歪む(ADR 0110 退けた案)。 */
export interface Cell {
  provider: Provider;
  model: string;
  effort: string | null;
  advisor: string | null;
}

/** 1つの worker session を学習器が読む形(Precedent の `Episode` と同じ session
 *  単位だが、transcript を持たず outcome だけを持つ)。文脈のうち持つのは workspace
 *  (プーリングの段)と走った段(`tier_id`、ADR 0210 決定3 —— 行は段を移るので、候補集合だけでは段が決まらない)。
 *  優先順位は selector の並びに入っている。agent / interview 種別はセルを割らない —— interview 種別は episode が
 *  持ち、集計は受験者の episode を数えない(採点は種、ADR 0273 決定7)。費用と時間は session ごとの観測で、推薦の鍵にはならない
 *  (routing meta-review の shadow 行の読み口が読む、ADR 0183)。
 *  `outcome` の `excluded` は「まだ判定が無い」「帰責が worker の落ち度でない」(ADR 0115 決定5)
 *  「pin の行が仕事をしていない」(main の差し替え、ADR 0215 決定4)の3つで、受理率の分母に入らない。 */
export interface LearnerEpisode {
  cell: Cell;
  /** 受験者の episode か: 種別は episode に残るが、推薦の観測には数えない(ADR 0273 決定7)。 */
  interview: boolean;
  tier_id: TierId;
  workspace: string | null;
  /** task の記録が workspace の今の宣言と一致するか(ADR 0435 決定1)。workspace の無い task は比べず true。読んだときに初めて比べる。 */
  in_sight: boolean;
  outcome: "accepted" | "rejected" | "excluded";
  cost_usd: number | null;
  duration_ms: number | null;
}

export const SHADOW_DERIVATION_VERSION = 1;

/** 1 session の outcome(純関数)。受理は統合点レビューの完了からの派生(ADR 0111
 *  決定1、`acceptedSql`)で、0 は「保留」も含むので失敗とは読まない。負の信号は
 *  worker の落ち度と帰責された異議・人間の停止(`capability`、ADR 0310 決定5)と、配分評価の underpowered ×
 *  capability だけ —— `preference` / `requirement_change` / `environment` / `memory`(ADR 0166 決定4)/ `agent_definition` / `workspace_document` の異議・停止は
 *  数えず、環境要因を除く配分評価と同じ機構に乗る(ADR 0115 決定5)。負の信号は
 *  受理より強い: 受理された task に capability の異議が残っていれば負である。
 *  配分評価は reviewer ごとに1件(ADR 0111 決定2)なので session に複数並びうる ——
 *  1つでも負なら負。main が差し替えられた session(`swapped`)は受理・却下の事実より先に `excluded` ——
 *  仕事をしたのは表に無い model で、どちらでも pin の行の実績にすると比較が歪む(ADR 0215 決定4)。復旧が transcript を
 *  読めなかった Claude の session も `swapped` に数える —— 差し替えの有無が分からず、数えて誤ると別の model の結果が cell に混ざるが、
 *  除いて誤っても1件を捨てるだけ。Codex は差し替えを観測しないので印で変えない(ADR 0432 決定3)。
 *  shadow 行に書く値(推薦・両セルの実績・basis)が変わりうる変更では `SHADOW_DERIVATION_VERSION` を上げる(ADR 0470 決定1)。 */
export function episodeOutcome(facts: {
  accepted: boolean;
  causes: readonly Cause[];
  allocations: readonly { allocation: Allocation; cause: Cause }[];
  swapped: boolean;
}): LearnerEpisode["outcome"] {
  if (facts.swapped) return "excluded";
  if (facts.causes.includes("capability") || facts.allocations.some((a) => a.allocation === "underpowered" && a.cause === "capability")) {
    return "rejected";
  }
  return facts.accepted ? "accepted" : "excluded";
}

/** 受理数と却下数。 */
type Counts = { accepted: number; rejected: number };

/** セルごとの集計: 本番の受理数と却下数。 */
export interface CellStats extends Counts {
  cell: Cell;
}

export interface Recommendation {
  recommended: ExecutionSetting;
  /** `prior` = 候補のどれにもデータが無く、表(selector の並び)そのまま。
   *  「出所」(selector の `source`)とは別物なので別の名前で持つ。 */
  basis: "prior" | "data";
}

/** セルの綴りは1つ: 集計の鍵も shadow 行の JSON もこれを通す。 */
export const cellJson = (c: Cell): string =>
  JSON.stringify({ provider: c.provider, model: c.model, effort: c.effort, advisor: c.advisor });
const cellOf = (s: ExecutionSetting): Cell => ({
  provider: s.provider,
  model: s.model,
  effort: s.effort,
  advisor: s.advisor ?? null,
});

/** episode 列 → セルの集計(純関数)。`excluded` は数えない。 */
function aggregateCells(episodes: readonly LearnerEpisode[]): CellStats[] {
  const byKey = new Map<string, CellStats>();
  for (const e of episodes) {
    if (e.outcome === "excluded") continue;
    const key = cellJson(e.cell);
    const stats = byKey.get(key) ?? { cell: e.cell, accepted: 0, rejected: 0 };
    stats[e.outcome]++;
    byKey.set(key, stats);
  }
  return [...byKey.values()];
}

/** 学習器の種(ADR 0273 決定7): (セル, 段) の表の事前分布(受理1件分)を同じ重みのまま置き換え、そのセルを観測ありにする。
 *  出所は done の Interview の受理の採点(`interview`)か、行を足す扉の明示(`human`)。どちらの出所も advisor を持たない3欄なので、
 *  候補との照合は provider / model / effort の完全一致(ADR 0182 決定3)で advisor を見ない。 */
export interface Seed {
  cell: Omit<Cell, "advisor">;
  tier_id: TierId;
  kind: "interview" | "human";
  event_id: number;
}

/** 推薦が数える観測(純関数、ADR 0210 決定2): 候補の段で走った本番の episode だけを、盤面の段と workspace の段に集計する。
 *  workspace の段は task の記録がその workspace の今の宣言と一致する episode だけ(ADR 0435 決定1)—— 同じ名前で登録し直した別の repo の成績で
 *  routing を決めない。盤面の段は名前を問わない。
 *  行を段の間で移すと移った先では未観測になり、戻せば元の観測がまた数えられる。受験者の episode は観測ではない —— 採点は
 *  事前分布の種になる(ADR 0273 決定7)。種も段をまたがない。種は盤面全体の層に必ず効き重みは1件分なので、workspace の層で
 *  もう1度数えることはない —— どの workspace の pickup にも同じ種が1つ効く。
 *  shadow 行に書く値(推薦・両セルの実績・basis)が変わりうる変更では `SHADOW_DERIVATION_VERSION` を上げる(ADR 0470 決定1)。 */
export function observedInTier(
  episodes: readonly LearnerEpisode[],
  seeds: readonly Seed[],
  tier: TierId,
  workspace: string | null,
): { board: CellStats[]; workspace: CellStats[]; seeds: Seed[] } {
  const inTier = episodes.filter((e) => e.tier_id === tier && !e.interview);
  return {
    board: aggregateCells(inTier),
    workspace: aggregateCells(inTier.filter((e) => e.workspace === workspace && e.in_sight)),
    seeds: seeds.filter((s) => s.tier_id === tier),
  };
}

/** セルが表の候補行に当たるか: model も advisor も完全一致(ADR 0182 決定3)—— 部分一致だと `claude-opus-5` の行が
 *  `claude-opus-5-5` の実績を拾う。Throttle の窓の部分一致(`windowMatchesModel`)とは別の式。 */
function cellMatches(candidate: ExecutionSetting, cell: Cell): boolean {
  return (
    cell.provider === candidate.provider &&
    cell.effort === candidate.effort &&
    cell.model === candidate.model &&
    cell.advisor === (candidate.advisor ?? null)
  );
}

/** 候補行1つの1段の実績: その段の集計のうち行に当たるセルの受理数と却下数(疑似観測も種も含まない)。 */
const tally = (candidate: ExecutionSetting, stats: readonly CellStats[]): Counts => {
  const matched = stats.filter((s) => cellMatches(candidate, s.cell));
  return { accepted: matched.reduce((n, s) => n + s.accepted, 0), rejected: matched.reduce((n, s) => n + s.rejected, 0) };
};

/** 候補行1つの、推薦が数えた実績(盤面の段と workspace の段を分けたまま)と種の有無・種別・出所。shadow 行が両セルについて運ぶ
 *  (ADR 0181 決定5 / ADR 0273 決定7)。 */
export interface TrackRecord {
  board: Counts;
  workspace: Counts;
  seed: Pick<Seed, "kind" | "event_id"> | null;
}
type Observed = ReturnType<typeof observedInTier>;
const trackRecord = (candidate: ExecutionSetting, observed: Observed): TrackRecord => {
  const seed = observed.seeds.find((s) => matchesRowKey(candidate, s.cell));
  return {
    board: tally(candidate, observed.board),
    workspace: tally(candidate, observed.workspace),
    seed: seed ? { kind: seed.kind, event_id: seed.event_id } : null,
  };
};

/** 推薦(純関数): 候補行ごとの事後分布(Beta-Bernoulli)を並べる。事前分布は表の行 = 受理1件分の疑似観測(固定慣習、
 *  設定に出さない)。盤面全体の事後分布が workspace の事前分布なので、この workspace の episode は盤面の段と workspace の段で
 *  2度数えられる —— それが「自分の workspace の観測を他所より重く見る」機構そのものである。
 *  学習器は未観測の候補へ移らない(ADR 0181 決定1・2): 先頭(selector の並びの1番目)が未観測ならそれが推薦。先頭に観測が
 *  あれば、観測のある候補が先頭に勝つかを1つずつ比べる —— 先頭の観測数が候補より少ないあいだは却下数(先頭の却下が多いときだけ
 *  勝つ —— 先頭が残りを全部受理しても追いつけない、ADR 0182 決定4)、それ以外は事後平均の並べ方で先頭より前に来るとき。
 *  勝つ候補が無ければ先頭、あればその中で並べ方の1番目。並べ方は事後平均 → selector の並び —— 観測された session 費用は
 *  鍵にしない(ADR 0183。cost の鍵は表の価格で、selector の並びに既に入っている)。
 *  乱数は持たない(Thompson sampling をしないので乱数の seed も無い —— 学習器の種 `Seed` とは別物)。
 *  shadow 行に書く値(推薦・両セルの実績・basis)が変わりうる変更では `SHADOW_DERIVATION_VERSION` を上げる(ADR 0470 決定1)。 */
export function recommend(input: Observed & { candidates: readonly ExecutionSetting[] }): Recommendation {
  const scored = input.candidates.map((candidate, order) => {
    const { board, workspace, seed } = trackRecord(candidate, input);
    const accepted = board.accepted + workspace.accepted;
    const rejected = board.rejected + workspace.rejected;
    const observed = accepted + rejected;
    // 種は事前分布を同じ重み(受理1件分)で置き換えるので事後分布は変わらず、観測ありの判定と観測数の比較にだけ受理1件として
    // 数える(ADR 0273 決定7)—— 事後分布に足すと本番の episode と同じ重みになる
    return { candidate, order, observed: observed + (seed ? 1 : 0), rejected, accepted: 1 + accepted, total: 1 + observed };
  });
  type Scored = (typeof scored)[number];
  // 事後平均の比較は整数の交差乗算 —— 浮動小数の「同点」で決定論が崩れない
  const byOrdering = (a: Scored, b: Scored) => b.accepted * a.total - a.accepted * b.total || a.order - b.order;
  // 候補が空なら来ない —— 全 entry 除外は selector が先に skipped にしている
  const [head, ...rest] = scored as [Scored, ...Scored[]];
  const beatsHead = (c: Scored) =>
    c.observed > 0 && (head.observed < c.observed ? head.rejected > c.rejected : byOrdering(c, head) < 0);
  const winners = head.observed > 0 ? rest.filter(beatsHead).sort(byOrdering) : [];
  return {
    recommended: (winners[0] ?? head).candidate,
    basis: scored.some((s) => s.observed > 0) ? "data" : "prior",
  };
}

type Spawned = EventRow & { payload: Extract<EventPayload, { kind: "worker_spawned" }> };

/** 学習器の episode に、routing meta-review の読み口が session を引き当てる鍵を足したもの。 */
export interface RoutingEpisode extends LearnerEpisode {
  task_id: string;
  worker_spawned_event_id: number;
  worker_exited_event_id: number | null;
  agent: string;
  source: Spawned["payload"]["source"];
  /** この session への配分評価(reviewer ごとに1件、routing の提案の detail が数える —— ADR 0302 決定3)。 */
  allocations: { allocation: Allocation; cause: Cause }[];
}

/** 盤面境界の読み口: work 側の task(`workSideTypeSql`、判定者は外 —— ADR 0272 決定4 の追記)の worker session を1つ1 episode に(codex の
 *  session も含む —— Precedent の投影表は transcript を持つ session しか持たない
 *  ので、events を直に読む)。受理は task の派生なので task の**最後の** session に
 *  だけ付け、前の session は自分の窓の中の負の信号でしか数えない。異議の窓は
 *  Precedent と同じ規則(`sessionWindow`)。各 episode には task の記録が今の宣言(`declarations`)と一致するかの印(`in_sight`)が付く。
 *  shadow 行に書く値(推薦・両セルの実績・basis)が変わりうる変更では `SHADOW_DERIVATION_VERSION` を上げる(ADR 0470 決定1)。 */
// shortcut: pickup ごとに work 側の task の全 session を読み直す。表が大きくなったら集計を増分で持つ
export function loadEpisodes(db: Db, declarations: Declarations): RoutingEpisode[] {
  const { inSight } = declaredSight(declarations);
  const tasks = db
    .prepare(
      `SELECT id, workspace, ${acceptedSql("tasks.id")} AS accepted, interview_target_id IS NOT NULL AS interview
       FROM tasks
        WHERE ${workSideTypeSql("tasks")} AND EXISTS (SELECT 1 FROM events WHERE task_id = tasks.id AND kind = 'worker_spawned')`,
    )
    .all() as Array<Pick<Task, "id" | "workspace"> & { accepted: number; interview: number }>;
  // 記録は task ごとに、印が読まれたときに1度だけ比べる —— 行は落とさず印を付け、読み手ごとに絞る(ADR 0435 決定1)。workspace の段は選んだ
  // workspace の episode しか読まないので、比べる口(保護ブランチの履歴の読み)もその名前の分しか組まれない
  const sight = new Map<string, boolean>();
  const inSightOf = (task: Pick<Task, "id" | "workspace">) => {
    if (!sight.has(task.id)) sight.set(task.id, inSight(taskRecordOf(db, task.id, task.workspace)));
    return sight.get(task.id)!;
  };
  // work 側の task だけに絞る(spawn を持つ work 側の task —— session の窓も配分の評価も spawn のタスクの event しか見ない)
  const workIds = new Set<string | null>(tasks.map((t) => t.id));
  const events = listEventsOfKinds(db, [...SESSION_WINDOW_KINDS, "allocation_reviewed"]).filter((e) => workIds.has(e.task_id));
  // 異議群ごとの有効な判定(同じ異議群では後の event が有効)をすべて —— 前の異議群の capability を後の異議群の
  // preference で消さない(ADR 0170 決定3)
  const objectionCauses = [...objectionBundles(db).values()].flat().flatMap(({ entry, entry_id, task_id, attribution }) =>
    attribution && isWorkerEvent(entry) ? [{ id: entry_id, task_id, cause: attribution.cause }] : [],
  );
  // 停止の帰責は停止ごとに後の判定が有効(ADR 0310 決定4)。窓には停止 event で入る —— 判定は session が閉じた後に書かれる
  const stopCauses = [...stopJudgments(listEventsOfKinds(db, ["stop_attributed"])).values()].map((e) => ({ id: e.payload.stop_event_id, task_id: e.task_id, cause: e.payload.cause }));
  const spawns = events.filter((e): e is Spawned => e.payload.kind === "worker_spawned");
  return spawns.map((spawned) => {
    const task = tasks.find((t) => t.id === spawned.task_id)!;
    const { exited, hasNextSpawn, inSession } = sessionWindow(events, spawned);
    // 異議群のタスク(= entry のタスク)で窓に入れる
    const causes = [...objectionCauses, ...stopCauses].filter(inSession).map((a) => a.cause);
    const allocations: { allocation: Allocation; cause: Cause }[] = [];
    for (const e of events) {
      if (e.task_id !== spawned.task_id) continue;
      const p = e.payload;
      if (p.kind === "allocation_reviewed" && p.worker_spawned_event_id === spawned.id) {
        allocations.push({ allocation: p.allocation, cause: p.cause });
      }
    }
    const usage = exited?.payload.kind === "worker_exited" ? exited.payload.usage : null;
    return {
      task_id: spawned.task_id!,
      worker_spawned_event_id: spawned.id,
      worker_exited_event_id: exited?.id ?? null,
      agent: spawned.actor_id,
      source: spawned.payload.source,
      cell: {
        provider: spawned.payload.provider,
        model: spawned.payload.model,
        effort: spawned.payload.effort,
        advisor: spawned.payload.advisor,
      },
      interview: task.interview === 1,
      tier_id: spawned.payload.tier_id,
      workspace: task.workspace,
      get in_sight() {
        return inSightOf(task);
      },
      // 受験者には完了時レビューが無いので受理されない —— 採点は観測ではなく種(loadSeeds、ADR 0273 決定7)
      outcome: episodeOutcome({
        accepted: task.accepted === 1 && !hasNextSpawn,
        causes,
        allocations,
        swapped:
          exited?.payload.kind === "worker_exited" &&
          (exited.payload.model_swaps.some(swapsMain) || (spawned.payload.harness !== "codex" && exited.payload.stream_read === false)),
      }),
      cost_usd: usage?.estimated_cost_usd ?? null,
      // 観測していない exit の時刻は復旧した起動の時刻で、session の終わりではない(ADR 0315 決定2)
      duration_ms: exited?.payload.kind === "worker_exited" && exited.payload.exit_observed !== false ? Date.parse(exited.created_at) - Date.parse(spawned.created_at) : null,
      allocations,
    };
  });
}

/** 盤面境界の読み口: 学習器の種を (セル, 段) ごとに1つ —— 同じ (セル, 段) は出所を問わず event id の最新が勝つ(ADR 0273 決定7)。
 *  Interview の種は受験者の受理の採点で、セルは対象、段は root の段(測る段)。採点が確定するのは root の完了なので、root が
 *  done のものだけ(cancelled は種にしない —— ADR 0251 決定4)。却下の採点は種を置かず、前の受理を消しもしない。人間の種は
 *  行を足す扉の「観測ありとして始める」で、セルは足した行、段はそのとき焼いた段の id。`upTo` は event id の上限 —— routing の材料の節は
 *  窓の上限までの最新を読む(ADR 0319 決定4)。
 *  shadow 行に書く値(推薦・両セルの実績・basis)が変わりうる変更では `SHADOW_DERIVATION_VERSION` を上げる(ADR 0470 決定1)。 */
export function loadSeeds(db: Db, upTo = Number.MAX_SAFE_INTEGER): Seed[] {
  const rows = db
    .prepare(
      `SELECT e.id AS event_id, it.provider, it.model, it.effort, root.tier_id, 'interview' AS kind
       FROM events e
       JOIN tasks examinee ON examinee.id = e.task_id
       JOIN interview_targets it ON it.id = examinee.interview_target_id
       JOIN tasks root ON root.id = it.task_id
       WHERE e.kind = 'interview_scored' AND json_extract(e.payload, '$.verdict') = 'accepted' AND root.status = 'done' AND e.id <= @upTo
       UNION ALL
       SELECT id, json_extract(payload, '$.row.provider'), json_extract(payload, '$.row.model'), json_extract(payload, '$.row.effort'),
         json_extract(payload, '$.tier_id'), 'human'
       FROM events WHERE kind = 'execution_settings_changed' AND json_extract(payload, '$.seed') IS NOT NULL AND id <= @upTo
       ORDER BY event_id`,
    )
    .all({ upTo }) as Array<Seed["cell"] & Omit<Seed, "cell">>;
  const seeds = new Map<string, Seed>();
  for (const { event_id, tier_id, kind, ...cell } of rows) {
    seeds.set(JSON.stringify([cell.provider, cell.model, cell.effort, tier_id]), { cell, tier_id, kind, event_id });
  }
  return [...seeds.values()];
}

/** selector の分岐(純関数、ADR 0110 決定4 / ADR 0150 決定3): 除外を当てた候補(selector の並び)から、実際に走る設定と
 *  shadow 行の組を決める。昇格前は表の先頭が走り、shadow の推薦は学習器の選択。昇格後は学習器の選択が出所 `learner` で
 *  走り、shadow の推薦は表の先頭 —— 列は増えず意味が反転する。学習器は未観測の候補へ移らず未観測の先頭はそのまま走るので
 *  (ADR 0181)、どの候補にも観測が無い昇格初日も、人間が先頭に置いた新しい行も、昇格の前後で同じ設定が走る。
 *  組は両セルのその時点の実績と候補数(除外後の行の数)を運ぶ(ADR 0181 決定5)。
 *  shadow 行に書く値(推薦・両セルの実績・basis)が変わりうる変更では `SHADOW_DERIVATION_VERSION` を上げる(ADR 0470 決定1)。 */
export function selectorBranch(input: Parameters<typeof recommend>[0] & { promoted: boolean }): {
  chosen: ExecutionSetting;
  shadow: {
    recommended: ExecutionSetting;
    actual: ExecutionSetting;
    basis: Recommendation["basis"];
    recommended_record: TrackRecord;
    actual_record: TrackRecord;
    candidates: number;
  };
} {
  const table = input.candidates[0]!;
  const { recommended, basis } = recommend(input);
  const chosen = input.promoted ? { ...recommended, source: { ...recommended.source, provider: "learner" as const } } : table;
  const other = input.promoted ? table : recommended;
  const record = (s: ExecutionSetting) => trackRecord(s, input);
  return {
    chosen,
    shadow: { recommended: other, actual: chosen, basis, recommended_record: record(other), actual_record: record(chosen), candidates: input.candidates.length },
  };
}

/** shadow 行の書き手(盤面境界、spec #541): work 側の task(`isWorkSide`)の pickup が成立した直後に、selector の分岐が決めた組を1行
 *  残す。行は pickup の event に乗る —— `event_watermark` はその `task_picked_up` の id(ADR 0319 決定1)。返り値は行の id。 */
export function recordShadow(db: Db, taskId: string, shadow: ReturnType<typeof selectorBranch>["shadow"], now: Date, pickupEventId: number): number {
  const { lastInsertRowid } = db.prepare(
    `INSERT INTO learner_shadow (task_id, derivation_version, cell_recommended, cell_actual, source, basis, record_recommended, record_actual, candidates, event_watermark, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    taskId,
    SHADOW_DERIVATION_VERSION,
    cellJson(cellOf(shadow.recommended)),
    cellJson(cellOf(shadow.actual)),
    JSON.stringify(shadow.actual.source),
    shadow.basis,
    JSON.stringify(shadow.recommended_record),
    JSON.stringify(shadow.actual_record),
    shadow.candidates,
    pickupEventId,
    now.toISOString(),
  );
  return Number(lastInsertRowid);
}
