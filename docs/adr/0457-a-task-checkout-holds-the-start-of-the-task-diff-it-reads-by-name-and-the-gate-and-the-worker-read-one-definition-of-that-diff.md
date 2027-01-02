# task の checkout は読む task の差分の始点を名前で持ち、完了の門と worker は同じ1つの差分の定義を読む

**Status 追記: 決定2 の始点は、盤面が保証した値それぞれと tip の merge-base をすべて機械的に合わせたものになる。値が一列に並ばなければ、始点は盤面が作る commit で HEAD の祖先ではない —— 帰結の「始点はどの場合も HEAD の祖先」は成り立たず、checkout にもその commit を作る([ADR 0561](0561-a-task-diff-starts-from-the-mechanical-merge-of-every-board-vouched-value-the-tip-contains-not-from-the-nearest-one.md) 決定2、2027-01-02、issue #5897)。**

**Status 追記: 帰結の「checkout が受け取る閉包は増えない」は始点の ref についてだけ残る —— checkout は pickup の時点の保護ブランチも別の名前で持ち、その分の閉包が増える。差分の始点と HEAD は変わらない([ADR 0560](0560-a-task-checkout-holds-the-protected-branch-as-of-its-pickup-so-a-worker-can-check-what-has-landed.md) 決定1、2027-01-02、issue #5880)。**

**Status 追記: 解き手(conflict を解く work の付帯子)の task の差分は、始点の定義によらず、受ける側と相手側の機械的な merge(conflict の印つき)から tip までになる。門・review・解き手が同じ1つを読むことは変わらない([ADR 0482](0482-an-agent-resolver-is-the-default-for-everyday-conflicts-and-the-workbench-is-where-it-falls-back.md) 決定6、2026-12-10、issue #3189)。**

**Status 追記: 決定2 の差分の始点は「fork 元と tip の merge-base」から、タスクブランチを切った commit と今の fork 元(完了した task では凍った fork 元)それぞれと tip の merge-base のうち tip に近い方に替わる。今の fork 元は祖先の着地や保護ブランチの後の変更で切り替わり、始点が過去へ戻るため。凍らせる値と「1つの定義」は残る([ADR 0479](0479-a-comparison-that-attributes-a-writer-reads-the-commits-the-board-vouched-for-not-one-value-re-derived-now.md) 決定2〜4、2026-12-10、issue #3202 / #4269)。**

2026-12-05 の grilling(issue #4246、#3055 を寄せた)で決定。task の checkout は `task/<id>` だけを fetch するので、
checkout の中では差分の固定点を名前で解けない。ADR 0455 の reviewer `same` が回す `code-review` は、その固定点から始まる。
盤面は fork 元を知っており、完了の門(ADR 0362 決定2)はその場で fork 元と tip の merge-base を取るが、checkout には何も渡していない。
ADR 0455 決定7 が門の1周の前提として挙げた「review の checkout に比較の基点を持たせる」を、この ADR が具体化する。
現状の調べと file:line は #4246 のコメントに置く。

## 決定

1. **checkout は、差分を読む task を1つ持つ。** work は自分、差分を読む review(完了時レビューと、人間が親を名指した review 子)は、
   初回は親、統合復帰の後は完了した修理子を読む。修理子が完了せずに決着した(cancel・abandon)ときは、読む task を持たない ——
   捨てられた変更を修理の差分として読ませない。そのとき review を復帰させるか自体は #4274 で決める。work と差分を読む review 以外は持たない(root の独立監査・RCA・meta-review・Interview の出題の監査、
   Interview の root、記憶と routing の修理子)。Interview の root は面接室に書くが、完了の門は work にしか掛からない。
   段階は盤面が記録(修理子が決着したか)から決める —— 段階を worker に伝える #4248 とは独立に決まる。
2. **その task の差分(task の差分)は、fork 元と tip の merge-base から、そのブランチの tip まで。** fork 元はその場で解き、
   task が完了すると完了の門が見た値(親のブランチへ戻す前に解いたもの)で凍る。完了の記録がその値を持つ。門が検査する差分と worker が読む差分は、この1つの定義である。
   凍らせるのは、完了した task が fork 元へ戻ると、その場で解く fork 元が自分を含み、差分が空になるからである。
3. **checkout の HEAD は、読む task のブランチを読み始めた時点の tip で、始点を名前で持つ。** review は最初の pickup で固定し、
   再開をまたいで読む中身を変えない(ADR 0053 の「review は被レビュータスクのブランチに立ち、独自の commit を持たない」線のまま)。
   見届けの HEAD は修理子の tip である。読む task がブランチを持たなければ、始点は置かない。
4. **始点の名前は、読む task を持つ checkout に、checkout の事実を述べる1文として盤面が注入する。** 特定の skill には言及せず、どの workspace でも同じ文である。
   始点が無いときは、無いことを同じ場所で伝える。agent の本文には書かない(ADR 0455 決定7)。

## 帰結

- 修理が `task/W` に戻った後に W へ立てた review は、修理を含む W の差分を読む。W に未決着の親がいて修理が親のブランチへ戻ったときは
  含まない —— この違いが人間に見えない件は #4270。
- 祖先が盤面の外で squash 着地すると、merge-base が戻って着地済みの commit が差分に混ざる。門も同じ定義を読むので、直すなら定義の側で直す(#4269)。
- 始点はどの場合も HEAD の祖先なので、checkout が受け取る閉包は増えない(ADR 0411)。

## 退けた形

- **sha を平文で prompt に渡す** —— 盤面の仕組みでなく文になり、checkout の中で名前として解けない。
- **review が自分の fork 元から始点を解く** —— review は親の tip から切られるので、初回も見届けも差分が空になる。
- **始点を「ブランチを切った commit」(記録)に一本化する** —— squash の件も解けるが、worker が新しい fork 元へ積み直す経路
  (ADR 0424)で始点が古いまま残り、間に人間が入れた commit が差分に混ざって門が誤って拒む。始点を進める判定は、その場で解く計算と同じになる。
- **HEAD を読む task のブランチの今の tip にする** —— 複数の reviewer の修理が先に戻ると、再開した review の読む中身が変わる。
