# Codex の stream から落ちる実行は、Bash の hook の台帳から Episode の行動行に戻す —— rollout は読まない

2026-12-07 の triage → grilling(issue #4370)で決定。Codex(0.163.0〜0.174.0)は、spawn から 150ms 以内に非0で終わり、出力に sandbox の拒否キーワード(`read-only file system`・`permission denied`・`sandbox` など)を含む実行を sandbox の拒否と判定する。その実行には UI の item が出ないので、stdout(盤面の transcript)からも rollout の `event_msg` からも消える(上流 openai/codex#60470)。model は出力を受け取っているのに、盤面の記録には残らない。消えるのは、封じ込めに当たった書き込みの試みそのものである。実測の表と上流の source の位置は #4370 のコメントに置く。

## 決定

1. **補いは、matcher `Bash` の `PostToolUse` の hook にする。** 落ちる実行でも hook は発火し、コマンドと出力が届く(#4370 の実測)。hook はその入力を、session ごとの **Hook の台帳**に1行ずつ書く。台帳は ADR 0452 の子の操作の台帳とは別のファイルにする。同じファイルに混ぜると、ADR 0452 決定3 の門が知らない行を見て閉じるからである。sandbox から書けない場所に置くことは、ADR 0452 決定5 と同じ。
2. **Codex の行動行は、stdout を正とし、台帳は stdout に無い実行だけを足す。** 両者に共通の鍵は無い(hook の `tool_use_id` と stdout の item id は別物)。そのため、出た順序に沿ってコマンドの文字列の一致で照合する。照合で残った台帳の行は、すべて足す。照合を誤れば同じ実行が2行になりうるが、原文から見分けられる過剰を、後から再構成できない欠落より選ぶ。
3. **足した行は `failed: true` にし、参照は台帳の行を指す。** exit code は hook に届かない。それでも、上流の判定は exit ≠ 0 でしか起きないので、落ちた実行は失敗である。
4. **決定1〜3 の前提を、Codex CLI の版上げの適合試験で照らし直す。** 前提は、落ちる実行でも `PostToolUse` が発火すること、`tool_input.command` が stdout の command の内側と一致すること、上流の判定が exit ≠ 0 に限られること。上流で #60470 が直れば、この補いは外せる。それに気づく場所も、同じ試験に置く(ADR 0452 決定7 と同じ線)。
5. **子の thread の実行は扱わない。** 子の実行は、この欠落とは別に、もともと親の stdout に出ない(ADR 0452)。

## Considered options

- **`--ephemeral` を外して rollout の `response_item` を読む**: model が受け取ったものそのものが残る。しかし、ADR 0134 と ADR 0297 が退けた理由(共有の CODEX_HOME に rollout が溜まる、`"all"` の fork が成功するようになる、exec の出力が変わる)を、この1件のために覆すことになる。code mode では、コマンドがモデルの書いた script の中に入り、出力も script 単位でしか読めない(ADR 0083 追記10)。
- **Bash の行動行を台帳だけから作る**: 照合は要らなくなる。しかし、すべての行で exit code と status が失われ、ADR 0340 の「skill に従ったことは、exit 0 の `command_execution` で判定する」が成り立たなくなる。
- **上流の修正を待つ**: 0.174.0 でも該当コードは変わっていない。待つ間、記録は落ち続ける。
