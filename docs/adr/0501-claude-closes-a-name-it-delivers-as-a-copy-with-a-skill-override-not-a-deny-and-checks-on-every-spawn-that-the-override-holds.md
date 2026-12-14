# Claude は写しを届けた名前を deny でなく skill の上書きで閉じ、上書きが効いていることを spawn ごとに確かめる

2026-12-15 の grilling(issue #4597、#4707 の実装前の実測で戻った)で決定。ADR 0497 決定7 は「写しを届けた名前は、その spawn で checkout の
元の skill を閉じる」とし、決定5 は同じ名前の同梱の skill も写しを届けた spawn で閉じるとした。Claude での閉じ方は `Skill(<名前>)` の deny
だったが、固定版 2.1.337 では deny が skill の修飾を外した名前でも照合するので、`Skill(x)` は写し `repo:x` も塞ぐ(binary の照合と実測)。
worker は写しを呼んでも拒否され、system prompt で写しを指しても変わらない。試した `Skill(x:*)` も `repo:x` に当たり、元だけを選ぶ deny の
書き方は見つからなかった。集合の外の鍵を持つ元を閉じる deny(ADR 0472 決定2)も、同じ照合で今の解錠の写しを塞いでいる見込みが高い
(binary の読みからで、今の frontmatter の無い写しでは測っていない)。一方、設定の `skillOverrides` の `off`(inline の `--settings` で実測)は、
checkout の skill・command と同梱の skill を一覧から消し、写しには届いた。名指しの呼び出しを実行前に拒むことは checkout の skill と command で、
checkout の設定の `on` で覆らないことは checkout の skill で確かめた(haiku で各1回)。Codex では、path 指定の `enabled=false` で元だけが
model の一覧から消え、写しは残る(model は呼ばず、一覧の段階まで)。表は #4597 のコメントに置く。

## 決定

1. **Claude では、写しを届けた名前を、spawn の設定の `skillOverrides` の `off` で閉じる。** 閉じるのは、出所を問わずその名前の skill と
   command(checkout の skill・command、同梱の skill)。その名前には、どの理由でも `Skill(<名前>)` の deny を置かない —— 許可リストの差分でも、集合の外の鍵の withheld
   (ADR 0472 決定2)でも。ADR 0497 決定5・7 の「閉じる」は中身を変えず、Claude での手段だけを替える。解錠の列の名前は、元が model から
   呼べるかに依らず、すべて写しとして届ける(ADR 0497 決定1 のまま)。
2. **上書きが効いていることを、spawn のたびに worker の init 行で確かめる。** 閉じた名前が init の `skills` にも `slash_commands` にも無いこと。ただし CLI 組み込みの
   command(`skills` に載らず、model が Skill で呼ぶ相手でない)が同じ名前で `slash_commands` に残るのは、ずれに数えない —— `off` が
   消せる組み込みは決まった集合だけで、消せない1つの名前で Claude 全体を止めることになる。
   道具の面を報告する init 行でこの2つの欄が読めなければ、成り立っていないと数える。崩れていれば session を回収し、Claude の Harness の
   封じ込めだけを Quarantine にする(Codex は流れ続ける —— 床が崩れたのは Claude の設定の鍵である)。deny の flag と違い、設定の鍵は CLI が
   落とせば黙って開くからである。question に答えたときの検査し直しも、`off` を載せて撃ち、効いていることを確かめる。Codex は、spawn の前に閉じた設定で skill を
   列挙し直し、許可の外が開いていれば spawn を拒む検査を既に持つので、足さない —— 写しを届けた名前の許可を写しの path だけに
   すれば、元が開いたままならこの検査が拒む。
3. **spawn の記録は、上書きで閉じた名前を許可の側に数えない。** 閉じた元と同梱の skill は `permitted` と `host`(ADR 0335 決定3)から外し、
   写しの呼び名 `repo:<名前>` を `permitted` に載せる。

## 採らなかった案

- **deny のまま、写しに届かないことを受け入れる** —— `.tidepool/skills/` の起票の skill(#4598)を Claude の worker に届けられない。
- **deny を残し、system prompt で写しを指す** —— deny が写しも塞ぐので、model が写しを呼んでも拒否される(実測)。
- **同梱の skill を一括で外す設定(`disableBundledSkills`)** —— 写しと名前の重ならない同梱の skill まで閉じる。
- **model が呼べる元には写しを作らず、`skills` の許可のまま開く** —— 部品が減るように見えるが、呼べる元の開閉が `skills` に依るようになり、
  スコープ語で許した定義で名指した名前が黙って閉じる。防ぐには、スコープ語を pickup で Harness ごとに解決する判定が要る(#4605 に残す)。

許可リスト全体の床を deny から `skillOverrides` に移すか(ADR 0472 決定3 の停止の理由が変わりうる)は、この ADR の外で #4753 が扱う。
