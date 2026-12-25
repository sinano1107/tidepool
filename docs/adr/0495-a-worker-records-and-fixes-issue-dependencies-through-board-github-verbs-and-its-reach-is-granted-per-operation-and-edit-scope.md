# worker は盤面の GitHub の verb で issue の依存を張り・直し、届く範囲は操作と編集の段で与える

**Status 追記: 帰結の「tidepool では、未評価の発見は依存を本文に書き、`blocking` は評価済みの issue に張る」をやめる —— 依存は評価の状態に依らず native に張る。本文の依存を盤面は読まない([ADR 0528](0528-a-task-waits-for-the-open-dependencies-of-its-issue-read-live-and-the-board-carries-what-it-waited-for-into-its-branch.md) 決定9、2026-12-26、issue #4667)。**

**Status 追記: 帰結の「盤面は blocked-by を読まない」は改まった —— 盤面は pickup のたびに読み、待つ相手が開いている task を始めない([ADR 0528](0528-a-task-waits-for-the-open-dependencies-of-its-issue-read-live-and-the-board-carries-what-it-waited-for-into-its-branch.md)、2026-12-26、issue #4735)。**

2026-12-12 の triage と grilling(issue #4590、#4526 の派生)で決定。ADR 0450 決定4・5、ADR 0327 決定3 の review の既定、ADR 0451 決定2・5 の書き手の判定を改める。タスク間の依存は GitHub の native blocked-by で表すと決まっているのに、
worker の GitHub の verb(ADR 0450)には edge を張る口が無かった。repo の triage の手順で救う案(依存は本文に書かせ triage が張る)は
その repo だけの特殊解なので、盤面の機能として決める。門の issue への edge は ADR 0496 でやめた。
実測(verb の定義・信頼の判定・`gh` の欄)は #4590 のコメントに置く。

## 決定

1. **`gh_issue_create` に `blocked_by` / `blocking`(issue 番号)を足し、`gh_issue_edit` を新しく置き、`gh_issue_comment` に省略できる
   `comment_id` を足す。** 形は `gh issue create` / `gh issue edit` / `gh issue comment --edit-last` を写し、宛先は workspace の宣言 `repo`
   に固定する。作る時に設定できるもの(タイトル・本文・label・edge・コメント)は直せる。状態・assignee のように作る時に設定できないものは持たない。
2. **権限の単位は verb でなく操作である。** agent 定義は `github_operations` に操作の名前を列挙する(`github_verbs` を改名し、互換の表記は
   持たない)。操作は `issue_list` / `issue_view` / `issue_create` / `issue_comment` / `dependency_add` / `issue_edit` / `comment_edit` /
   `dependency_remove`。要求していない操作は欄として面に出さず、渡されれば床で拒む。要求した段が上限を超えるときは、上限の中で届く
   最も上の段まで開き、削った段は伏せた事実として残す —— 丸ごと伏せると、許された範囲の修正まで失う。verb の欄と説明文は、その session に開いた操作と段から作る。
3. **直す操作は編集の段 `:session` < `:task` < `:agent` < `:any` で要求し、上の段は下を含む。** 「書いたもの」はその欄の最後の書き手が段の中に
   いるときだけで、人間や他の者が後から変えたもの(triage が付け替えた label を含む)は `:any` が要る。edge は張った書き手で数える。
4. **外向きの上限の分類は `read` < `external_append` < `external_write` < `workspace_or_host_write` にする。** 軸は「他の書き手が書いたものに
   触れるか」—— 盤面が書き手を知らない代理 MCP の tool にも当てはまる軸で、`:any` の編集は `external_write`、それ以外の書き込みは
   `external_append`。代理 MCP の tool は、足すだけなら人間が `external_append` に分類でき、既存の分類は変えない。
5. **review の役の上限は、GitHub の操作で `external_append`(コードの定数)、代理 MCP で既定 `external_append`・最大 `external_write`。**
   review は起票・コメント・自分の修正・`dependency_add` ができる —— 根本的な発見で、並行して進みかけた依存の仕事を止められるのは望ましい。
   他の書き手の文を書き換えるのは判定する役の仕事の外。
6. **issue はできたのに edge だけ張れなかったときは、起票の成功として返し、張れなかった edge と理由を応答と記録に残す。** 拒否で返すと worker が
   起票し直して重複を作る。edge は呼び出しの行に紐づく1本ずつの行で残し、相手の issue からそこに edge を張った task を引ける —— edge には
   本文が無く、帰属の段落の代わりはこの記録が持つ。本文やコメントを直したときは、直した agent と task の名で帰属の段落を付け直す。
7. **worker の編集は盤面の記録で ADR 0451 の判定に入り、扉の文は `:any` でも直せない。** worker の編集も扉の投稿も同じ App の身元なので、
   「最後の編集者が投稿者と同じ」では扉の文を書き換えた worker の文が人間の文として信頼されてしまう。記録に合う編集は worker の文として読み、
   見出しは直した agent を名指す(床)。扉の文は人間が盤面に託した言葉で、異論はコメントで書く(面)。

## 採らなかった案

- **依存は本文に書かせ、評価の時点で triage が張る** —— triage を回さない workspace では edge にならない。tidepool の使い方としては残す(帰結)。
- **起票した後に edge を変える verb を作らない** —— 作れるのに直せないと、張り間違いが人間に外されるまで残る。
- **`gh_issue_create` が届く agent には名指し無しで `gh_issue_edit` を出す** —— 起票はさせたいが整理はさせたくない agent を表せない。
- **「自分」を盤面の worker 全体にする** —— kani の起票を same が書き換えられ、それは他の者が書いたものに触れる権限である。
- **修復できるかで分類を分ける** —— この決定の操作はどれも修復できる。代理 MCP を含む2次元の分類の問題として別に扱う(#4656)。

## 帰結

- 盤面は blocked-by を読まないので、worker の edge が止めるのは人間の pick と sweep の queue だけで、盤面の task は止まらない(#4735、#4624 から分割)。
- tidepool では、未評価の発見に `blocked_by` を張ると sweep の queue から消えるので、worker は依存を本文に書き、`blocking` は評価済みの
  issue に張る。起票の skill にこの使い方を書くのは #4667。
- 改名した欄を盤面が先に読むと、registry を直すまで kani と same が止まる。registry の変更は盤面の配備と同じ窓で行う。
- 一覧は #4081 が作るものに edge と編集を足す。GitHub App の権限で dependencies API と他人のコメントの編集が通るかは、実装の最初に測る。
