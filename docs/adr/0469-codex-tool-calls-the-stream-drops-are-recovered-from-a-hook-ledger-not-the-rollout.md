# Codex の stream から落ちる呼び出しは、Hook の台帳から Episode の行動行に戻す —— rollout は読まない

2026-12-07 の triage → grilling(issue #4370)で決定。Codex(0.163.0)の `exec --json` の stdout(盤面の transcript)からは、2種類の呼び出しが item ごと落ちる。
- 1つ目は、spawn から 150ms 以内に非0で終わり、出力に sandbox の拒否キーワード(`read-only file system`・`permission denied`・`sandbox` など)を含む Bash の実行。Codex がこれを sandbox の拒否と判定して item を出さない(上流 openai/codex#60470。0.174.0 でも同じコード)。
- 2つ目は、書き込みの前に拒まれた apply_patch。read-only 保証を運ぶ type で、保護された entry に書こうとした場合などに起きる(上流に openai/codex#66106 として報告した)。

どちらも model は結果を受け取っているのに、盤面の記録には残らない。消えるのは、封じ込めに当たった行動そのものである。実測の表と上流の source の位置は #4370 のコメントに置く。

## 決定

1. **補いは、`^(Bash|apply_patch)$` の `PreToolUse` と `PostToolUse` の hook にする。** hook は入力を、worker session ごとの **Hook の台帳**に1行ずつ書く。どちらの落ち方でも `PreToolUse` は発火する。`PostToolUse` は Bash の実行では発火し、拒まれた apply_patch では発火しない(#4370 の実測)。Pre を台帳に書けなければ、その呼び出しを deny する(fail-closed)。ADR 0452 の台帳と同じ線で、記録が欠けたまま仕事を続けさせない Transcript の規則にも合う。Post は deny できないが、書けなかった呼び出しは決定3 の照合で stdout の側が拾う。
2. **Hook の台帳は、記録の dir の transcript の隣に、transcript と同じ鍵で置く。** 起動時の復旧を含め、投影の読み手は記録の dir だけで揃う。記録の dir は worker の sandbox から見えない。ADR 0452 の子の操作の台帳とは別のファイルにする。同じファイルに混ぜると、ADR 0452 決定3 の門が知らない行を見て閉じるからである。
3. **Codex の行動行は stdout を正とし、台帳の呼び出しは、stdout に対応の無いものだけを足す。** 照合の規則は、すべての呼び出しに同じ1つを使う。Bash は `command_execution` と、コマンドの文字列で照合する。apply_patch は `file_change` と、パッチの見出しのパスの集合で照合する。台帳と stdout に共通の鍵は無いので、文字列とパスの一致を優先し、出た順序に沿って結ぶ。照合で残った呼び出しは、すべて足す。Pre だけの呼び出しを照合せずに足す規則にすると、hook が Post を書けなかったとき、stdout では成功している呼び出しに失敗の行が2重に付く。照合を誤れば同じ呼び出しが2行になりうるが、原文から見分けられる過剰を、後から再構成できない欠落より選ぶ。
4. **足した行は `failed: true` にし、参照は台帳の行を指す。** exit code は hook に届かない。それでも、Post の無い呼び出しは終わりを観測していない(拒まれた apply_patch、session の終わりに殺されたコマンド)。Post があるのに stdout に無い Bash の実行は、上流の判定が exit ≠ 0 でしか起きないので失敗である。
5. **決定1〜4 の前提を、Codex CLI の版上げの適合試験で照らし直す。** 前提は、2種類の落ち方が続いていること、そのそれぞれで hook がどう発火するか、`tool_input.command` が stdout の command の内側と一致すること。上流で直れば、この補いは外せる。それに気づく場所も、同じ試験に置く(ADR 0452 決定7 と同じ線)。
6. **子の thread の呼び出しは足さない。** Codex の subagent の中の行動は行動列に入らない(ADR 0083 追記10)。台帳に子の行が入っても、行動行にはしない。

## 帰結

- ADR 0083 追記10(Codex の行動列は stdout の `item.completed` から作る)に Status 追記。

## Considered options

- **`--ephemeral` を外して rollout の `response_item` を読む**: model が受け取ったものそのものが残る。しかし、ADR 0134 と ADR 0297 が退けた理由(共有の CODEX_HOME に rollout が溜まる、`"all"` の fork が成功するようになる、exec の出力が変わる)を、この1件のために覆すことになる。code mode では、コマンドがモデルの書いた script の中に入り、出力も script 単位でしか読めない(ADR 0083 追記10)。
- **`PostToolUse` の Bash だけにする**(この ADR の最初の形): 拒まれた apply_patch を拾えない。
- **Bash の行動行を台帳だけから作る**: 照合は要らなくなる。しかし、すべての行で exit code と status が失われ、ADR 0340 の「skill に従ったことは、exit 0 の `command_execution` で判定する」が成り立たなくなる。
- **上流の修正を待つ**: 待つ間、記録は落ち続ける。
