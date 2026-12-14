# Claude は写しを届けた名前を deny でなく skill の上書きで閉じ、写しはその Harness の model が元を自分で呼べないときだけ作る

2026-12-15 の grilling(issue #4597、#4707 の実装前の実測で戻った)で決定。ADR 0497 決定7 は「写しを届けた名前は、その spawn で checkout の
元の skill を閉じる」とし、決定5 は同じ名前の同梱の skill も写しを届けた spawn で閉じるとした。Claude での閉じ方は `Skill(<名前>)` の deny
だったが、固定版 2.1.337 では deny が skill の修飾を外した名前でも照合するので、`Skill(x)` は写し `repo:x` も塞ぐ(binary の照合と実測)。
worker は写しを呼んでも拒否され、system prompt で写しを指しても変わらない。`Skill(x:*)` も同じく `repo:x` に当たり、元だけを選ぶ deny の書き方は
見つからなかった。同じ形は、集合の外の鍵を持つ元を閉じる deny(ADR 0472 決定2)を通じて、今の解錠の写しにも入っている。一方、設定の `skillOverrides` の
`off` は、その名前を一覧から消し、名指しの呼び出しも実行前に拒み、checkout の設定の `on` で覆らなかった。Codex では path 指定の `enabled=false` で
元だけが model の一覧から消え、写しは残る。実測の表は #4597 のコメントに置く。

## 決定

1. **Claude では、写しを届けた名前(checkout の元と同梱の skill)を、spawn の設定の `skillOverrides` の `off` で閉じる。** その名前には、
   どの理由でも `Skill(<名前>)` の deny を置かない —— 許可リストの差分でも、集合の外の鍵を持つ元の withheld(ADR 0472 決定2)でも。
   ADR 0497 決定5・7 の「閉じる」は中身を変えず、Claude での手段だけを替える。Codex は ADR 0497 決定7 のまま、path 指定の `enabled=false`。
   `off` は設定の鍵なので、CLI がその鍵だけを落とすと黙って開く(deny の flag は閉じる側に倒れていた)。そのため spawn のたびに worker の
   init の `skills` に閉じた名前が無いことを確かめ、あれば道具の面のずれと同じく回収する。
2. **解錠の列が名指す名前の写しは、その spawn で model が元を自分で呼べないときだけ作る。** 理由は問わない —— 元が
   `disable-model-invocation`(Codex では `allow_implicit_invocation: false`)を持つ、元か同じ名前の command が集合の外の鍵で閉じている、
   元が `.tidepool/skills/` にある、など。呼べる元は写しを作らず、`skills` の許可のまま開き、`{{skill:<名前>}}` は元の名前に展開する。ADR 0497 決定1 の「盤面が写しとして届ける skill をすべて名指す列」は、
   「model が自分では呼べない skill を、呼べる写しとして届ける列」に狭まる。名前が在庫の主張であること(ADR 0497 決定4)は変えない。
   対話の session と盤面で使う skill の分け方は、`.tidepool/skills/`(盤面だけ)と `disable-model-invocation`(対話では人間が呼び、盤面では
   解錠)が持つ。呼べる元はもともとどちらにも開いているので、写しを足しても分け方は変わらず、同じ名前が2つ並ぶだけになる。

3. **注入の列・解錠の列・本文の `{{skill:}}` の名前が `skills` で許されているかは、pickup で checkout を読んで判定する。** スコープ語は
   解決して数える —— `@workspace` と `*` は checkout が運ぶ名前を満たし、`@host` は満たさない(同梱の集合は checkout の名前を外して作る)。
   `.tidepool/skills/` の名前はどのスコープ語も満たさない(ADR 0493)。許されていなければ、どの置き場にも無い名前(ADR 0497 決定4)と同じく
   組を止め、回答時も同じ判定をする。registry は checkout を読めないので、スコープ語の無い定義だけを書き込み時に拒む(今のまま)。決定2 で
   呼べる元を `skills` の許可に任せたので、registry がスコープ語を「どの名前も満たす」と読むままだと、書いた名前が黙って閉じる。

## 採らなかった案

- **deny のまま、写しに届かないことを受け入れる** —— `.tidepool/skills/` の起票の skill(#4598)を Claude の worker に届けられない。
- **deny を残し、system prompt で写しを指す** —— deny が写しも塞ぐので、model が写しを呼んでも拒否される(実測)。
- **同梱の skill を一括で外す設定(`disableBundledSkills`)** —— 写しと名前の重ならない同梱の skill まで閉じる。
- **列の名前は `skills` に名前そのもので書かせる(registry で必須)** —— 防げるが、スコープ語で許している定義の書き方を狭める。checkout を
  読める pickup なら正確に判定できる。
- **呼べる元にも写しを作り、元を `off` で閉じる** —— 作れるが、元のままで足りる skill に写しと上書きを足すだけで、守るものが増えない。

許可リスト全体の床を deny から `skillOverrides` に移すか(ADR 0472 決定3 の停止の理由が変わりうる)は、この ADR の外で #4753 が扱う。
