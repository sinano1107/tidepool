# 実装のレビューは `review_by` で名指す専用の reviewer が担い、Auditor は差し替えない —— 盤面が保証すべきことは agent の本文ではなく機構で作る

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
5. **範囲の正本は、元の issue(本文とコメント)である。** 登録者が書いた purpose は要約なので、範囲の正本にしない。
   範囲内の指摘は、修理子1つにまとめて実装者に戻す。範囲外の指摘と、「やらなかった・確かめていない」ことは、
   `same` が起票する(#4073)。
6. **修理は新しい task で戻す。** 完了を取り消して差し戻す形(新しい状態遷移が要る)も、同じ session の
   resume(session の寿命と中断の再開の未決に縛られる)も採らない。修理子は、指摘を理由つきで不採用にして
   完了してよい。修理は再レビューしない(reviewer は `review_flag` を立てない —— 子のレビューの既定が根の `review_by` を継がず、Auditor に落ちるため)。不採用を人間が読むのは、merge ダイヤルが `escalate` の間だけである。
   ダイヤルを上げる判断は、この危険を材料に含める。
7. **盤面が保証すべきことは、本文の指示文ではなく盤面の機構で作る。** 次の4つは、門の1周の前提として盤面に足す。
   - 担当の無い task の既定を、系譜(何を続ける task か)で決める。
   - review を挟む子にも、レビュー対象の issue を届ける。
   - session に段階(初回か、子が決着した後の再開か)を伝える。
   - review の checkout に比較の基点を持たせる。

   本文の回避策は置かない。指示文は守られる保証が無い。
8. **CI が Red のときは、盤面が実装者に修理 task を立てる。** 人間の merge question だけで止めない。
9. **`tdd` は upstream のまま使う。** 「seam は確認済み」は呼び手(`kani` の本文、`/implement` の dispatch)が言う。
   `/implement` の「既存のテストに任せるなら赤を見る」は消す —— 元の事故は Spec 軸が捕まえている。
   ADR 0447 の派生の「#4039 の seam の変更は残す」を置き換える。
10. **段は、`kani` と `same` の agent の既定の段(standard)と、人間が登録時に書く task の段で決める。** issue ごとに
    段を選ぶ判断者は置かない(ADR 0447 決定4 で分解する agent を外した)。#4034 の元の「決めること」のうち、
    2(段の決め方)・4(学習器)・6(費用)は前提が消えたので落とす。

## 退けた形

- **`agents/fugu.md` で差し替え、本文を review の種類で分岐させる** —— 種類が増えるたびに壊れる。
- **tako の定義を上書きする** —— ponytail の無い workspace で tako が止まる。調査・文書の work にも実装の手順が載る。
- **修理子の担当・issue の番号・再開の分岐を本文で指示する** —— 守られなかったことを盤面が検出できない。
