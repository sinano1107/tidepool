# Claude は skill の許可リストが閉じるものを deny でなく skill の上書きで閉じ、init 行の面の検査が skill の面も見る

2026-12-15 の grilling(issue #4597、#4707 の実装前の実測で戻った)で決定。ADR 0497 決定7 は「写しを届けた名前は、その spawn で checkout の
元の skill を閉じる」とし、決定5 は同じ名前の同梱の skill も写しを届けた spawn で閉じるとした。Claude での閉じ方は `Skill(<名前>)` の deny
(ADR 0025 決定3)だったが、固定版 2.1.337 では deny が skill の修飾を外した名前でも照合するので、`Skill(x)` は写し `repo:x` も塞ぐ(binary の
照合と実測)。worker は写しを呼んでも拒否され、system prompt で写しを指しても変わらない。試した `Skill(x:*)` も `repo:x` に当たり、元だけを
選ぶ deny の書き方は見つからなかった。集合の外の鍵を持つ元を閉じる deny(ADR 0472 決定2)も、同じ照合で今の解錠の写しを塞いでいる見込みが
高い(binary の読みからで、今の frontmatter の無い写しでは測っていない)。一方、設定の `skillOverrides` の `off`(inline の `--settings` で実測)は、
checkout の skill・command と同梱の skill を一覧から消し、写しには届いた。skill-floor canary の spawn の組み立て(`skillFloorSpawn`、盤面の system prompt と MCP の設定は無い)で per-task の設定 file に
入れても、
同梱の20件すべてを閉じても `Skill` は道具の面に残り、名指しの呼び出しは main の経路で checkout の skill・command(`grp:inner` の形を
含む)・同梱の skill のどれでも、subagent と fork の経路で checkout の skill が、実行前に拒まれた。設定元の値は名前ごとに flag の file が勝つ(haiku で各1回)。CLI 組み込みの command に `off` が効くのは決まった名前の
集合だけである(binary の読み)。Codex では、path 指定の `enabled=false` で元だけが model の一覧から消え、写しは残る(model は呼ばず、一覧の
段階まで)。表は #4597 のコメントに置く。

## 決定

1. **Claude では、skill の許可リストが閉じるものを、すべて spawn の設定の `skillOverrides` の `off` で閉じる。** `Skill(<名前>)` の deny は
   使わない。閉じる集合は、列挙から許可を引いた残りと、集合の外の鍵で withheld になった skill・command(ADR 0472 決定2)、
   写しを届けた名前の同じ名前の元と同梱の skill(ADR 0497 決定5・7 —— これは今まだ閉じていない)。`skills: []` の全部を閉じる flag はそのまま。解錠の列の名前は、元が
   model から呼べるかに依らず、すべて写しとして届ける(ADR 0497 決定1)。閉じる手段を1つにするので、写しの名前だけを deny から外す継ぎ目は
   作らない。Codex は今のまま、閉じた設定(path 指定の `enabled=false`)で起動する。
2. **skill の面は、init 行の面の検査(道具の面・MCP・auto-memory と同じ問い)で、過剰の側だけを確かめる。** init の `skills` に、その spawn で
   許可した集合(写しの呼び名を含む)の外の名前が無く、`off` を当てた名前が `slash_commands` に無いこと(組み込みは除く)。不足の側(許可したのに載らない)は
   封じ込めの崩れではなく届け損ねなので、この検査では止めない(MCP の軸と同じ線引き、ADR 0108)。CLI 組み込みの command(同梱の集合を取る
   中立の cwd の ping の `slash_commands` から、その `skills` を引いたもの)は数えない —— `off` が消せない組み込みの1つの名前で止まらないため
   である。欄が読めなければ成り立って
   いないと数える。崩れたときの止め方は面の検査と同じで、question に答えたときの検査し直しも `off` を載せて撃つ。deny の flag と違い、設定の
   鍵は CLI が落とせば黙って開くので、観測を床にする。Codex は、spawn の前に閉じた設定で列挙し直し、許可の外が開いていれば拒む検査を
   既に持つ —— 写しを届けた名前の許可を写しの path だけにすれば、元が開いたままならこの検査が拒む。
3. **spawn の記録は、閉じたものを許可の側に数えない。** `permitted` = 列挙のうち許可したもの − 閉じたもの + 写しの呼び名。`host`(ADR 0335
   決定3)= 実効の `@host` の集合のうち閉じていないもの。`workspace` は checkout が運ぶ集合のまま。`withheld` は、元の鍵の違反の記録として残す。

## 採らなかった案

- **deny のまま、写しに届かないことを受け入れる** —— `.tidepool/skills/` の起票の skill(#4598)を Claude の worker に届けられない。
- **deny を残し、system prompt で写しを指す** —— deny が写しも塞ぐので、model が写しを呼んでも拒否される(実測)。
- **写しを届けた名前だけを `off` で閉じ、残りは deny のまま** —— 閉じる手段が2つになり、差分から写しの名前を引く継ぎ目と、記録の
  専用の規則が要る。一覧と許可が一致しないので、面の検査にも載らない。
- **同梱の skill を一括で外す設定(`disableBundledSkills`)** —— 写しと名前の重ならない同梱の skill まで閉じる。
- **model が呼べる元には写しを作らず、`skills` の許可のまま開く** —— 呼べる元の開閉が `skills` に依るようになり、スコープ語で許した定義で
  名指した名前が黙って閉じる。防ぐには、スコープ語を pickup で Harness ごとに解決する判定が要る(#4605 に残す)。
