# task の差分の始点は、tip が含む盤面が保証した値をすべて機械的に合わせたものであり、近い1つを選ばない

2027-01-02 の triage(issue #5897)で決定。[ADR 0479](0479-a-comparison-that-attributes-a-writer-reads-the-commits-the-board-vouched-for-not-one-value-re-derived-now.md) は、比べる相手を盤面が保証した commit の集合から取ると決めた(決定1)が、始点はその集合から tip に近い1点を選ぶ(決定2)。保証された内容が2つの方向から入ると、1点では表せない。分解の子が保護ブランチを merge すると([ADR 0560](0560-a-task-checkout-holds-the-protected-branch-as-of-its-pickup-so-a-worker-can-check-what-has-landed.md) 決定5)、親のブランチと保護ブランチがその形になる。着地済みの指示の file は子が書いたものと数えられ、推奨の `revert and continue` はそれを消す。逆に、子が着地済みの内容を捨てるか古い版へ書き戻しても、門には何も見えない。実測は #5897 のコメントに置く。

## 決定

1. **いくつかの入力を合わせた tip で、書き手が書いたのは、入力を機械的に merge した結果との差だけである。** 入力から来た内容は書き手の変更でなく、入力の内容を落とすことは書き手の変更である。解き手の決まり([ADR 0482](0482-an-agent-resolver-is-the-default-for-everyday-conflicts-and-the-workbench-is-where-it-falls-back.md) 決定6)を、task の差分の全体へ広げる。
2. **task の差分の始点は、盤面が保証した値それぞれと tip の merge-base を、すべて機械的に merge したものである。** ADR 0479 決定2 の「近い方」を置き換える。一列に並べば、今と同じ1つの commit になる。並ばなければ、盤面が merge の結果を、conflict の印を残したまま commit として作る。
3. **保証した値は、タスクブランチを切った commit、fork 元(完了した task では凍った値)、pickup が記録した保護ブランチの値である。解き手では、pickup が記録した2つの値だけである。** 保護ブランチは記録した値を使い、今の先端は使わない —— 着地の後の先端は tip を含み、差分が空になる。
4. **子孫の pickup が記録した保護ブランチの値も、tip がそれを丸ごと含むときは入る。** 子や修理子が取り込んだ着地済みの内容を、親の書いたものと数えない。
5. **戻す先が始点の版になり、その path が conflict しているときは、保護ブランチの版へ戻す。** 印の入った指示の file を盤面が commit しないためである。保護ブランチが関わらない conflict では fork 元の版へ戻す。解き手も同じ。戻すと親の側の変更は消えるので、question はそう言う。
6. **指示の file・人間しか書けない path・gitlink は、同じこの始点で判じる。** 定義を1つに保つこと(ADR 0479 決定4)は変えない。conflict した path は、始点と差が無くても数える —— 片側の削除やバイナリの conflict は印が付かず、片側の版がそのまま始点に残る。

## 退けた形

- **保護ブランチと同じ版なら数えない、という例外を判定ごとに足す** —— 着地済みの変更を黙って捨てる向きが残る。
- **保護ブランチを始点の候補に足し、近い1点を選び続ける** —— 親が自分の commit を持つと、2つの値は並ばず、選ばれなかった側が混ざる。
- **子が保護ブランチを merge することを拒む** —— 着地済みの修正が要る子から、取り込む正規の手段を奪う。
- **conflict した path だけ、始点を保護ブランチの版にする** —— 子がその版を丸ごと選ぶと差が無くなり、親の側の変更が消えたことが門にも review にも見えない。

## 帰結

- 親の側も変えた指示の file が conflict すると、保護ブランチの版を選んでも承認 question が立つ。人間しか書けない path か gitlink の conflict では、merge を残す限り完了は拒まれる。worker は merge を外して積み直すか、escalate する。外した分の conflict は、根の追いつきで人間の作業台が受ける。
- 人間の作業台の取り込みは、入力のどれとも違う entry だけを数える形([ADR 0371](0371-a-human-writes-in-a-workbench-the-board-opens-and-the-board-takes-its-tip-in-through-the-answers-that-already-exist.md) 決定5)のまま変えない —— どちらの側を選ぶかは、人間の判断である。
- merge でなく cherry-pick や手で写した保護ブランチの変更は、今どおり子の変更と数える。中身の一致では通さない([ADR 0454](0454-instruction-file-trust-binds-to-the-commit-a-human-saw-not-to-its-content-and-only-board-made-merges-pass-a-writer-through.md))。
- 指示の file を最後に書いた commit の判定(ADR 0454 決定4)は変えない。起動前の判定に残る余計な停止は別の issue で扱う。
- 完了の後に盤面が保護ブランチを merge する経路(#4577)は、観測されたら、盤面が merge した値を集合に足すかで判じる。
