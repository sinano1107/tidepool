# 盤面は spawn ごとに届けるものを、Harness が読み直す共有の置き場の開け閉めで分けず、Codex には spawn ごとの HOME を渡す

**Status 追記: 決定2 の「worker には読みだけを開ける」は、写しの root(`<HOME>/.agents/skills`)だけを開けると読む。`HOME` そのものは開けず、worker に書かせない —— Codex の shell snapshot は `HOME` の rc を sandbox の外で実行する。worker のコマンドには別の `HOME`(`<task temp>/home`)を渡す([ADR 0518](0518-codex-worker-commands-get-a-writable-home-in-the-task-temp-and-the-harness-home-stays-unwritable.md) 決定1・2・4、2026-12-21、issue #4911)。**

**Status 追記: 決定2 の「task temp の兄弟の session の dir として作る」は改めた。`HOME` は `/tmp` の外の盤面の家の置き場に作る。Linux では `:slash_tmp` の deny の下で、`/tmp` に置いた読みの行が sandbox に現れなかった** ([ADR 0512](0512-the-codex-per-spawn-home-lives-in-the-board-home-outside-tmp.md)、2026-12-17、issue #4710)。

2026-12-17 の grilling(issue #4597、#4710 の実装前の調査で戻った)で決定。#4710 は、Codex の写しを盤面の
`CODEX_HOME/skills/<spawn-id>/` に置き、名指さない spawn では他の spawn の写しの path を `skills.config` の deny で閉じる設計だった。
固定版の Codex 0.174.0 は、session の途中で user scope の root(`CODEX_HOME/skills`、`$HOME/.agents/skills`)を探し直し、subagent の
turn のたびに一覧を作り直す。一方 deny は spawn の時点で path に完全一致で決まる。そのため、走っている spawn の subagent に、後から
置かれた他の spawn の写しが開く。直列化しても、名前で閉じても、spawn の後に足された名前は塞げない。監視を止める設定も無い(0.178.0 でも
同じ)。Claude は写しを spawn ごとの `--plugin-dir` に置いていたので、この形にならなかった。ソース・実測・置き場の比較は #4597 のコメントに置く。

一覧に載るだけでも封じ込めの崩れと数える。spawn 前の検査(Codex の `skills/list`、Claude の init 行)はどれも一覧を基準にしているからである。
不変条件は「spawn の後に、許可の外の skill が一覧に開かない」。

## 決定

1. **盤面が spawn ごとに届けるもの(解錠の列の写しなど)を、Harness が複数の spawn で共有し session の途中で読み直す置き場に置き、
   spawn の時点の規則で開け閉めして spawn ごとに分けることはしない。** spawn ごとの置き場に置くか、届けないかのどちらかにする。
   今の実例は、Claude の `--plugin-dir` と、決定2の Codex の `HOME` である。spawn ごとの置き場を持てない Harness に、写しの代わりに
   何をするか(届けずに記録して走らせるか、組を止めるか)は決めていない。その Harness を足すときに決める。
2. **Codex の写しは、盤面が spawn ごとに作る `HOME` の下の `.agents/skills/<名前>/` に置く。その `HOME` は、写しの有無に関わらず、
   すべての Codex の起動(worker・preflight・probe)に渡す。** `HOME` は、Claude の plugin の dir と同じく task temp の兄弟の
   session の dir として作り、worker には読みだけを開ける。spawn 前の検査は、写しを置き終えたその `HOME` で走らせる。盤面の `HOME` を
   worker に写すのは Claude の credentials のためで(ADR 0354 決定1)、Codex には写す理由が無い(ADR 0358 決定1)。そのため ADR 0460 決定3 の
   「`HOME` そのものは付け替えない」は、Codex の起動では改める(道具が `$HOME` の下に書く先を task temp へ向ける土台はそのまま)。どの起動にも渡すのは、
   検査と worker が同じ root を読むため(ADR 0259 決定3、ADR 0147 決定3)で、盤面の利用者の `~/.agents/skills` もどの Codex の起動からも見えなくなる
   (今も user scope の skill は許可していない)。

## 採らなかった案

- **spawn ごとの plugin(`CODEX_HOME/plugins/cache/<spawn-id>/repo/…` を `-c` でその spawn だけ有効にする)** —— plugin の root は監視
  されず、分離もできた。しかし既定で閉じている feature `plugins` を開ける必要がある(ADR 0135)。開けると、ログインしたアカウントの remote
  plugin の skill が worker の一覧に入り、spawn 前の `skills/list` には映らない。plugin 関係の通信も増える。
- **共有の root のまま、直列化や名前の規則で閉じる** —— spawn の後に足された名前の写しが開く。

## 範囲の外

置き場では塞げない残り(共有の `CODEX_HOME/skills`・`/etc/codex/skills` への後からの追加、worker 自身が checkout の
`.agents/skills`・`.codex/skills` に書いた skill)は #4812 で扱う。
