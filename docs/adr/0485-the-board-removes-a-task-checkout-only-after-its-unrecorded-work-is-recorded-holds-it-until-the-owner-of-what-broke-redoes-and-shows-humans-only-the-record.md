# 盤面は task の checkout を、記録に無い作業を記録に入れてからでなければ消さず、入れられなければ壊れたものの持ち主がやり直すまで持ち、人間には記録と盤面が読んだデータだけを見せる

**Status 追記: 決定1 の「型の無いエラーは名前の場所の側」が決めるのは、段を下げずに checkout を持つことだけで、止まる先ではない —— 後始末の解放で型の無い失敗は落ちた後始末になり、その受理が解放をやり直す([ADR 0433](0433-only-a-typed-resource-failure-stops-a-resource-and-a-board-bug-in-an-unattended-process-goes-where-its-stage-sends-an-unattributable-failure.md) 決定2)。task の checkout を読む・写す段の外で落ちた host の失敗(所属の印の照合、運んだ後の名前の場所の確かめ直し、ref の比較と休止位置への復帰)も落ちた後始末になる —— 門を通った完了の checkout も受理のやり直しまで残り、「観測して消す」はそこで済む(2026-12-28、issue #3944)。**

**Status 追記: 決定1 の2段目(worktree の regular file だけ)は、入れ子の `.git` を持つ dir を除かず、入れ子の worktree の regular file を同じ取り方で取る —— 上限は解放の取り置きと分け合い、入れられなければ決定2 どおり持つ([ADR 0494](0494-a-nested-repo-the-record-cannot-hold-is-an-entry-the-completion-gate-refuses-and-a-release-without-a-gate-keeps-its-worktree.md) 決定3・4、2026-12-12、issue #4574)。**

**Status 追記: 決定1 の1段目(起点の全部を運ぶか取り置く)は、完了の門が拒む entry を持つ作業も取り置く —— worktree が足した gitlink は2段目へ落ちず1段目で取り置く([ADR 0491](0491-a-release-without-a-gate-keeps-work-whose-entries-the-completion-gate-refuses-instead-of-carrying-it-onto-the-task-branch.md) 決定2・4、2026-12-11、issue #4567)。**

**Status 追記: やり直しの鍵(#4501 の規則)の「ref があって event が無ければ event と question だけを足す」で、2段目は1段目が書いた ref も名指す —— 入れ子の worktree の項目は本文から名札を、番号付きの ref は名札を持たず名指す。盤面が持つ出口の question も pickup の下の ref を名指す([ADR 0506](0506-a-kept-work-question-names-every-ref-under-its-pickup-and-a-stopped-release-retry-says-only-what-names-and-board-written-bodies-show.md)、2026-12-16、issue #4728)。**

**Status 追記: 決定1 の2段目は1段目と同じ判定を撃ち、worker の git からしか得られない材料(tracked な file、linked worktree の位置、隠した settings、stub が tracked かどうか)は記録の親で代用する —— ignore は当て続け、記録の親が追う file には効かせない。symlink も取る。盤面が持つ出口(決定2)の一覧と数は regular file のまま([ADR 0509](0509-the-second-stage-of-a-release-runs-the-first-stages-judgment-with-the-recorded-parent-standing-in-for-what-only-the-workers-git-could-tell.md)、2026-12-16、issue #4810)。**

2026-12-10 の grilling(issue #4340、族は #3536・#3057・#3535)で決定した。ADR 0465 決定3 は、残った checkout を開く人間も「sandbox の外の主体」に含め、閉じ方を #4340 に預けた。

背景は次のとおり。盤面は解放で成果を運べないと task の checkout を残し、その在り処(path)を failure question・回答の notice・Quarantine の理由・API で人間に告げていた。拾いたい人間はそこで素の git を撃つ。#4341 の観測8では、worktree に置いた入れ子の repo の `filter.*.clean` が、superproject の素の `git status` で走った。人間の git は harness のような `-c` も付けないので、hook と fsmonitor も加わる。

checkout を残す規則は出口ごとに足されてきた(ADR 0356 決定2・0369 決定5・0393・0417 決定4・0478 決定6・0480 決定3・0481 決定4・0276 決定4)。それを出口ごとに直すと、例外が出口の数だけ増える。この ADR は、すべての出口が最後に通る「checkout を消す」1点に規則を置く。実測の表と、出口ごとの当てはめは #4340 のコメントと spec #4533 に置く。

## 決定

1. **盤面は task の checkout を、そこにある記録に無い作業を記録に入れ終えたときにだけ消す。**
   - 「作業」の定義は今のままである。完了後に書かれたもの(ADR 0359)と read-only の残り物(ADR 0463)は作業ではない。門を通った完了は門が tip を記録に入れ終えているので、checkout に作業は無い —— 解放で何が落ちても(盤面のホストの故障を含む)観測して消す。門の無い型の完了が運ぶ WIP は作業である。
   - 入れ方は、取れる中で最も多くを取る。まず起点の全部(タスクブランチへ運ぶか、ADR 0481 の取り置き)。名前の場所の側以外の原因で取れなければ、worktree の regular file だけを、盤面所有の repo で tree にして取り置く —— worker の `.git` は使わず、ignore を除き、それ以外の理由で除いたもの(入れ子の `.git`・regular file でないもの)は path を記録する。名前の場所の側の原因なら、段を下げずに決定2 へ行く。原因の側は、落ちた step が名前の場所を読み書きしていたかで決める(名前の場所への fetch・名前の場所の一覧・ref の移動・名前の場所の object に当たる検査、それに型の無いエラーは名前の場所の側。worker の repo が読めない・時間上限・上限超過・盤面のホストの故障・旧版の完了の記録の欠けはそれ以外)。
   - 取り置きにも、2段とも取れなかったときにも、経路を問わず取り置きの question(ADR 0481 決定5)を1つ立てる。
   - task の状態(未決着・決着済み・cancel 済み・受験者)、出口(運べない作業・失われたタスクブランチ・旧版の完了・読めない `.git`)、見つけた時(解放・受理・後始末)を問わない。
2. **入れられなければ消さずに持ち、やり直すのは、今壊れているものの持ち主である。**
   - 名前の場所が壊れているなら、その Quarantine の受理がやり直す(今の「解放を負う」、ADR 0369)。
   - それ以外なら、人間が取り置きの question で答える。答えは「捨てる」と「取り置きをやり直す」で、やり直しは同じ上限(ADR 0357)で走る。やり直しが名前の場所の側で落ちれば、答えを拒み、持ったままにする。
   - 受理のやり直しが worker 側の原因で落ちたら、受理は拒まずに通し、人間の答えの側へ移す(ADR 0480 決定1 —— 人間に満たせない条件で拒まない)。
   - 盤面が持つものがある間は、取り置きの question を閉じない。`continue` / `acknowledge` も、question の直接の cancel も受けない。盤面が自分から消すことはしない。人間の答えで消える例外は、面接室の作り直しへの回答である(作り直しで取り置きの ref も消える —— ADR 0481 決定4)。
3. **人間に見せるのは、記録と、盤面が読んだデータだけである。**
   - checkout の在り処は、盤面が自分で書く文と欄のどこにも出さない。question・notice・Quarantine の理由・API の応答・event の表示・管理 MCP がこれにあたる。worker が書いたデータ(transcript)と、盤面のログはこの規則の外である。worker に届く文は今どおり path を持つ。
   - 取り置きは、盤面が名前の場所で計算した差分として読む。盤面が持つ checkout は、盤面が lstat で読んだ file の一覧と中身として読む。どちらも文字列で、git は使わない。
   - 取り置きも、盤面が持つ checkout も、人間の checkout(作業台を含む)には出さない。取り置きは完了の門を通らないので、人間しか書けない path(ADR 0362)が人間の harness の cwd に出るのを、ここで閉じる。門の無い解放の WIP が同じ path をタスクブランチへ運ぶ疑いは #4531 が扱う。

## 退けた案

- **渡すときに注意を添える / 人間の git に `-c` を付けさせる** —— 拾いたい人間は結局 git を撃つ。git の設定面を列挙で塞ぐ防御は、ADR 0465 が退けた形である。
- **出口ごとに残し方を決める**(この grilling で最初に採った形)—— 見直しのたびに、出口と状態の組ごとに例外が増えた。どの出口も「消す」1点を通る。
- **取り置けなければ消す**(この grilling で一度採った)—— タスクブランチが失われた場面では、記録が失ったものの唯一の写しを消す。時間上限は盤面のホストの負荷でも当たる。
- **取り置けなければ、原因を問わず解放を負う**(この grilling で一度採った)—— 名前の場所が壊れていないのに workspace が Quarantine で止まる。時間上限に当たる repo を worker が作れば止め続けられ、やり直しも同じ理由で落ち続ける。
- **worktree の regular file を `.git` 抜きの dir として写して渡す / 取り置きを作業台に出す** —— worker の書いた harness の設定が人間の cwd に出る。
- **持っている checkout の中身を見せない** —— 人間は見ずに捨てるしかなく、「取り置けなければ消す」の先送りになる。

## 帰結

- 受験者の checkout は記録として残さず(ADR 0276 決定4 を改める)、答案は面接室の `task/<受験者 id>` で読む(ADR 0361)。
- 盤面が持つ checkout は、人間が答えるまで disk を占める。数と大きさを人間の面に出す。
- 1回の解放は、取り置きの2段で時間上限(ADR 0357)を2回ぶん使いうる。
- 門を通った完了の盤面のホストの故障は、Quarantine(ADR 0364 決定2)から「観測して消す」に変わる。門の無い型の完了の「読めない」は、観測して消す(ADR 0367 決定3)から取り置きに変わる。
- 「名前の場所での素の git は、取り置きから何も実行しない」は推論である。無害な marker を仕込むテストで確かめる。git だけの性質なので、版上げの門の行ではなく解放の seam のテストにする。
- 取り置きの機構は #4501・#4502 が作る。この ADR の実装は spec #4533 で、それらを待つ。
- #3536・#3057・#3535 は、この ADR で作るものが無くなった。
