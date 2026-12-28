# merge は CI が試した head と保護ブランチの組に固定し、保護ブランチが進んでいれば取り込んで CI を走らせ直す

**Status 追記: 決定4 の「走らせ直しの間も、決定1 を満たす別の PR は待たせずに merge する」は置き換わる —— 走らせ直しの順番を持つ PR がある間、盤面は同じ workspace の別の PR を無人では merge しない。先に merge する形は、新しい PR が続く限り、走らせ直した PR を何度でも古くし、1つの PR が merge に届く保証が無かった。決定4 が書くとおり、どちらを先にしても CI の総量は変わらないので、順番を守る側を選ぶ。代償は、新しい PR が走らせ直しの1周を待つこと。順番を空ける条件は、緑のときだけ変わる —— 緑の PR は、merge されるか merge できない理由が決まるまで順番を持ち、また古くなっていれば持ったまま走らせ直す。緑のほかの条件は変わらず、終わらない check などで空かない順番は、走らせ直しの決定とその push の遅い方から2時間で終わる(観測した CI の最長が105分、issue #5355)。空けば待っていた PR は組が新しいまま merge される。追いつきの push を Quarantine が止めている間は、その順番は別の PR を待たせない。人間の `merge` 回答と直接 commit は待たせないので、それらによる走らせ直しは残る(2026-12-28)。**

2026-12-26 の triage(issue #4625)で決定。[ADR 0231](0231-a-merge-is-pinned-to-the-head-whose-ci-was-read-and-a-pr-with-content-left-behind-is-not-merged.md) 決定1 は、merge を CI を読んだ head に固定した。しかし PR の CI が試すのは、head と、run を始めた時点の
保護ブランチの組である。盤面は後者が動いても気づかず、行の上で衝突しない PR の組み合わせが、どれも緑のまま保護ブランチを赤くする(#4621)。
保護ブランチが赤い間は CI の赤い PR が全部待つ([ADR 0516](0516-a-red-ci-on-the-boards-pr-is-rerun-once-checked-against-main-and-then-repaired-by-the-roots-executor-at-most-twice.md) 決定3)ので、無人で回す盤面はそこで止まる。頻度と費用の測定は #4625 に置く。

## 決定

1. **盤面は、CI が試した保護ブランチの commit が今の保護ブランチの先端である PR だけを merge する。** 無人 merge と人間の `merge` 回答の両方に
   効く。今の先端が PR の head に入っていれば、CI のログを読まずに満たすと読む。入っておらず、試した commit も読めなければ、古いと読む ——
   一度取り込めば履歴で判じられるので、読めないことで繰り返さない。先端は merge ごとに読む。同じ tick の前の merge も先端を進めるからである。
2. **先端を進めたものを区別しない。** 直接 commit も PR の merge も同じに数える。直接 commit も保護ブランチを赤くし(b9a6ee22)、数えても
   やり直しは少ししか増えない。区別しないので、保護ブランチが赤いときの規則も要らない —— PR は赤い先端と組み合わせて試され、赤なら
   ADR 0516 の待ちに入り、直す PR は緑になって通る。
3. **古ければ、保護ブランチを取り込んで push し、CI を走らせ直す。** 緑なら merge し、赤なら ADR 0516、conflict なら [ADR 0482](0482-an-agent-resolver-is-the-default-for-everyday-conflicts-and-the-workbench-is-where-it-falls-back.md) の道に入る。この
   走らせ直しは赤を読んで撃つものではないので、ADR 0516 決定4 の1回の再実行に数えない —— 数えれば、flaky の1回の赤で CI 修理子が立つ。
4. **無人 merge のための走らせ直しは、workspace ごとに1本ずつにする。** 並べて走らせても、1本が merge されれば残りはまた古くなる。CI の結果が
   緑でないか、取り込みが conflict などで止まれば、次の PR に譲る。conflict の解き手は path の重なる無人 merge の PR を待つ(ADR 0482 決定7)ので、
   順番を持ったままだと、待たれている古い PR と互いに待って止まる。走らせ直しの間も、決定1 を満たす別の PR は待たせずに merge する。
   どちらを先にしても、もう片方の CI がもう1周要る。回数の上限は置かない。1回ごとに保護ブランチの前進が要り、上限で人間に倒せば、
   無人の盤面が止まる。
5. **人間の `merge` 回答が古い組に当たれば、回答を拒み、その場で走らせ直しを始める。** question は開いたまま残り、人間は緑の後に答え直す
   (ADR 0482 決定10 と同じ形)。答えを待つ PR を前もって走らせ直しはしない —— 人間の返事が遅れるほど CI を使う。check が報告されないまま
   猶予を過ぎた PR を人間が merge できること([ADR 0227](0227-an-empty-check-rollup-is-not-green-and-waits-a-grace-from-the-boards-own-push.md))は変わらない。固定する組が無い。

[ADR 0105](0105-landed-is-measured-by-content-and-a-root-that-outlived-its-fork-source-catches-up-by-merge.md) 決定2 の「全 PR の base を追いつかせる形にはしない」には、merge の直前の PR という例外が加わる。開いている PR を保護ブランチが進むたびに
追いつかせることは、今もしない。

## 塞がないもの

先端を読んでから GitHub が merge するまでの間の前進(GitHub の merge は head しか固定できない)と、人間が GitHub で押す merge。どちらで
赤くなっても、知らせるのは issue #4624 である。`external` の PR は盤面が merge せず、ローカル着地には PR の CI が無いので、対象の外にある。

## 退けた形

- **GitHub の必須チェックの strict か merge queue** —— 止めるだけで、取り込んで走らせ直す手は盤面に要る。queue は、盤面が着地を早く記録する
  欠陥(#4380)にも当たる。
- **PR の merge だけを数える** —— 見分ける読みが増え、直接 commit との組み合わせの赤を通す。
- **保護ブランチが緑になるまで merge を止める** —— 保護ブランチを直す PR まで止まる。
- **古い PR を全部同時に走らせ直す** —— 1本 merge するたびに残りの run が無駄になる。
- **人間の回答を保留の意思として持ち、緑になれば盤面が merge する** —— ADR 0387 決定2 と ADR 0482 決定10 が退けた形。
