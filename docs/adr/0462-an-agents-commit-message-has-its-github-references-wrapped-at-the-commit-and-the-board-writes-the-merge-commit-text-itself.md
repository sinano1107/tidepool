# agent の commit message の GitHub の参照は commit の時点で包み、盤面の merge commit の文は盤面が書く

**Status 追記: 決定4 の定型文に、盤面が自分の記録から書く PR の番号と根の issue の番号が入る(issue の無い根では PR の番号だけ)。番号は backtick で包み、閉じるキーワードも agent の書いた文も入れない(2027-01-02、issue #5912)。**

**Status 追記: 帰結の「盤面が閉じる issue は根の issue だけ」に、完了した子孫の issue が加わる([ADR 0528](0528-a-task-waits-for-the-open-dependencies-of-its-issue-read-live-and-the-board-carries-what-it-waited-for-into-its-branch.md) 決定10、2026-12-26、issue #4735)。**

**Status 追記: 決定1 の包みは、盤面が commit message・PR title に埋め込む agent 由来の文(退避コミットの件名の題)にも掛かる。決定3 の第2段は、人間の身元の commit だけを外し、盤面の身元の commit も数える([ADR 0471](0471-agent-text-the-board-embeds-in-a-commit-is-wrapped-and-the-merge-check-counts-the-boards-own-commits.md) 決定1・2、2026-12-08、issue #4379)。**

2026-12-05 の triage → grilling(issue #4266)で決定。盤面は根を `gh pr merge --merge` で着地させ、タスクブランチを書き換えない(ADR 0103 決定2)。
そのため、agent が書いた commit message は、そのまま default branch に入る。実測では、`Closes #N` / `Fixes #N` が盤面の App の merge で関係ない issue を閉じた。
head ではない commit に書いた場合も、PR title が既定の merge commit の本文に入った場合も閉じた。
#4149 で包んだのは盤面が組み立てる PR 本文だけで、この2つの経路は盤面を通らない。閉じた issue が別の未完了 task のものなら、その task は pickup で止まる。
実測の表と変換の比較は #4266 のコメントに置く。

## 決定

1. **参照は書かれる側で止める。** agent が書く commit message・PR title に入った GitHub の参照は、効かない形にしてから GitHub に届ける。
   閉じるキーワードの有無は問わない。範囲は PR 本文と同じ fail-closed の側である(spec #4144 user story 28)。
   参照の定義は PR 本文と1つを共有し、描き方は面ごとに変える。PR 本文は `<code>`、commit message と PR title は backtick で包む。
2. **commit message は、commit を作る時点で書き換えて通す。** 盤面は worker の checkout に `commit-msg` hook を置き、参照を backtick で包ませてから commit を通す。
   拒んで打ち直させることはしない。打ち直しは agent に要らないトークンを使わせるからである。包んだことは agent に知らせる。
   worker への指示文でも「書かない」と伝える。hook は、その取りこぼしを拾う役である。
   hook 自体が失敗したとき(インタプリタが無いなど)は、message を変えずに commit を通す。hook が塞ぐと agent はどの commit も作れなくなるので、守りは決定3 の門に任せる。
3. **hook を通らずに入った参照は、worker が直せるうちに `complete_task` で拒み、直せなくなった分は merge の直前で人間に渡す。**
   `complete_task` が検めるのは、agent が書いた commit のうち、記録済みのタスクブランチにも保護ブランチにも無いもの(worker がまだ書き直せるもの)だけである。
   記録済みの commit を拒むと、worker は抜けられない。盤面は、記録した値から先へ進まない tip を受けないからである。
   そこで、それ以外の経路で残った参照(WIP の退避など)は、盤面が merge を撃つ直前に検める。見つかったら auto-merge は撃たず、その commit を名指して人間の merge question に渡す。
   人間が書いた commit は意図した文なので、どちらの段でも検めない。着地済みの commit は、効き目がもう出ているので検めない。
   「包まれている」は、参照の直前と直後が backtick であることで判定し、hook が出す形と一致させる。
4. **盤面が merge するときは、merge commit の subject と本文を盤面の定型文で渡す。** 中身を repo の設定(PR title / PR 本文)に決めさせない。

## 採らなかった案

- **着地の後で reopen する**:閉じたときの通知は止まらない。App が install されていない repo の issue は戻せない。issue を閉じたり開いたりする書き込み経路も持たない(ADR 0016)。
- **盤面が自分の message の1 commit(squash)で着地させる**:系譜の着地判定と ADR 0401 決定4 の読み方が崩れる。#4269 の merge-base の問題が、盤面自身の着地でも毎回起きる。
- **着地の時点で拒む**:worker がもう居ないので、直すには盤面が履歴を書き換えるしかない(ADR 0103 決定2 に反する)。
- **GitHub の repo 設定「Auto-close issues with merged linked pull requests」で止める**:API が無く、盤面が workspace ごとに状態を確かめられない。
  commit message の経路に効くかも文書に無い。切れば盤面自身の `Closes #N` も止まる。

## 帰結

- 盤面が閉じる issue は、PR 本文の `Closes #N` が指す根の issue だけになる。例外は、決定3 の第2段で残った参照を名指された人間が、それでも merge と答えた場合である。
- 人間が GitHub の画面で merge したときは、決定4 は効かない。それでも決定1〜3 によって、commit message と PR title の参照はすでに包まれている。
- hook が sandbox の中で実行されない場合は、決定2 の hook を置かず、指示文と決定3 の2段になる。実行されるかは実装の受け入れで測る(#4266)。
- 祖先が盤面の外で squash されると、着地済みの commit が保護ブランチから到達できない形で差分に混ざり、決定3 の merge の直前の検査がそれを誤って名指しうる。人間に届くだけで、黙って閉じることはない。直す場所は #4269 である。
