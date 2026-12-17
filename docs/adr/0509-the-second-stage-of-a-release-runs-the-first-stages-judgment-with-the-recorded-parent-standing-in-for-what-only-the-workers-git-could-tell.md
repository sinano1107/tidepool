# 解放の2段目は1段目と同じ判定を撃ち、worker の git からしか得られない材料は記録の親で代用する

**Status 追記: 決定1 の「同じ判定」は、checkout を記録と比べる判定の一般則の1例になる —— 書き手と読み手は1つの関数を、書き手が判じた同じ worktree と base で呼ぶ。gitlink の位置の普通の dir も、2段目は1段目と同じく外す([ADR 0511](0511-a-judgment-comparing-the-checkout-with-the-record-is-one-function-called-by-writer-and-reader-with-the-same-worktrees-and-bases.md) 決定1、2026-12-17、issue #4823 / #4817)。**

2026-12-16 の triage と grilling(issue #4810。#4790・#4726 を畳んだ)で決めた。門の無い解放の2段目(ADR 0485 決定1)は、worker の `.git`
が読めないときに、worktree の regular file を盤面所有の repo で取り置く。1段目は、何を取るかを worker の git から得た材料で判じる。ignore を
当てない tracked な file、linked worktree の位置、盤面が隠した settings、節を落とした file、sandbox の stub が tracked かどうかである。2段目は
これらを読めず、「無い」で埋めていた。その結果、git なら見える作業が落ちて checkout と一緒に消え、盤面が隠した path は worker の削除や追加と
して記録された。実測(5つの形)は #4810 にある。

## 決定

1. **2段目は1段目と同じ判定を撃つ。worker の git からしか得られない材料は、2段目の取り置きの commit の親(記録の親)で代用する。** これは
   ADR 0360 の「worker に届くものは記録で判定する」の線の延長である。代用するのは、tracked な file の集合(checkout の根と、各 linked worktree
   の根からの相対)、隠した settings、sandbox の stub が tracked かどうかの3つ。gitlink の扱い(記録の親の gitlink を除く)は、すでにこの形で
   ある。節を落とした file の判定(盤面が書いたままの bytes か)は worker の git を使わないので、2段目でもそのまま撃つ。隠した path と、
   盤面が書いたままの節を落とした file は、記録の親の entry のまま入れ、worker の変更として数えない。
2. **代用できない材料は、取る側に倒して埋める。** linked worktree の一覧は、入れ子の dir の `.git` が regular file で、その `gitdir:` を dir
   から解いた path が checkout の `.git/worktrees/<name>` に当たることで判じる。指す先は開かず、symlink も辿らない。偽った文面は、本物の
   入れ子の repo に checkout の根の規則を当てなくするだけである。その分は、根の規則が当たる file が取り置きに入る代償(下の退けた形と
   同じ種類)を、worker が文面を偽った dir の中に限って負う。判じた linked worktree は入れ子の repo に数えず(ADR 0494 決定1)、名指しも
   入れ子の repo と分ける。中身は入れ子の worktree の項目の tree に置いたままにする。
3. **1段目との違いとして残すのは、`.git` が読めないことから強いられるものだけである。** 履歴が無いこと、linked worktree の一覧の代わりに
   gitfile の文面を読むこと、1段目では落ちる entry(FIFO など)を除いてその path を記録すること(ADR 0485 決定1 の「取れる中で最も多く」)。
   symlink は `.git` が無くても読めるので、一番上の階層でも入れ子の worktree の項目でも取る(ADR 0494 決定3 の「regular file」を改める)。
4. **2段目の取り置きの question は、欠け得る範囲を規則の形で言う。** worktree の ignore の規則が当たる file は入っておらず、記録の親が追う
   file は入っている。path は1件ずつ並べない。
5. **この則が当たるのは2段目の取り置きだけである。** 両方の段が落ちて盤面が checkout を持つとき(ADR 0485 決定2)、人間に見せる file の一覧と
   中身、持った event の数は、今どおり regular file のままにする。

## 退けた形

- **2段目では ignore を当てない** —— 届かない場所は無くなる。しかし `node_modules` のような大きな tree を同じ1つの時間上限の中で stage
  することになり、超えれば盤面が checkout を持つ。やり直しも同じ上限で落ちるので、今なら取れている作業まで失う。さらに ignore された
  秘密の file が、WebUI の差分と次の pickup の worker に出る。
- **決定を代用する材料ごとに分けて書く** —— 今回の5件は、どれも1段目にある判定の材料が2段目で欠けた同じ形だった。分けて書けば、
  次の材料もまた見つかるまで残る。
- **linked worktree ごとに別の ref の項目を立てる** —— ref の名前と止まった解放のやり直し(ADR 0506)の読み方が増えるが、変わる判断が無い。
