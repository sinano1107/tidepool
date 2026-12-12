# 門の issue に blocked-by の edge を張らず、`priority:high` の label だけが門の blocker の一覧である

2026-12-12 の grilling(issue #4590)で決定。ADR 0244 決定5 は、門の blocker を label(一覧の filter)と、門の issue への blocked-by の
edge(GitHub 上の残量と「0 になったら開く」の判定)の2つの形で持たせた。edge は label の写しで、写しが4つの問題を生んでいた。
盤面の worker の GitHub の verb は edge を張れない。`verify:production` の確認用の issue は sweep を通らず張り漏れる。照合を置いた
`/triage-sweep` はあまり回っていない。門の issue の blocked-by は閉じたものを含め 98 件で、GitHub の上限 100 に迫っていた。
edge を読む仕組みは sweep と `/triage` の手順のほかに無く、判定は #4463 の画面の残量表示だった。

## 決定

1. **門の blocker は `priority:high` の label だけで表し、門の issue に edge を張らない。** 残量は label の検索
   (`gh issue list --label priority:high --state open`、門の issue 自身を除く)で数える。`high` を付ける・外すときに edge の手順は無い。
2. **今張られている edge は外さず、閉じていくのに任せる。** 外す作業が要らず、残っても誤った意味を持たない。

## 採らなかった案

- **sweep の開始時に label と edge を照合する** —— sweep があまり回らず、照合が働かない。
- **上限に当たったら worker が閉じた edge を外す操作を盤面に足す** —— 上限も閉じた edge を履歴に要らないとみなすのも、この repo の運用で、
  盤面が対応すべき一般的な状況ではない。

## 帰結

- worker は `high` の起票で門の番号を知る必要が無い。ADR 0495 の `blocking` は issue 間の依存のためだけにある。
- ADR 0244 決定5 と ADR 0474 の「#4463 への blocked-by」はこの決定で置き換わる。文書の更新は #4652。
