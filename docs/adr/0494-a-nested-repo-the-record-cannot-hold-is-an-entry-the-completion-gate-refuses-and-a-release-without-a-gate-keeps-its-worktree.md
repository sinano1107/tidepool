# 記録が持てない入れ子の repo は完了の門が拒む entry に数え、門の無い解放では入れ子の worktree を取り置く

**Status 追記: 決定3 の入れ子の worktree の項目は symlink も取る(「regular file」を改める)。2段目では、checkout の `.git/worktrees/<name>` を指す gitfile の dir を linked worktree と判じて入れ子の repo に数えず、その中は linked worktree の規則で取る([ADR 0509](0509-the-second-stage-of-a-release-runs-the-first-stages-judgment-with-the-recorded-parent-standing-in-for-what-only-the-workers-git-could-tell.md)、2026-12-16、issue #4810)。**

**Status 追記: 射程の境界の「base の gitlink」は、worktree ごとに記録がその worktree について持つ tree の gitlink で、記録が持たない worktree は base を持たない。門の検出・取り置き・隠れた `.gitignore` の検査は、gitlink の位置の扱いも含めて1つの関数を、書き手が判じた同じ worktree と base で呼ぶ([ADR 0511](0511-a-judgment-comparing-the-checkout-with-the-record-is-one-function-called-by-writer-and-reader-with-the-same-worktrees-and-bases.md) 決定1・2、2026-12-17、issue #4823)。1段目と2段目の取り置きが並ぶ記録では、段ごとの base の gitlink の積(ADR 0511 決定3、2026-12-18、issue #4834)。**

2026-12-12 の triage と grilling(issue #4574。#3815・#3175 を畳んだ)で決めた。

盤面は task の checkout を1つの見え方で読み、その見え方は入れ子の repo を除いていた(ADR 0365 決定3)。そのため、入れ子の repo の中身は commit 済みでも未 commit でも、完了の門を通り、門の無い解放の WIP にも入らず、checkout と一緒に消えた。何が消えたかを名指す記録も残らなかった。実測では、untracked の入れ子の repo を置いたまま `complete_task` を呼ぶと task は `done` になり、どの event も path を名指さなかった。tracked な path を入れ子にした形では、見え方は中を普通の file として読み通し(#3815)、file を入れ子にした形では入れ子の HEAD を読んでいた(#3175)。

ADR 0365 決定3 は「中身を観測するには入れ子の repo で git を撃つか、worker の object を借りるしかない」とした。これは入れ子の履歴には当てはまるが、入れ子の worktree の regular file には当てはまらない。盤面所有の repo で入れ子の dir を worktree として stage すれば、入れ子の `.git` も config も読まずに tree にできる(ADR 0367 と同じ口)。実測の表と `file:line` は #4574 のコメントに置く。

## 決定

1. **ignore されておらず、base の tree の gitlink にも当たらない入れ子の repo は、完了の門が拒む entry の4つ目の軸である**(ADR 0491 決定1 の3つに並ぶ)。tracked な path を入れ子にした形も含む。盤面はその path で入れ子の repo の git を開かない。checkout 自身の repo の linked worktree で、実体が checkout の中にあるものは数えない —— ブランチ外の作業(ADR 0481)が扱う。
2. **完了の門と出題の写しは path を名指して拒む。** 直し方は2つだけ示す。「残したいなら、その dir の `.git` を消し、中身を普通の file として commit する」と「要らないなら消す。使い捨ての repo は task temp に置く(session の終わりに消え、記録には残らない)」。checkout の外へ移す手と ignore で隠す手は示さない。作業台の取り込みには掛けない(ADR 0491 決定3 と同じく起点が違う)。
3. **門の無い解放は `task/<id>` を動かさず、作業を丸ごと取り置き(ADR 0491 決定2)、入れ子の repo ごとに、その worktree の regular file を履歴の無い最後の状態として同じ取り置きに入れる。** worker の commit と WIP だけを `task/<id>` へ運び、入れ子の worktree だけを取り置く形は、1つの作業がブランチと取り置きに分かれる(ADR 0481・0491 が退けた形)ので採らない。取り置きのブランチ外の作業とも門が拒む entry とも別の項目として、event・取り置きの question・次の pickup の worker への注入で path を名指す。入れ子の履歴は運ばない。ignore は、親の規則のうちその path に届くものと入れ子自身の規則の両方を効かせる。入れ子の中の入れ子も同じ取り方で取る。ADR 0485 決定1 の2段目(worktree の regular file だけ)も、入れ子の dir を除かず同じ取り方で取る。
4. **入れ子の stage は、それを含む取り置きの段(ADR 0485 決定1 の1段目か2段目)と同じ1つの時間上限と大きさの上限を分け合う**(ADR 0357)。入れ子の数で上限は増えない。入れられなければ、ADR 0485 決定2 どおり盤面が checkout を持つ。

## 退けた形

- **名指すだけで消す** —— ADR 0485 決定1「記録に入れてからでなければ消さない」に反し、中身は人間が見る前に消える。
- **門の時点で中の regular file を task branch に運ぶ** —— worker が別の repo として作った意図を盤面が普通の dir に書き換え、参照用に clone した repo も task branch に載る。門では worker が自分で直せる。
- **門の無い解放で checkout を持ち、人間の「捨てる」を待つ**(この grilling で一度採った)—— 記録には何も入らず、やり直しても同じ理由で持つだけになり、次の worker は中身を受け取れない。
- **commit した ignore の下の入れ子の repo も拒む・名指す** —— ignore の行は task の差分に残り review で読める。git 依存を入れた `node_modules` が完了のたびに並ぶ。
- **入れ子の stage ごとに上限を数える** —— worker が入れ子の repo の数で解放の時間と大きさを増やせる。

## 射程の境界

- populated な submodule(base の gitlink)の中の作業は、これまでどおり黙って失われる。中の編集は入れ子の repo で git を撃たないと観測できない(ADR 0356 決定3)。populate されていれば持つ、に揃えると、submodule のある repo で build のために populate した task が解放のたびに人間を待つ。
- 未 commit の `.gitignore` が自分を ignore して作業を隠す穴は、入れ子の repo に限らないので #4643 が扱う。

## 帰結

- ADR 0365 決定3 の「入れ子の repo の中身は記録の外で運ばれない」は、入れ子の履歴と populated な submodule に絞られる。
- checkout に入れ子の repo(参照用の clone を含む)を置いたまま門の無い解放に入った task は、`task/<id>` が進まず、取り置きの question で人間の答えを待つ。worker への指示に前もって「作るな」とは書かない —— まれな形で、門の拒否の文が path と直し方を名指す。
- 実装は3つ。検出と門・出題の写しでの拒否が先で、門の無い解放の1段目の取り置きはその後に入れられる(取り置けなければ今の「task の失敗として checkout を残す」に入り、ADR 0485 の実装で「盤面が持つ」に変わる)。2段目の分だけ、2段目を作る #4535 の後に置く。
