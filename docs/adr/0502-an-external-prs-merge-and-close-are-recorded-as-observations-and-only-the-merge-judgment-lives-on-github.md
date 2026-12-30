# `external` の PR の merge・close も観測として記録する —— GitHub の面に住むのは merge の判断の記録だけ

**Status 追記: 下の追記の例外が広がる —— 閉じたと記録した PR に限らず、着地が終わっておらず、下に未決着の task(question を除く)が残る根の PR を走査が読む。未決着の task が無くなれば読むのをやめるので、全 open PR の常設監視にならないことは変わらない([ADR 0265](0265-a-prs-outcome-is-recorded-on-the-root-that-opened-it-and-every-reader-goes-through-one-predicate.md) 決定6 の Status 追記、2026-12-31、issue #2163 / #2121)。**

**Status 追記: 決定2 の「新しい読みは足さない」に例外が1つできる —— 閉じたと記録した PR を、ダイヤルに依らず、根の下に未決着の task が残る間だけ走査が読む。全 open PR の常設監視にはならない([ADR 0265](0265-a-prs-outcome-is-recorded-on-the-root-that-opened-it-and-every-reader-goes-through-one-predicate.md) 決定6 の Status 追記、2026-12-30、issue #2122)。**

2026-12-15 の triage と grilling(issue #4681、発端は #4517 の ponytail-review)で決定。ADR 0079 決定2 は「`external` の PR では判断も
記録も GitHub の面に住む」として `external` の PR を観測せず、ADR 0482 決定9 は conflict のために PR を読むようになった後も「外の merge・close は
着地の記録に書かない」とその線を守った。ところが盤面には、PR の決着という事実を自分の動作のために読む読み手が多い —— 子の塞ぎ、収束の候補、
削除の門、着地の状態、記憶と Precedent の材料。記録が無いと、外で close された `external` の根は運び残しがあると黙って pass ごとに失敗し、
子は着地できない branch へ作業を積み続け、merge された根は材料から「merge された」を失い、決着はプロセスのメモリにしか残らない。
読み手の全件と経路は #4681 にある。

## 決定

1. **ADR 0079 決定2 の「記録」は merge の判断の記録(盤面の執行・人間の回答)に狭まる。** `external` の宣言が GitHub に委ねるのは merge の判断で、
   盤面は今どおり merge を撃たず question も立てない。PR が merge された・閉じられたという事実は、盤面が自分の動作のために持つ観測であり、
   ADR 0079 決定4 で執行と別に綴るので「盤面が決裁した」とは読まれない。
2. **`external` の PR の merge・close も、ダイヤルに依らず観測として記録する。** 記録する契機は盤面がすでに PR を読むところ(tick の conflict の
   走査、収束の PR の読み)だけで、新しい読みは足さない —— ADR 0079 が退けた「全 open PR の常設監視」にはならない。記録はダイヤルを読まずに
   書く。ADR 0482 決定9 の「外の merge・close は着地の記録に書かない」を上書きする(決定4・5 に使うことはそのまま)。
3. **記録した `external` の根は、ほかのダイヤルと同じ規則で終わる。** merge の観測を記録した根は記録の時点で着地を終え(ADR 0500 決定4)、
   close の観測を記録した根は子を塞ぎ候補から外れる(ADR 0265 決定6)。ADR 0265 決定3 の「`external` の根は内容で終わる」は、観測より先に
   内容が保護ブランチに届いたと確かめた場合の道として残る。

## 採らなかった案

- **close だけ記録し merge は記録しない** —— close の症状は止まるが、merge の材料の欠落とメモリの決着が残り、merge と close で記録の規則が
  食い違う。食い違いを支える壊れ方は挙げられなかった。
- **記録せず、読み手ごとにダイヤルを見て直す** —— 同じ事実の欠落を十数か所の分岐で埋めることになり、読み手が増えるたびに漏れる。
- **ADR 0079 決定6 の「`external` は記録なしでよいの宣言」を理由に記録しない** —— あの文が言うのは決裁の記録で、盤面が自分のために持つ観測ではない。
