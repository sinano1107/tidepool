# worker に無条件で届く文は保護ブランチの内容だけで、指示の file は人間しか書けない path である —— disable-model-invocation の skill は agent の名指しで解錠する

2026-11-28 の grilling(issue #4046、#4038 / ADR 0446 の派生)で決定。Claude の worker は `--setting-sources project` で起動し、task の
checkout の CLAUDE.md と `.claude/skills` を CLI がそのまま読む。checkout は、再実行なら自分の `task/<id>` の tip、子なら決着していない
祖先の work branch にある。前の worker が commit した文が、後続の worker に正当な指示の顔で届く(code の読み。表は #4046 のコメント)。
Codex はプロジェクトの AGENTS.md を #453 以来閉じている(ADR は無い)が、checkout の `@workspace` skill は開いている。

ADR 0446 は subagent 定義について同じ穴を、保護ブランチから読むことと人間しか書けない path で閉じた。その軸「盤面が worker に届ける」は
CLAUDE.md・AGENTS.md・skill にも当たる。ADR 0362 決定3 はこれらを「tidepool 自身の task が正当に編集する review の主題」としたが、
盤面の worker がこれらを編集した記録は無い。また、親が skill を直して子がその skill で働く形は、決定1 の下ではどのみち成り立たない。

## 決定

1. **worker に無条件で届く文(CLAUDE.md・AGENTS.md・skill の一覧と本文)は、workspace の保護ブランチの内容だけである。**
   - 盤面が pickup の fetch の後の保護ブランチの tip から読み、読んだ sha を spawn の記録に残す(ADR 0446 決定2 の形)。CLI に checkout の
     版を読ませない。再実行も同じで、自分の前の session が commit した文も届かない。
   - タスクブランチで worker が変えた分は、checkout の file として見えるだけで、指示としては届けない。
   - worker が自分で選んで読む file は、決定4 で宣言されたものを除いて線の外で、review の主題に残る —— その集合に上限は無い。
2. **Claude は project 層を読まず、盤面が session ごとに組む user 層から読む。** 置き場は盤面所有の config dir(ADR 0354)で、sandbox の
   書き込みの外にあり、Edit も拒まれ、session ごとに新しい。ADR 0038 決定2 が user 層を退けた理由(人間の user tier が床に触る)は、
   config dir が盤面の持ち物になった時点で無くなっている。
3. **Codex にも保護ブランチの AGENTS.md と skill を届ける。** 今プロジェクトの AGENTS.md を閉じているのは決定ではなく #453 の実装の写しで、
   Claude に CLAUDE.md が届き Codex に届かない食い違いで守られているものは無い。届く層は盤面の文より下(ADR 0124)。ADR 0148 の
   preflight の期待値「AGENTS.md の層が空」は「盤面が組んだ中身と一致する」に変わる。
4. **人間しか書けない形(ADR 0362)に、指示の file が加わる。**
   - 深さを問わない basename `CLAUDE.md`・`CLAUDE.local.md`・`AGENTS.md`、深さを問わない `.claude/skills/**`・`.agents/skills/**`、
     そのどれかの tree でない entry。
   - workspace は「指示の path」の列を宣言でき、その path も同じ形に入る。届けた CLAUDE.md が読めと指す file(この repo では
     `docs/agents/workflow.md`)は Read で checkout から読まれ、決定1 では守れないからである。列から外すことは危険な値の門を通る
     (`human_merge_paths` と同じ)。
   - 宣言された path は、spawn にも最後の線を置く —— checkout の中身が保護ブランチの tip と違えば spawn せず、workspace を quarantine
     する(ADR 0446 決定6 の形)。祖先が plumbing で書いた commit は子に先に届き、ADR 0362 決定2 の「親の変更は親自身の門が見る」は
     その経路を見ていなかった。決定4 の固定の形は決定1 で読まれないので、この線は宣言された path だけに要る。
5. **例外は agent に結ぶ。** registry の agent 定義が、指示の file の変更を許される agent であることを宣言できる。その task の完了の門は
   この形で拒まず、変更を含む PR はダイヤルに依らず merge question に倒す(`external` は元から盤面が merge しない)。許された agent の
   子にも決定1 のとおり保護ブランチの版が届く。
6. **`disable-model-invocation` の skill は、agent が名指して解錠する。**
   - agent 定義が名前の列で名指し、盤面は保護ブランチの本文からその frontmatter を外して、model が呼べる skill として決定2・3 の置き場に
     届ける。名指す skill は許可リスト `skills` にも入っていなければならない。
   - 保護ブランチに無い名前は何も届けず、届けなかった名前を spawn の記録に残す(ADR 0446 決定1 と同じ —— 名指しは参照であって
     在庫の主張ではない)。
   - 起動時に本文を注入する装備は作らない(#132 のまま)。ADR 0447 決定2 の第1案(装備)はこの形に置き換わる —— 実装専門の agent は
     ponytail を毎回は要らず、必要なときに呼べればよい。
7. **Interview の受験者には、出題元の workspace の保護ブランチから読んで届ける。** CLAUDE.md・AGENTS.md・skill・解錠・subagent 定義の
   どれも同じ。面接室の保護ブランチは空なので、そこから読めば本番の worker と届く指示が違い、答案が比べられない。#4047 はここに畳む。

## 退けた形

- **ADR 0362 決定3 のまま review の主題に残す** —— 着地した書き換えが無人 merge で保護ブランチの正本になり、全 worker の指示になる。
- **人間が merge する path の既定に足すだけ** —— 着地の前に子と再実行が読み、`external` ダイヤルにも掛からない。
- **例外を authority に結ぶ** —— authority は task ごとに登録者が書く決裁権で、「指示文を書く職能」は agent の性質である。
- **許された agent の変更を無人で merge させる** —— その agent の出力が全 worker の指示になり、指示は人間が書くか承認する線が消える。
- **解錠した skill を作業ブランチに書く** —— worker の差分に混ざって commit され、決定1 で checkout の skill は読まれない。
- **装備(起動時の本文注入)、または本文を registry の定義に写す** —— 前者は毎回要らない skill まで常に載せ、後者は vendored skill の
  写しが別の repo でずれる。
- **Codex のプロジェクト AGENTS.md を閉じたままにする** —— 食い違いで守るものを挙げられない。

## 派生

- Status 追記: ADR 0038 決定2、ADR 0148 決定2、ADR 0362 決定2・3、ADR 0446 決定1・射程の境界、ADR 0447 決定2。
- GLOSSARY: Skill allowlist、完了の門の人間しか書けない形、帰責の `workspace_document`、Subagent。
- issue の実測2(plumbing で守られた path を commit できるか)は置かない —— 決定1 は checkout を読まず、完了の門は tree の差分で拒むので、
  結果で直し方が変わらない。
- 実装は `/to-spec` → `/to-tickets`。
