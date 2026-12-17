# checkout を記録と比べる判定は、書き手と読み手が1つの関数を、書き手が判じた同じ worktree と base で呼ぶ

2026-12-17 の triage と grilling(issue #4823。#4813・#4817 を畳んだ)で決めた。門の無い解放の書き手(1段目・2段目の取り置き、運ぶ WIP)、
完了の門、隠れた `.gitignore` の検査(ADR 0499)は、どれも checkout を記録と比べ、入れ子の repo の候補、base の gitlink(ADR 0494 の射程の
境界)とその位置の扱い、親の ignore の規則を判じる。関数は組ごとに揃えてきた —— 門の検出と stage の入れ子の候補(#4693)、取り置きと検査の
入れ子の走査(#4743)、2段目は1段目と同じ判定(ADR 0509 決定1)。ところが、関数に渡す入力は呼び手ごとに導き直していた。検査は門の無い
解放で `task/<id>` の tip を base にし、書き手が種にした worker の HEAD と食い違った。そのため、worker が足した submodule の中を名指し、
submodule を普通の入れ子の repo に変えた場所の宣言を落とした(#4813)。また、2段目だけが gitlink の位置の普通の dir の中身を取った(#4817)。
名指しも取り置きも解放の記録で、checkout が消えた後には直せない。実測は #4813 と #4817 にある。

## 決定

1. **checkout を記録と比べる判定は、書き手と読み手が1つの関数を、書き手が判じた同じ worktree と base で呼ぶ。読み手は自分で導き直さない。**
   ここで worktree は、checkout の本体の worktree と、checkout の中の各 linked worktree を指す。判定には、入れ子の repo の候補、base の gitlink とその
   位置の扱い、親の規則が入る。
2. **base は、worktree ごとに記録がその worktree について持つ tree である。記録が持たない worktree は base を持たない。**
   - 門の無い解放では、取り置きか WIP で記録が持つ tree は、書き手が種にした tree と一致する。WIP の親は HEAD で、HEAD 自身も取り置きの
     起点になる。検査はその worktree と base を、書き手と同じ解放の読みから受け取る。
   - 門のある完了では記録された tip、read-only 保証を運ぶ type では基準の値を base にする。worker が後から HEAD を動かしても、その commit は
     記録に無いので、中の submodule は base の gitlink ではない。
   - 記録が持たない worktree(運ぶ経路で stage されない clean な linked worktree など)の中の submodule は記録に無い。そのため降りて名指す。
3. **1段目の取り置きと2段目の取り置きが同じ記録に並ぶときは、本体の worktree の base を2段目の記録の親にする。** 2段目の commit は disk の
   最後の状態を記録したもので、1段目の ref はその前に止まった時点のものにすぎない。読み手は今の disk を歩くので、今の disk を記録した方に合わせる。

## 採らなかった案

- **読み手が記録の tree から base を導く** —— checkout していない別のブランチなどの起点も、本体の worktree の tree として記録に載るので、
  それらの gitlink まで混ざる。blob の起点や、入れ子の項目だけの取り置きでは導けない。
- **worktree ごとの base を取り置きの event に刻む** —— 書き手の読みにある値を写すだけで、読み手は検査しかいない。止まった解放のやり直しも
  checkout を読み直すので、同じ値が得られる。
- **組ごとに「同じ1つを呼ぶ」を決め続ける** —— 関数を揃えても入力が割れる形(#4813)を、組ごとの ADR は防がない。
