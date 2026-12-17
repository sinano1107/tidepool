# Codex の spawn ごとの HOME は `/tmp` の外の盤面の家に作る

2026-12-17、#4710 の Lima の受け入れで決定。ADR 0510 決定2 は、Codex の spawn ごとの `HOME` を「Claude の plugin の dir と同じく task temp の兄弟の
session の dir として作り、worker には読みだけを開ける」とした。Linux では `tmpdir()` が `/tmp` で、盤面の permission profile は `:slash_tmp` を
deny する。固定版の Codex 0.174.0 の sandbox では、その下に置いた `read` の行が現れず、worker は写しを `cat` できなかった(`write` の行と、
`/tmp` の外の `read` の行は現れる)。盤面の検査(`skills/list` は sandbox の外で読む)はどれも成り立つと答え、worker だけが写しを読めなかった。
実測は #4597 のコメントに置く。task temp の兄弟であることと、worker に読みだけを開けることは、この profile の下では両立しない。

## 決定

1. **Codex の spawn ごとの `HOME` は、盤面の家の中の盤面所有の置き場(`codex-homes`)に作る。** task temp の兄弟ではなくなる。worker には
   今のとおり読みだけを開ける(ADR 0510 決定2 の残りはそのまま)。置き場は `CODEX_HOME` の下に置かない。`CODEX_HOME` の root は login を持ち、
   `CODEX_HOME/skills` は skill の root だからである。
2. **回収は今の task ごとの仕組みをそのまま使う。** session を閉じるときに消し、recovery の task の接頭辞の掃除がこの置き場も見る。
   盤面の起動時の掃除は足さない。
3. **worker に読みだけを開けた置き場が sandbox の中で読めることを、model を呼ばない preflight の canary で確かめる。** 盤面の検査が成り立つ
   と答えたまま worker が写しを読めない形は、この canary で落とす。

## 採らなかった案

- **task temp の下に置き、`.agents/skills` だけを読みにする** —— worker が書ける root の下になる。親を付け替えて、別の skill の root を
  差し込める見込みがある。
- **`:slash_tmp` の deny を外す** —— 閉じた `/tmp` を開ける。
