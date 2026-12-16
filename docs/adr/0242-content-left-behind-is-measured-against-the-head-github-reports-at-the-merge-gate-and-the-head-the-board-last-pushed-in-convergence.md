# 積み残しは、merge の門では GitHub が報告した head と、収束では盤面が最後に push した head と比べる

**Status 追記: 決定2 の収束の比較(盤面が最後に push した head)は履歴で読み、決定1 の merge の門の比較(GitHub が報告した head)は内容で読む —— 比べる相手を誰が書くかで読み方が決まる([ADR 0507](0507-arrival-is-read-by-history-between-board-written-values-and-by-content-against-values-written-outside-the-board.md)、2026-12-16、issue #4762)。**

**Status 追記: 決定2 の「GitHub も写しも読まない」は、積み残しの比較についてだけ残る —— 収束は push すると決めた後・push の前に GitHub の head(PR が無ければ origin のブランチの head)を読み、PR が無いか未記録のときの「最後に push した head」は写しから読む。決定3 の fail-closed は積み残しと読む側で、head が読めないときに push を撃たないのは別の決定である。決定4 の条件「最後に push した head には全部載っているのに」は未 push の修理が重なった場面へ広がり、末文の「両方の head に無ければ…キューに残す」は、head が最後に push した head を祖先に持たない(書き換え・巻き戻し)場面では偽になる —— 収束が push せず、キューを外して推奨 hold の merge question を立てる([ADR 0376](0376-convergence-reads-the-github-head-before-it-pushes-the-board-never-merges-outside-commits-itself-and-on-a-remote-backed-workspace-human-only-paths-enter-through-origin.md) 決定1〜3・7、2026-11-15、issue #3178)。**

**Status 追記: 決定4 の「盤面には運ぶ手が無い」と直す手段2つは置き換わる —— 落ちた内容は人間が作業台で merge を commit し(戻すか、GitHub の head の tree を採って捨てるか)、`merge` の回答が取り込んで盤面が origin へ push する。下の追記の「workspace の Quarantine を1枚経る —— 文面はそれを告げる」と `git reset --hard origin/task/<id>` の手順は無くなる。「キューを外して推奨 hold の merge question に倒す」は変わらない([ADR 0371](0371-a-human-writes-in-a-workbench-the-board-opens-and-the-board-takes-its-tip-in-through-the-answers-that-already-exist.md) 決定3・10・11、2026-11-15、issue #3178)。**

**Status 追記: 決定1 の「GitHub が報告した PR の head と比べる」のうち、GitHub の head そのものはローカルの ref ではないので着地の比較の対象でなく、比べる相手のローカルのブランチの読みは、同じ同期区間の頭で全 ref を基準と比べた後に読む。決定4 の文面に従った手の書き込みは名前の場所の ref を動かすので、回答し直しはこの比較に当たり、workspace の Quarantine を1枚経る —— 文面はそれを告げる。「捨てる」手順(`git reset --hard origin/task/<id>`)は、名前の場所の HEAD が保護ブランチに居る今はローカルの保護ブランチを動かすので、文面を直すときに手順ごと直す([ADR 0370](0370-landing-compares-every-ref-of-the-named-place-against-the-baseline-before-it-carries-or-records-and-the-acceptance-hole-goes-to-the-door-design.md) 決定1・7、2026-11-12、issue #3151)。**

**Status: 決定1 はローカル着地の merge 回答にも及ぶ(ADR 0289)—— 比べる head は着地の面が merge する head で、ローカルではローカルのタスクブランチ**

2026-10-13 の grilling(issue #1837、発端は #1766 の grilling)で決定。ADR 0239 決定1 は candidate を「merge される
head」とし、実装はそれを盤面の手元の remote-tracking ref(写し)で読んでいた。写しは盤面自身の push と同じ checkout の
fetch でしか動かないので、別の clone からの force-push(#1831)や refspec を絞った checkout(#1778)のたびに判定を誤る。
一方、merge を固定する head は GitHub から読んでいる。比べる相手と固定する相手が別物であることが根である。読む場所の
一覧と git の実測は #1837 に置く。

## 決定

1. **merge の門(無人 merge の tick・人間の merge 回答)は、GitHub が報告した PR の head と比べる。** CI を読む1回の
   読み取り(ADR 0231 決定1)が返す head を candidate に置き、その commit が手元に無ければ sha で fetch する。読む・
   比べる・固定するが1つの sha になる。人間の merge 回答は head を先に読み、同じ head で積み残し・CI・merge を通す。
2. **収束(push の判定と push 後の読み直し、ADR 0241 決定7)は、盤面が最後に push した head と比べる。** 収束が
   答えるのは「盤面はこの内容をもう押したか」であり、その一次の綴りは盤面自身の記録(`pr_opened` / `pr_branch_pushed`)
   である。GitHub も写しも読まない。
3. **「ブランチが無い」は、無いと確かめられたときだけである。** それ以外の git の失敗、head の fetch の失敗、PR が
   読めないことは、どれも「比べられない = 積み残し」(fail-closed)。
4. **盤面の外の push が内容を落とした head は、キューを外して推奨 hold の merge question に倒す。** 最後に push した
   head には全部載っているのに GitHub の head に無いとき、盤面には運ぶ手が無い。question は届いていない子孫のブランチを
   名指しし、直す手段を2つ書く(内容をブランチに戻す / 捨てるなら workspace のタスクブランチを GitHub の head に
   合わせてから `merge -s ours` を記録して push する)。ADR 0239 帰結の手段をそのまま使わないのは、ここでは修理が
   すでに merge back 済みで、`merge -s ours` が何も記録しないからである —— push は non-fast-forward で拒まれるか、
   origin が祖先へ巻き戻されていれば fast-forward で修理を戻す(#1868 の実測)。「merge」の回答は積み残しが残る間は拒まれたまま(CI 赤と同じ形)で、拒否文は「盤面がまだ運んでいる」でなく
   外の push の事実を言う。両方の head に無ければ盤面がまだ運んでいるので、キューに残す(ADR 0231 決定3 のまま)。

## Considered options

- **refspec を明示して写しを fetch し直し、GitHub の head と一致するときだけ比べる** — fetch と読みの間に head が動く
  窓が残り、写しという ref を1本余計に書く(ADR 0064 の再基準化も要る)。sha の fetch は `refs/` に何も書かない。
- **写しのまま更新の契機を足す** — 契機を足すたびに別の issue が出る、今の形そのもの。
- **merge の門でも盤面が最後に push した head と比べる**(#1778 の triage 案) — 記録した head は修理を持っているので、
  外の force-push が修理を落とした head を「積み残し無し」と読む(#1831 を塞がない)。
- **外の push が落とした head を失敗 question に倒す** — retry は収束を走らせるが、収束は「push 済み」と答えて何も
  変えず、question だけ閉じる。

## 帰結

- 盤面自身が push した head は手元にあるので、通常の tick で fetch は走らない。走るのは盤面の外の push のときだけ。
- 積み残しを読む場所は4つ(tick・merge 回答・収束の push 判定・push 後)で、測り方は2つになる。CONTEXT.md「積み残し」
  をそのように改め、ADR 0239 決定1 と ADR 0231 決定3 に Status を追記した。
