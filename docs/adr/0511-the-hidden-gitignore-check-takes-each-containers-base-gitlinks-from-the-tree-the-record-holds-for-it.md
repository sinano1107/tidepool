# 隠れた `.gitignore` の検査は、base の gitlink を容れ物ごとに記録がその容れ物について持つ tree から取る

2026-12-17 の triage と grilling(issue #4823。#4813 を畳んだ)で決めた。隠れた `.gitignore` の検査(ADR 0499)は、checkout を歩いて
入れ子の repo へ降りる。このとき base の gitlink(populated な submodule、ADR 0494 の射程の境界)の中には降りず、名指しもしない。ADR 0494
決定1 の「base」は、書き手が stage の種にした tree である。1段目は容れ物ごとの worker の HEAD、2段目は記録の親になる。ところが検査だけは、
門の無い解放で `task/<id>` の tip を base にしていた。取り置きの経路では、`task/<id>` は取り置く前の値のまま残る。そのため、worker が足した
submodule の中を名指し、submodule を普通の入れ子の repo に変えた場所の宣言を落としていた。名指しは解放の記録で、checkout が消えた後には
直せない。実測は #4813 にある。

## 決定

1. **base の gitlink は、容れ物ごとに、記録がその容れ物について持つ tree の gitlink とする。記録が持たない容れ物は base を持たない。**
   容れ物は checkout の本体の worktree と、checkout の中の各 linked worktree である。
   - 門の無い解放では、取り置きか WIP で記録が持つ tree は、書き手が種にした tree と一致する。WIP の親は HEAD で、HEAD 自身も取り置きの
     起点になる。検査はその base を、書き手と同じ解放の読みから受け取る。
   - 門のある完了では記録された tip、read-only 保証を運ぶ type では基準の値を base にする。worker が後から HEAD を動かしても、その commit は
     記録に無いので、中の submodule は base の gitlink ではない。
   - 記録が持たない容れ物(運ぶ経路で stage されない clean な linked worktree など)の中の submodule は記録に無い。そのため降りて名指す。
2. **1段目の取り置きと2段目の取り置きが同じ記録に並ぶときは、本体の worktree の base を2段目の記録の親にする。** 2段目の commit は disk の
   最後の状態を記録したもので、1段目の ref はその前に止まった時点のものにすぎない。検査は今の disk を歩くので、今の disk を記録した方に合わせる。

## 採らなかった案

- **取り置きの tree から gitlink を導く** —— checkout していない別のブランチなどの起点も、本体の worktree の tree として記録に載るので、
  それらの gitlink まで混ざる。blob の起点や、入れ子の項目だけの取り置きでは導けない。
- **容れ物ごとの base を取り置きの event に刻む** —— 書き手の読みにある値を写すだけで、読み手は検査しかいない。止まった解放のやり直しも
  checkout を読み直すので、同じ値が得られる。
