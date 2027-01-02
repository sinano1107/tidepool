# 実装のレビューは `review_by` で名指す専用の reviewer が担い、Auditor は差し替えない —— 盤面が保証すべきことは agent の本文ではなく機構で作る

**Status 追記: 決定6 の「reviewer は `review_flag` を立てない」は、レビューが修理を立てる入力から欄を外す形になり、見届けは修理が新しく作った部分と作り直した部分をそれ自体としてレビューする([ADR 0558](0558-an-inspection-reviews-what-a-repair-made-new-in-its-own-right-and-a-review-cannot-flag-its-repair-for-another-review.md)、2027-01-02、issue #5861)。**

**Status 追記: 決定6 の「食い違いは findings に書くだけで、新しい修理子は立てない」は、直っていない指摘と修理が持ち込んだ欠陥に限り、もう1度だけ修理に出せる、に変わる。残った欠陥を merge の前に人間が読むという前提が、無人の着地で無くなったため。3観点で一から見直さないことは変わらない([ADR 0551](0551-a-worker-notes-open-points-while-working-and-ends-with-a-typed-task-log-and-the-why-is-written-there-alone.md) 決定6、2026-12-30、issue #5247)。**

**Status 追記: 決定2 の「このポインタは担当を写せなかった修理にも効く」は消える —— 写せなければ人間に宛先を問い、分解の子と修理子は、同じ先の祖先が実行済みなら既定でなく担い手(その Executor)が取る。祖先が未実行なら、人間の登録では既定、異議の束ねでは宛先を問う([ADR 0459](0459-a-child-that-continues-or-repairs-an-artifact-defaults-to-that-artifacts-executor-and-a-copy-that-cannot-take-asks-a-human-instead-of-falling-to-the-default.md) 決定1〜3・5、2026-12-05、issue #4249)。**

**Status 追記: 決定8 の機構は [ADR 0516](0516-a-red-ci-on-the-boards-pr-is-rerun-once-checked-against-main-and-then-repaired-by-the-roots-executor-at-most-twice.md) が決める(CI 修理子)。決定6 の「子のレビューの既定は根の `review_by` を継がない」には例外ができた —— CI 修理子は根の `review_by` を継いで完了時レビューを通す(ADR 0516 決定5、2026-12-21、issue #4251)。**

2026-12-04 の grilling(issue #4034)で決定。ADR 0447 は、盤面の worker が `/implement` を使わず、実装専門の agent が
実装し、完了時レビューが観点を持つ形を決めた。この grilling では、その形を registry の定義と盤面の機構に落とした。
3回の見直しで、ADR 0447 決定3 の「`agents/fugu.md` で差し替える」が成り立たないことが分かった。現状の調べと
file:line は #4034 のコメントに置く。

## 決定

1. **実装のレビューは、専用の registry agent `same` 🦈 を `review_by` で名指して付ける。組み込みの fugu は差し替えない。**
   Auditor のポインタは、すべての review の種類(RCA・memory と routing の meta-review・出題の監査)に共通の1つである。
   差し替えると、実装レビューの本文がそれらにも載る。さらに、review の行から立つ修理まで fugu の work になる。
   根の登録で `review_by` を書く手間は、決定2 で assignee を書くことに付く1欄にすぎない。
   既定を task の種類に結び付ける口は、別の issue で扱う。ADR 0447 決定3 の差し替えを置き換える。
2. **実装専門の agent `kani` 🦀 は、根の登録で明示の assignee として付ける。既定 agent のポインタは tako のまま残す。**
   このポインタは、Interview の受験者・issue の無い work・担当を写せなかった修理にも効く。
   注入の列が名指す skill の無い場所では、その agent が止まる。
3. **観点は1つの review の中で分ける。** `same` は自分の thread で `code-review` を回す(Standards と Spec の2つの
   sub-agent が出る)。それと並べて、`ponytail-review` の sub-agent を1つ出す。sub-agent の深さは1にする。
   観点を盤面の task に分ける形(sub-agent の短いキャッシュを避けられ、観点ごとの記録も残る)には、
   review の子に review を許す変更と、観点ごとの reviewer の定義が要る。これは別の grilling に回す。
4. **ADR 0332 決定4 の「review 役」は `same` の sub-agent で、親は `same` である。** `same` は完了報告を読む
   (親の history として届く)。ただし、sub-agent への指示には写さない。
5. **レビューの範囲は「レビュー対象の task が頼まれたこと」である。** task が issue を参照していれば、頼まれたことは
   issue(本文とコメント)に書かれていて、purpose はその要約にすぎない。参照していなければ、purpose と完了基準が範囲になる。
   これは盤面の汎用の定義で、`same` のための特例ではない。この repo では根を issue 参照で登録するので、範囲は issue になる。
   範囲内の指摘は、修理子1つにまとめて実装者に戻す。盤面が reviewer に注入する文は `same` 専用にせず、この定義で「範囲外は修理にしない」
   までを言う(役ごとの文の分け方は #4263)。起票するかどうかは repo の約束と verb の有無で決まるので、reviewer の定義が言う。
   `same` は、範囲外の指摘と、「やらなかった・確かめていない」ことのうち自分で確かめきれなかったものを起票する(#4073)。
6. **修理は新しい task で戻す。** 完了を取り消して差し戻す形(新しい状態遷移が要る)も、同じ session の
   resume(session の寿命と中断の再開の未決に縛られる)も採らない。修理子は、指摘を理由つきで不採用にして
   完了してよい。修理が決着して統合復帰したレビューは、**見届け**をしてから完了する。見届けとは、自分の指摘1件ごとに、
   直ったか、不採用の理由があるかを修理の差分で確かめ、あわせて差分に指摘の外の変更が無いかを読むことである
   (ADR 0395 が無人 merge の前の内容の検査をこの見届けに預けている)。食い違いは findings に書くだけで、新しい修理子は立てない。
   3観点で一から見直す再レビューはしない。新しい修理子を立てうるので、繰り返しになる。reviewer は `review_flag` を
   立てない(子のレビューの既定は根の `review_by` を継がず、Auditor に落ちる)。不採用と見届けの食い違いを人間が読むのは、
   merge ダイヤルが `escalate` の間だけである。ダイヤルを上げる判断は、この危険を材料に含める。
7. **盤面が保証すべきことは、本文の指示文ではなく盤面の機構で作る。** 次の4つは、門の1周の前提として盤面に足す
   (前提はほかに、reviewer の文の分け方 #4263、gh の1文の注入 #4255、PR への報告 #4152、worker の npm #4250 がある)。
   - 担当の無い task の既定を、系譜(何を続ける task か)で決める。
   - review を挟む子にも、レビュー対象の issue を届ける。
   - session に段階(初回か、子が決着した後の再開か)を伝える。
   - review の checkout に比較の基点を持たせる。

   本文の回避策は置かない。指示文は守られる保証が無い。
8. **CI が Red のときは、盤面が実装者に修理 task を立てる。** 人間の merge question だけで止めない。
9. **`tdd` は repo の版(seam は自分で決め、確認を求めない —— #4039)のまま使う。** upstream に戻すと、呼び手の各所
   (`kani` の本文、`/implement` の実装者の定義)に「確認済み」の注意書きが要り、その往復の分だけ無駄になる。
   `/implement` の「既存のテストに任せるなら赤を見る」は消す —— 元の事故は Spec 軸が捕まえている。
10. **段は、`kani` と `same` の agent の既定の段(standard)と、人間が登録時に書く task の段で決める。** issue ごとに
    段を選ぶ判断者は置かない(ADR 0447 決定4 で分解する agent を外した)。#4034 の元の「決めること」のうち、
    2(段の決め方)・4(学習器)・6(費用)は前提が消えたので落とす。
11. **実環境の症状が主語の issue の確認の派生 issue(ADR 0126 決定2・3)は、`same` が立てる。** 元の issue を範囲として
    読むのは `same` なので、「主語が症状か」を判断する材料が揃っている。登録時の印で盤面が立てる形は、
    付け忘れを検出できない点で指示文と変わらず、欄が1つ増えるだけなので採らない。ADR 0126 決定2 の主体
    (`/implement` の filing step。ADR 0126 の書かれた時点では `/implement-tidepool`)を、盤面の worker の側ではこれに置き換える。

## 退けた形

- **`agents/fugu.md` で差し替え、本文を review の種類で分岐させる** —— 種類が増えるたびに壊れる。
- **tako の定義を上書きする** —— ponytail の無い workspace で tako が止まる。調査・文書の work にも実装の手順が載る。
- **修理子の担当・issue の番号・再開の分岐を本文で指示する** —— 守られなかったことを盤面が検出できない。
