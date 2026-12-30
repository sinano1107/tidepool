# abandon promotion が断念するのはその時点の内容の昇格であり、後の内容の変化は昇格の question を立て直す

**Status 追記: 断念は根への判断である。受理されれば、同じ根の開いている他の昇格失敗 question(追いつきの作業台を含む)も、回答と同じ transaction で回答なしに閉じる —— 「この根の着地を終える」(ADR 0399 決定6)と、昇格失敗 question については同じ形である。開いたまま残すと、処理中の `retry` が断念より後に記録されて新しい断念を終わらせ、断念した内容が無人で merge される。閉じた question への処理中の `retry` は、断念を理由に拒む。人間自身の回答の帰結なので、ADR 0240 決定2 の「盤面が先回りして潰さない」に当たらない(ADR 0375 と同じ)。断念が効く内容は、今どおり答えた question が問うた内容だけである(ADR 0394 決定5)—— 古い内容を問う question への断念は、今の内容を問う question も閉じ、次の収束が決定2 のとおり問い直す。`retry` の記録の直前に断念を読み直すだけの形は退けた —— 窓を1つずつ塞ぐことになり、断念した根に同じことを問う question も残る(2026-12-30、issue #5659)。**

**Status 追記: PR のある根の断念は、盤面が自分からは push も merge もしないことである。決定は昇格を止めるとしか言わず、開いた PR が無人 merge のキューに残って、断念の後に無人で merge されえた。merge の行き先の判定(ADR 0217 決定1)が、設定と内容に加えて効いている断念を読み、`auto_if_ci_green` の PR は推奨 `hold` の merge question に倒れる —— ダイヤルが `escalate` の根を断念したときと同じ形である。PR を開く時点の判定は断念を読まない —— 開くのは `retry` の結果で、断念はその記録で効かなくなる。受理された後の `retry` は、push するものが無くても断念を終える —— `retry` が人間の最新の判断である。断念を理由に立った question が開いていれば、盤面が閉じて無人 merge のキューに戻す。断念した根の PR は、その question に `hold` と答えた後も、GitHub での決着を盤面が観測する —— 断念した根は内容で着地が終わらないので、観測しなければ終わらない。盤面が PR を処理している間の断念は、「この根の着地を終える」と同じく拒む —— 受けると、断念したと記録した PR が merge される。キューの行を外すだけの形は退けた —— その PR を見る面が無くなり、GitHub での merge を盤面が観測しない。PR のある根に断念を出さない形も退けた —— PR と下の子を残したまま push だけを止める答えが無くなる(2026-12-30、issue #5635)。**

**Status 追記: 決定1 の「盤面名義の event」は改める。hold・abandon の回答の `landing_declined` は回答者の名義で書く。断った内容は payload が運ぶ([ADR 0400](0400-an-answer-names-only-the-act-its-option-names-and-what-the-boards-rules-decide-after-it-is-the-boards.md) 決定3、2026-11-22、issue #3507)。**

**Status 追記: 決定1 の「回答の時点のタスクブランチの head」は「question が問うた時点の内容」に改める。記録は PR の hold・ローカル着地の hold と同じ1種類になる。断念が何を止め、いつ効かなくなるか(決定2)は変わらない([ADR 0394](0394-a-merge-question-carries-what-it-asks-about-an-answer-executes-only-on-that-and-a-hold-or-abandon-declines-that-through-one-record.md) 決定5・6、2026-11-21、issue #3402)。**

**Status 追記: 決定1 の末尾「head を刻めなかったときは『変わった』と扱う」と決定2 の問い直しは、タスクブランチが失われて着地が終わった根では起きない —— Quarantine の選択肢「失われた ref を諦めて基準へ戻す」が、効いている「ブランチが失われた」event を持ち PR を開いていない根の着地を終わらせ、開いていた昇格失敗の question も閉じる。届く先のブランチが無いので、修理を捨てない側に倒す理由が当たらない([ADR 0375](0375-giving-up-lost-refs-also-settles-the-tasks-whose-branch-was-lost-a-task-whose-git-artifact-is-really-gone-counts-as-discarded-and-its-root-stops-landing.md) 決定7・8、2026-11-15、issue #3178)。**

**Status 追記: 決定2 の「内容が変わっていれば question を立て直す」の内容の読みは、同じ同期区間の頭で名前の場所の全 ref を基準と比べた後に読む —— 動いていれば立て直さず、その根はその回 workspace の Quarantine で止まる。決定1 の断念の head の記録は比べずに書く([ADR 0370](0370-landing-compares-every-ref-of-the-named-place-against-the-baseline-before-it-carries-or-records-and-the-acceptance-hole-goes-to-the-door-design.md) 決定1、2026-11-12、issue #3151)。**

2026-10-09 の grilling(issue #1642、発端は #1630 の spec review / ADR 0217 決定4)で決定。PR 昇格失敗の question に
`abandon promotion` と答えたタスクは、どの着地済みの記録も刻まれないので、その木の付帯子が後で決着すると
`relandAncestors` が着地し直していた。内容が何も変わらない決着(何も見つけない review)でも PR が開き、profile が読めな
ければ agent 名の quarantine がまた落ちる。後者は、quarantine の解除が付帯子の走っている間だけ通ってしまう、ADR 0217
決定4 が塞いだはずの繰り返しになる。実測と経路は #1642 に置く。

## 決定

1. **abandon promotion が断念するのは、その時点の内容の昇格である。** 回答の時点のタスクブランチの head を、盤面名義の
   event としてタスクに刻む(断念は人間の判断として decision log に、断念した内容は事実として event に — ADR 0073 決定2
   の区別)。付帯子の決着による再発火は、刻んだ head から内容が変わっていなければ何もしない。内容の比較は「着地済みは
   内容で測る」(ADR 0105)と同じ比較で行う。head を刻めなかったときは「変わった」と扱う — 修理を捨てない側に倒す。
2. **内容が変わっていれば、PR を開かずに昇格の question を立て直す。** 立てるのは門が開いてから(ADR 0092)で、形は
   PR 昇格失敗の question と同じ(retry / abandon promotion、推奨は retry — 変わった内容は修理として求められたもの)。
   abandon は、このタスクについて人間が下した最新の明示の判断である。ADR 0196 決定2 が無人 merge の根拠を常設の
   設定に限ったのは、個別の判断が無い場合の話で、常設のダイヤルでその断念を覆す根拠にはならない。直接昇格すれば、
   `auto_if_ci_green` の下で断念した内容ごと無人で merge されうる。もう一度 abandon と答えれば、その時点の head が刻み直される。
3. **着地を待つ完了タスクの数え(ADR 0217 決定4)は変えない。** 立て直しは profile を読まないので、付帯子が走っている
   間に quarantine の解除が通っても、決着で落ちることはない。立った question は、開いている失敗 question の条件で数えられ、
   retry の回答で profile を読むのは今の retry と同じである。

## Considered options

- **いつでも着地し直す(今の挙動)** — 内容が変わらない決着でも、人間が断念した PR を盤面が新しい判断なしに開く。
  数えの述語に「abandon 済みで、門が閉じている」を足す必要も残る。
- **abandon を着地済みとして扱い、着地し直さない** — 後から来た修理が、断念したブランチに merge back されたところで
  止まる。ADR 0105 決定3 の「修理が無言で消える経路は残さない」に反する。
- **内容が変わったら `land()` で直接昇格する** — 決定2 の理由で退けた。
- **内容の変化を履歴で近似する(abandon の後に木の work タスクが done になった)** — 空の修理でも question を立てる。
  ADR 0073 が退けた答え合わせの question になる。
