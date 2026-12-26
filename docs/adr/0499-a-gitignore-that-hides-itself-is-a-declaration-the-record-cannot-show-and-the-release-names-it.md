# 自分を隠す `.gitignore` は記録に残らない宣言であり、解放の記録がそれを名指す

**Status 追記: 決定4 の決着した受験者の例外は取り下げる。受験者もほかの task と同じく、解放の `task_checkout_released` に隠れた `.gitignore` の path を名指す([ADR 0485](0485-the-board-removes-a-task-checkout-only-after-its-unrecorded-work-is-recorded-holds-it-until-the-owner-of-what-broke-redoes-and-shows-humans-only-the-record.md) 決定1、issue #4538)。**

**Status 追記: 入れ子の repo の中を名指すとき(決定6)、検査は取り置きの書き手と1つの関数を、書き手が判じた同じ worktree と base で呼ぶ —— 門の無い解放では `task/<id>` の tip でなく、書き手が種にした tree([ADR 0511](0511-a-judgment-comparing-the-checkout-with-the-record-is-one-function-called-by-writer-and-reader-with-the-same-worktrees-and-bases.md)、2026-12-17、issue #4823)。2段目の取り置きが、1段目の取り置きか運んだ WIP と並ぶ記録では、検査は走らず理由を残す(ADR 0511 決定3、2026-12-18、issue #4846。2026-12-19 に issue #4849 で範囲を狭めた)。決定2 の「記録」は、その解放が判じた worktree の base の tree を指す —— 取り置きの tree と `task/<id>` の tip は数えない。read-only 保証を運ぶ type では、これに残り物の path を足す(ADR 0511 決定2、2026-12-19、issue #4848)。**

2026-12-14 の triage と grilling(issue #4643、#4574 の派生)で決定。ADR 0352 決定1 と ADR 0356 決定3 は、worker が書いた `.gitignore` を
worker 自身の「成果物でない」宣言とし、宣言されたものは記録に入らずに消えるとした。宣言が見えている限り、この線は保たれている —— 未 commit の
`.gitignore` の追加や変更は、完了の門が未 commit の変更として拒むか、門の無い解放の WIP に入る。壊れるのは、新しい `.gitignore` が自分自身を
ignore する形だけである。宣言も、その下の作業も盤面の git の列挙から消え、門は clean と判じて通り、WIP にも名指しにも残らない。
この形は `python3 -m venv` や pytest などの cache も正当に作るので、worker が作業を隠したのか道具が cache を置いたのかは形から区別できない。
実測と読んだコードは #4643 のコメントに置く。

## 決定

1. **見えない宣言の下にあるものは守らず、名指す。** 門は通し、解放も今のまま扱う。直すのは「黙って」だけである。
2. **名指すのは、記録に無い規則だけで隠れた `.gitignore`。** 自分自身か、別の隠れた `.gitignore` の規則で隠れているものに限る。「記録」は
   その解放が記録した tree である —— 門の tip、WIP を載せた `task/<id>` の tip、取り置きの tree、read-only の type なら記録された tip と残り物。
   記録にある規則が既に ignore している dir の中のものは、隠した宣言が記録にあるので名指さない。
3. **名指すのはその `.gitignore` の path で、その下の file は列挙しない。** 隠す範囲はその規則のファイルが決める —— 一部だけを隠す形もある。
   隠れた範囲の中へは降りない。その下の入れ子の repo(ADR 0494 の検出にも見えない)や、さらに下の `.gitignore` も外側の名指しに含まれる。
4. **名指しは `task_checkout_released` に載せる。** 意味は「この宣言の下は記録に入らなかった」で、disk から消えたかは既存の event が言う
   (ADR 0393 の残す、ADR 0485 の持つ)。門のある完了、門の無い解放、read-only 保証を運ぶ type の解放(ADR 0463)のどれでも載せる。
   決着した受験者の checkout は記録として残り(ADR 0276 決定4)、この event も書かれないので対象外。
5. **読めなかったときは、読めなかったことと理由を同じ欄に残し、解放は止めない。** 消えるのは宣言で成果でないとされたもので、ADR 0485 が
   取り置く「記録に無い作業」の線の外にある。同じ理由で、名指しの読みは解放の本体(退避・取り置き)の結果を変えない —— 本体の締め切りを
   食わない。
6. **入れ子の repo の中も同じ規則で名指す。** 入れ子の中で見えている `.gitignore` は取り置きの tree に file として残るので、線は外と同じになる。
7. **worker にも完了時レビューにも知らせない。** `complete_task` が返る時点で、worker が打てる手は無い。レビューに載せると、cache の行が
   毎回混ざる。読み手は人間の event の一覧である。

## 採らなかった案

- **隠れた `.gitignore` があれば門で拒む** —— venv や pytest の cache で Python の task を毎回止める。また、門の無い解放には拒む相手がいない。
- **規則を tip の tree の `.gitignore` に限る** —— 見えている未 commit の宣言まで規則から外すので、新しく ignore した生成物が WIP に流れ込む。
  壊れていない線まで書き換えることになる。
- **隠れた範囲の file を列挙する** —— 盤面の git が ignored の dir を締め切り(ADR 0357)の中で降りることになる。また、`.gitignore` の path が
  分かれば読み手の次の手は決まる。
