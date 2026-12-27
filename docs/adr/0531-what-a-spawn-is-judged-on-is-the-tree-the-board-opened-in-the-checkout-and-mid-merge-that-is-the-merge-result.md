# 起動前の判定が読む tree は盤面が checkout に開いた tree で、merge の途中なら merge の結果である

**Status 追記: 決定1・3 に例外を足す —— conflict した指示を盤面が自分で届けるとき(注入の本文・解錠の写し・Codex の root の指示の file)は、印の付いた版でなく書く先の側の版から届ける。checkout の file は決定3 のとおり印のまま残る([ADR 0536](0536-instructions-the-board-delivers-itself-come-from-the-write-target-side-when-the-merge-conflicted-them.md)、2026-12-28、issue #5269)。**

2026-12-26 の triage(issue #5196)で決定。起動前の判定は、どれもタスクブランチの tip(checkout の HEAD)を「worker の前にある内容」として
読んでいた。解き手の checkout だけは、盤面が相手側との merge を始めて途中で開く([ADR 0482](0482-an-agent-resolver-is-the-default-for-everyday-conflicts-and-the-workbench-is-where-it-falls-back.md) 決定6)ので、作業ツリーは HEAD と違う。その差を
盤面は worker の変更や自分の故障と読み違え、解き手の起動を拒み、保護ブランチが足した settings では workspace を止めた。
落とすはずの節が worker に見える向きにも外れた。実測は #5196 のコメントに置く。

## 決定

1. **起動前の判定は、盤面がその checkout に開いた tree を1つの出所から読む。** 普段は HEAD の tree、盤面が merge を始めた checkout では
   HEAD と相手側の merge の結果である。HEAD がすでに相手側を含めば HEAD に戻る。読むのは、worker に届けない節を落とす処理
   (落とす元と、上書きになるかの比較の両方)、Claude の settings を隠す判定、skill の名前の重なりの検査である。worker が従う指示の版も
   これで決まる —— 指示の位置は checkout と同じ時点である([ADR 0448](0448-a-worker-follows-only-instruction-files-a-trusted-writer-wrote-a-spawn-line-checks-the-checkout-and-only-instruction-maintainers-change-them.md) 決定1)。
2. **merge の結果は記録から作り、checkout からは読まない。** 相手側は、pickup が checkout を開くときに記録した値で、保護ブランチの今の値では
   ない。[ADR 0360](0360-the-board-judges-what-reaches-the-worker-from-the-recorded-tree-reads-the-checkout-only-to-verify-its-own-hide-and-stops-unhideable-shapes-on-the-writers-axis.md) 決定1 の「tip の tree」は決定1 の tree に改まり、checkout の git の状態を判定の入力にしない線は変わらない。
   解き手の差分の始点(ADR 0482 決定6)は使い回さない —— それは書く先と相手側の merge で、HEAD が進んだ拾い直しでは checkout と違う。
3. **merge で conflict した指示の file からは節を落とさず、印の付いたまま渡す。** 落とすと印が途中で切れて解けず、落とした版から解けば
   commit が節を消す。[ADR 0493](0493-the-board-gives-a-worker-the-instruction-files-with-the-sections-the-workspace-withholds-removed-and-worker-only-skills-live-in-tidepool-skills.md) 決定5 が保守役を外したのと同じ理由である。その解き手には節が見える。conflict していない file からは
   今どおり落とす。落とさなかった file は spawn の記録に残す —— 他に落とす file が無くても記録する。
4. **節の宣言そのものが conflict していれば、task の失敗にする。** 読めない宣言を無視して走らせれば節が漏れる。
   [ADR 0498](0498-a-stop-raised-by-checking-a-tree-belongs-to-where-a-fix-makes-the-check-pass-the-named-place-the-writer-or-the-task.md) 決定4 のとおり出口は abandon で、conflict は作業台が受ける。

## 退けた形

- **節を落とす処理の比較だけを直す** —— 同じ前提を読む判定がほかに残り、settings の側は workspace 全体を止める。
- **conflict した file からも節を落とす** —— 決定3。
- **指示の file の conflict には解き手を立てない** —— ほかの file の conflict まで人間に移る。保守役でない解き手は指示の file を解けないことがある
  (Claude には Edit を拒む。ADR 0448 決定2)が、そのときは分析を添えて託せる(ADR 0482 決定11)。解けても人間の承認が1回要る(ADR 0448 決定4)。

## この ADR の外

- spawn の線(ADR 0448 決定1)は HEAD までの変更だけを判じ、相手側が持ち込む変更を見ない。止めたときの選択肢が要るので別に決める(#5196 の派生)。
- 途中で終わった解き手の merge を、残った作業と数えるか(#4626)。
