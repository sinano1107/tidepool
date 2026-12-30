# review が指摘をどう扱うかは、その review 自身の purpose と完了基準が言う —— Authority 節の共通の1文では言わない

**Status 追記: 決定2・4・5 の統合レビューが指摘を修理にする手順は、扱いが「直す」の指摘から盤面が修理の task の本文を組む形になり、決定5 の `nothing_to_repair` は無くなる([ADR 0551](0551-a-worker-notes-open-points-while-working-and-ends-with-a-typed-task-log-and-the-why-is-written-there-alone.md) 決定6、2026-12-30、issue #5247)。**

2026-12-05 の triage → grilling(issue #4263)で決定。盤面は reviewer の定数の `guidance` "Findings become repair tasks." を、
帰り先のある系譜の review すべての Authority 節に注入していた。統合レビュー・RCA・独立監査・人間が親を名指した review 子が、同じ1文を受け取る。
統合レビューの完了基準 "issues land as repair tasks for the original assignee" と purpose "…against its completion criteria" も同じ前提で書かれていて、
ADR 0455 決定5(範囲は「レビュー対象の task が頼まれたこと」で、範囲外は修理にしない)と食い違っていた。
Authority 節は役(GLOSSARY.md「役(Role)」)ごとに文を引くので、統合レビュー・RCA・独立監査の区別を持たない。そのため、Authority 節の文を
どう書き直しても、review の種類ごとには分けられない。現状の調べは #4263 のコメントに置く。

## 決定

1. **指摘の扱いは、その review の purpose と完了基準が言う。Authority 節は言わない。** Authority 節は「何ができるか」を言う面である
   (ADR 0438 決定1 で、床が担保することは言い直さないと決めた)。指摘の扱いは「何をするか」で、review の種類ごとに違う。
   Interview の root と出題の監査は、すでに出口を自分の完了基準で言っている。review の役の Authority 節に残すのは、修理の宛先を言う
   Roster の行だけである。役の上限は、executor の profile の `guidance` を review に通さないまま保つ(ADR 0450 決定5 の欄ごとの上限)。
2. **盤面が登録する review は、盤面が書く purpose と完了基準で言う。** 統合レビューの purpose と完了基準は ADR 0455 決定5 の範囲の原則で書き直す。
   範囲内の指摘は修理子1つで実装者に戻し、範囲外は修理にしない。範囲は、統合レビューの段をたどったレビュー対象の頼まれたことである(ADR 0458)。
   修理子の統合レビューのように段が重なっても、直近の親ではない。RCA は今の完了基準のままとする。
3. **盤面が purpose と完了基準を書かない review には、盤面が1行を足す。** 人間が登録する独立監査と、親を名指した review 子である。
   purpose と完了基準は登録者が自由に書くので、盤面が決めた扱いが書き忘れで worker に届かなくなる。そこで、帰り先のある系譜のこれらの review にだけ、盤面が次を足す。
   - **親を名指した review 子**:決定2 と同じ範囲の原則(範囲内は実装者への修理子、範囲外は修理にしない)。ADR 0455 決定5 は、これを盤面の汎用の定義としている。
   - **親の無い独立監査**:「発見は修理タスクにする」(GLOSSARY.md「独立監査」、ADR 0301)。

   この1行は、役から引く Authority 節の文にしない。役から引けば、根の問題が戻る。帰り先の無い系譜(meta-review・Interview)には足さない。
4. **完了基準と決定3 の1行は、段階を問わず真になる形で書く。** 完了基準は登録時に固定され、初回の session も見届けの session も読む。
   そのため、review 全体の終わり方として書く。範囲内は修理子で戻し、修理が決着したら見届けで閉じ、範囲外は修理にしない。
   修理子が完了せずに決着したときの扱い(#4274)は、この文で決めない。今どの段階かを session に伝えるのは #4248 である。
5. **`complete_integration_review` の `nothing_to_repair` は「範囲内に直すものが無い」を指す。** 範囲外の指摘しか無い統合レビューは、
   それを findings に書き、`nothing_to_repair` で閉じる。起票するかは reviewer の定義が言う(ADR 0455 決定5、#4073)。

## 改めるもの

- ADR 0013 の reviewer の定数が持つ「発見は修理タスクにする」の文は、review の役の Authority 節から外れる(決定1)。宛先の免除(Executor への修理)は変えない。
- ADR 0455 決定5 の「役ごとの文の分け方は #4263」は、役ごとには分けず、この ADR の決定1〜3 の置き場所で言う。

## 退けた形

- **役ごとに Authority 節の文を分けて持つ(issue の当初の問い)。** 統合レビュー・RCA・独立監査は同じ役 `review` である。役を種類ごとに割ると、
  上限を掛ける単位に、上限と関係の無い区別が入る。
- **独立監査の扱いを人間の完了基準に任せる。** ADR 0301 が決めた扱いが、書き忘れで worker に届かなくなる。
- **完了基準に初回の手順だけを書く。** 見届けの session にも届き、ADR 0455 決定6「見届けでは新しい修理子を立てない」と食い違う。
