# task の差分の始点は、tip が含む盤面が保証した値をすべて機械的に合わせたものであり、近い1つを選ばない

2027-01-02 の triage(issue #5897)で決定。[ADR 0479](0479-a-comparison-that-attributes-a-writer-reads-the-commits-the-board-vouched-for-not-one-value-re-derived-now.md) は、比べる相手を盤面が保証した commit の集合から取ると決めた(決定1)が、始点はその集合から tip に近い1点を選ぶ(決定2)。保証された内容が2つの方向から入ると、1点では表せない。分解の子が保護ブランチを merge すると([ADR 0560](0560-a-task-checkout-holds-the-protected-branch-as-of-its-pickup-so-a-worker-can-check-what-has-landed.md) 決定5)、親のブランチと保護ブランチがその形になる。着地済みの指示の file は子が書いたものと数えられ、推奨の `revert and continue` はそれを消す。逆に、子が着地済みの内容を捨てるか古い版へ書き戻しても、門には何も見えない。実測は #5897 のコメントに置く。

## 決定

1. **task の差分の始点は、tip が含む盤面が保証した値を、すべて機械的に merge したものである。** ADR 0479 決定2 の「近い方」を置き換える。値が祖先関係に一列に並べば、今と同じ1つの commit になる。並ばなければ、盤面が merge の結果を commit として作る。解き手の始点([ADR 0482](0482-an-agent-resolver-is-the-default-for-everyday-conflicts-and-the-workbench-is-where-it-falls-back.md) 決定6)は例外でなく、この定義の一例になる。
2. **集合に入る値は、タスクブランチを切った commit、fork 元(完了した task では凍った値)、pickup が記録した保護ブランチの値、解き手の pickup が記録した2つの値である。** 保護ブランチは記録した値を使い、今の先端は使わない —— 着地の後の先端は tip を含み、差分が空になる。
3. **子孫の pickup が記録した保護ブランチの値も、tip がそれを丸ごと含むときは集合に入る。** 子や修理子が取り込んだ着地済みの内容を、親の書いたものと数えない。tip のほうを含む値は入れない。
4. **解き手でない task では、合わせるときに conflict した path は、保護ブランチの版を始点にする。** 始点は `revert and continue` の戻す先でもあり、conflict の印を始点に置くと、盤面が印の入った指示の file を commit する。保護ブランチの版は誰にとっても信頼できる。代わりに、その path では親の側の変更も子の差分に見える。解き手は印から review の要否を決める(ADR 0482 決定8)ので、印つきのまま変えない。
5. **指示の file・人間しか書けない path・gitlink は、同じこの始点で判じる。** 保護ブランチから merge で来た版は子の変更でなく、それを消す・書き戻すことは子の変更である。定義を1つに保つこと(ADR 0479 決定4)は変えない。

## 退けた形

- **保護ブランチと同じ版なら数えない、という例外を判定ごとに足す** —— 着地済みの変更を黙って捨てる向きが残る。
- **保護ブランチを始点の候補に足し、近い1点を選び続ける** —— 親が自分の commit を持つと、2つの値は並ばず、選ばれなかった側が混ざる。
- **子が保護ブランチを merge することを拒む** —— 着地済みの修正が要る子から、取り込む正規の手段を奪う。

## 帰結

- merge でなく cherry-pick や手で写した保護ブランチの変更は、今どおり子の変更と数える。中身の一致では通さない([ADR 0454](0454-instruction-file-trust-binds-to-the-commit-a-human-saw-not-to-its-content-and-only-board-made-merges-pass-a-writer-through.md))。
- 指示の file を最後に書いた commit の判定(ADR 0454 決定4)は変えない。起動前の判定に残る余計な停止は別の issue で扱う。
- 完了の後に盤面が保護ブランチを merge する経路(#4577)は、観測されたら、盤面が merge した値を集合に足すかで判じる。
