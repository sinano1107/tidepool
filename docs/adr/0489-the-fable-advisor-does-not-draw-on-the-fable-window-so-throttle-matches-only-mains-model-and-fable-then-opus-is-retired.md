# Fable の advisor は Fable の窓を使わない —— Throttle は main の model だけを窓に照合し、`fable_then_opus` は退役する

**Status 追記: advisor の退役で、決定1 の「照合するのは main の model だけ」は自明になる([ADR 0514](0514-the-advisor-is-retired-and-every-claude-process-the-board-starts-declares-its-absence.md)、#4853)**

2026-12-11 の triage → grilling(issue #4436)で決定。ADR 0208 決定5 は「Fable の advisor は Fable の週次の枠を消費し、
枠が切れると相談は使えなくなる」を前提に、上限が `fable` のとき Throttle のゲートに advisor の model も Fable の窓へ
照合させた。根拠は、日時の記録が無い運用者の観測と、API の rate limit についての文書だった。後者はサブスクの週次の枠の
話ではない。週のリセット(2026-12-10 13:00 JST)の後、Fable を main にした呼び出しが 0 で、Fable の advisor が 26 回使われ
た時点で、`/usage` の Fable の窓は 0% だった。advisor の分は全モデルの週の窓に入っている。集計は #4436 に置く。ADR 0208
決定5 と、決定6 の出所の値「窓で下げた」を改める。

## 決定

1. **Throttle が model 固有の窓に照合するのは main の model だけである。** advisor の model と、相談がどの窓に入るかは別の
   事実である。Fable の窓が throttled でも、Fable の advisor を付けた行は待たず、下げられもしない。除外の式と scheduler の
   関係する窓の絞り込みは、これまでどおり同じ1つの判定を通る。
2. **上限の値 `fable_then_opus` は退役する。** 値は `off` / `sonnet` / `opus` / `fable` の4つになる。決定1 の後では、Fable
   の窓が閉じても相談は止まらず、下げても Fable の枠は節約されない。`fable` と区別する意味が残らない。出所の値
   「窓で下げた」は作る経路がなくなり、一緒に消える。
3. **すでに `fable_then_opus` を持つ盤面は、更新の前に運用者が `fable` に変える。** 該当するのは門の盤面だけで、migration
   は書かない。手作業は #4436 から blocked-by を張った `ready-for-human` の issue(#4546)に置く。

## 帰結

- 「Fable の枠が切れても相談は使える」は、まだ1回の観測にしか支えられていない。測らずに、記録で見る。外れていれば、相談の
  失敗は `worker_exited` の advisor の記録か、advisor として断られた id による self-report なしの exit(ADR 0145)として
  見える。黙って劣化することはない。
- advisor の使用量を全モデルの週の窓でどう扱うかは、#1540(Fable 以外の窓で advisor を落とす線)に寄せる。
- ADR 0208 の退けた案「routing meta-review が上限を提案する op」の理由のうち、「枠の増減は `fable_then_opus` が追う」は
  失効する。この案は「上限の根拠は運用者のプランの課金で、盤面の記録に無い」(ADR 0150 の「価格は人間」と同じ)だけで、
  今も退けられる。
- Fable の行を表から外した盤面では、Fable の窓を照合する行がなくなる。
- Fable の advisor を usage credits に請求するプランの運用者は、上限に `opus` を選ぶ。上限の選び方は ADR 0208 決定1 のまま
  である。

## 退けた案

- **決定5 を残し、観測が揃うまで待つ** —— 照合している窓に advisor の分が入っていないことは、すでに観測で確定している。
  窓が閉じたときに起きるのは、要らない待ちと降格だけである。
- **`fable_then_opus` を残し、別の線(週の窓など)で下げる値に読み替える** —— 窓の線を決めるのは #1540 で、まだ決まって
  いない。決まらない値を名前だけ残すと、運用者に意味の無い選択肢を見せることになる。
- **起動時に `fable_then_opus` を `fable` に書き換える migration** —— 旧い値を持つ盤面は1つで、手作業1回で済む。
