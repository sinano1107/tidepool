# task の checkout のブランチ外の作業は門で名指して拒み、解放では黙って畳まない —— HEAD が tip の子孫であるだけなら履歴ごと運び、他は checkout を残す

2026-12-10 の triage と grilling(issue #3259)で決定。#3252 の実測で、worker が task の checkout の detached HEAD に merge commit を含む
8 commit を積んだまま escalate し、解放はその HEAD の上の tree だけを、タスクブランチの tip を親にした WIP 1つに畳んだ。commit message と
merge の親は名前の場所に届かず、checkout は消え、畳んだことを示す記録は残らなかった。完了の門は同じ状態を「未 commit」と名指して拒んだ。
根は ADR 0356 にある —— worker が task の checkout へ移ったとき、盤面は worker の repo を `task/<id>` の名前だけで読むようになり、旧来の
「HEAD がタスクブランチに無ければ退避を拒む」検査が消えた。以後、完了の門・完了以外の解放・完了後の観測・read-only の残り物の観測・
出題の写しの5箇所が、worktree(HEAD の上)と tip(名前の上)を突き合わせずに1つに読んでいる。HEAD が tip の祖先にあれば、解放の WIP は
tip の作業を巻き戻す。同じ問いは人間の作業台では ADR 0382 決定2 が既に解いている。

## 決定

1. **task の checkout に「ブランチ外の作業」の判定を1つ置き、5箇所はそれを呼ぶ。** 判定の形は ADR 0382 決定2 の作業台の判定に揃え、
   入力は ADR 0356 / ADR 0364 の信頼しない読みの規律で読む。
2. **判定の項目は3つ。** (i) HEAD がタスクブランチに乗っていない(detached・別のブランチ。tip と同じ commit の detached は除く)、
   (ii) `task/<id>` 以外のどの ref(ブランチ・タグ・remote-tracking・notes を問わない)でも tip から辿れない commit を指す ——
   stash はすべての entry を数える、(iii) merge・rebase・cherry-pick・revert が進行中。stash の entry を除き、reflog にしか無い commit は
   数えない。pickup の checkout は `task/<id>` しか持たないので、(ii) に基準は要らず、範囲を絞れば絞った外の作業が黙って抜ける。
   (i) が commit の有無を問わないのは、祖先の HEAD でも WIP が作業を巻き戻すからである。
3. **worker が生きている門 —— 完了の門と出題の門 —— は、当たった項目を直し方とともに名指して拒む。** 「未 commit」と呼ばない。
4. **書き込む type(work・受験者・Interview の root)の完了以外の解放は、(i) だけが当たり HEAD が tip の厳密な子孫のとき、その HEAD を起点に履歴ごと運ぶ。** ADR 0417 決定4 の他の task の
   commit の検査はそのまま掛かる。それ以外が1つでも当たれば、全体を task の失敗にして checkout を残す(ADR 0417 決定4 と同じ行き先)。
   タスクブランチは worker の唯一の可変 ref である(ADR 0064)が、その規律は名前の場所の ref に掛かり、task の checkout の中の detach や
   ブランチは違反ではない —— 運ぶのは盤面である。運んだ後の解放のやり直しは、名前の場所の `task/<id>` が運んだ値なら運び済みと読み、
   拒まず WIP を重ねない。
5. **完了後の観測と read-only の残り物の観測は、4つ目の値 `beyond_branch` で記録する。**
6. **worker に届く文は、commit を task ブランチの上に置くことを言う。** 完了の前の commit の指示と、escalate・前提の破れの宣言の
   「先に commit せよ」に、detached HEAD や別のブランチではなく `task/<id>` の上に、と足す —— escalate には門が掛からないので、
   文が言わなければ決定4 の残す側に落ちて人間の手が要る。
7. **判定の入力が読めなければ、既存の「repo が読めない」と同じに扱う。** 門は拒み、完了以外の解放は task の失敗、観測は `unreadable`。

## 退けた形

- **記録だけ残して今どおり畳む** —— checkout は解放で消えるので、記録した sha はどこからも辿れない。
- **一部だけ運び、残りは checkout に残す** —— retry は名前の場所の `task/<id>` から新しい checkout を作るので、運んだ分と残した分が
  人間から見て2箇所に分かれる。
- **運んだことを event に残す** —— 読み手として挙がるのは後から履歴の形を調べる人間だけで、運んだ履歴そのものがそれに答える。
- **5箇所それぞれに HEAD の検査を足す** —— 同じ前提の写しが5つになり、項目が増えるたびにずれる。
- **ADR 0382 の作業台の判定をそのまま呼ぶ** —— 作業台は人間の repo を自分の git で読む。worker の repo は信頼しない読みでしか読まない。

## 帰結

- ADR 0356 で黙って外れた保証を、拒否から「名指す・運ぶ・残す」に形を変えて戻す。GLOSSARY の slot-release tree rule の旧い一文
  (「ブランチを離れていれば拒否して quarantine」)は書き直した。
- 解放で merge の親が落ちる経路(#3259 の疑い3、#3189 の前提)は無くなる —— 運ぶときは merge commit ごと、運べないときは何も畳まない。
- worker がブランチ外の作業を残して escalate すると、人間は retry の前に残された checkout から拾うことになる。観測された形(tip の上に
  detached で積む)はこの手を要さない。
