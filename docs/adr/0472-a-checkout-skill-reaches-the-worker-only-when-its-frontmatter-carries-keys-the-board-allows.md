# checkout の skill と command は、frontmatter が盤面の許す鍵だけのときに限り worker に届く —— 許した skill の違反は (Harness, workspace) の組を止める

**Status 追記: 決定2 の閉じ方は、Claude では `Skill(<名前>)` の deny でなく `skillOverrides` の `off` にする。閉じた skill は一覧から消えるので、決定3 の「deny しても一覧からは消えないので、worker は呼んで拒否される」は理由から落ちる(「`skills` に載せた人間の期待が黙って外れる」は残る)** ([ADR 0501](0501-claude-closes-the-skills-its-allowlist-closes-with-a-skill-override-not-a-deny-and-the-init-surface-check-observes-the-skill-surface.md)、2026-12-15、issue #4597)。

**Status 追記: 決定2 の「許す鍵で組み直した写しは作らない」は解錠の列の写しには掛けない —— 写しは許す鍵から `disable-model-invocation` を外した frontmatter を持つ(決定3 の停止の条件から外す扱いはそのまま)。決定5 の完了の門は `.tidepool/skills/**` にも掛ける** ([ADR 0497](0497-the-unlock-column-names-every-skill-the-board-delivers-as-a-copy-each-harness-copies-only-from-its-own-places-and-tidepool-skills.md)、2026-12-14、issue #4597)。

**Status 追記: 決定1 の置き場は root の4つのまま** —— 入れ子の `.claude/skills` は、vendor の抑止が効けば読み込まれず、外れれば呼ばれる前に session が回収されるので、鍵は効かない([ADR 0473](0473-a-skill-the-claude-cli-discovers-mid-session-stops-the-harness-and-the-vendors-withholding-is-the-ordinary-path-not-the-floor.md)、2026-12-09、issue #4432)。

2026-12-09 の grilling(issue #4339、#4285 の副産物)で決定。worker の CLI は、checkout の `.claude/skills/**` と `.claude/commands/**` をそのまま読む。中身を書いたのが信頼できる書き手かどうかは、ADR 0448 の spawn の線が確かめる。しかし、frontmatter のどの鍵を効かせるかは vendor が決めていた。

固定版 2.1.337 の実測(#4339 のコメント、Lima VM)では、`allowed-tools` と `hooks` を持つ skill は、起動が承認要求になって headless で拒否された。ただし、起動を通すと `allowed-tools` は cwd の外への Write と WebFetch を通した(2.1.286 では通さなかった)。`context: fork` と `agent: <名前>` を持つ skill は承認なしで起動し、`--disallowedTools Agent(<名前>)` を掛けていても checkout の subagent 定義を走らせた(ADR 0354 決定2 の deny が効かない経路)。`model` は承認なしで起動し、Skill の結果には切り替え先の model だけが返った(使用量には出なかった)。

つまり、床は vendor の承認要求の挙動に乗っていた。subagent 定義の同じ問題は、ADR 0446 決定4 が「盤面が許す鍵の集合」で閉じている。

## 決定

1. **checkout の skill と command の frontmatter は、盤面が許す鍵の集合で検査する。**
   - 許すのは次の11個: `name`・`description`・`when_to_use`・`argument-hint`・`arguments`・`version`・`user-invocable`・`disable-model-invocation`・`license`・`compatibility`・`metadata`。
     - 前の8つは CLI が解釈するが、効くのは説明文・引数の差し込み・メニューへの表示だけである。
     - 後の3つは Agent Skills の標準の鍵で、CLI は読まない。
   - 次は違反とする。
     - 集合の外の鍵。vendor が次に足す鍵もここに落ちる。2.1.337 の時点で `allowed-tools`・`hooks`・`context`・`agent`・`model`・`effort`・`shell` がこれに当たる。
     - 盤面が frontmatter を解釈できない、同じ鍵が2回ある、`---` で始まるのに閉じが無い、YAML の alias・anchor・merge key(`<<:`)を使っている。盤面と CLI の読み方の差の分だけ検査をすり抜けるからである。
   - 検査する置き場は、ADR 0448 決定2 の指示の file の集合のうち `.claude/skills/**`・`.agents/skills/**`・`.codex/skills/**`・`.claude/commands/**` で、どの Provider でも同じ集合を読む。
   - link は ADR 0335 の解決のとおり、checkout の中を指すものを辿って実体を読む。外を指す link は、もともと許可の外である。ADR 0446 決定4 の「link は違反」は写さない —— skill を checkout の中の link で両方の Harness に見せるのは規約である。
   - `.claude/commands/**` も同じ検査に掛ける。command も Skill tool から起動し、frontmatter を持ち、`Skill(<名前>)` の deny で塞がる(実測)。Skill allowlist が commands を覆うかは #2988 に残す。
   - Codex にも同じ規則を掛ける。Codex 0.174.0 はこれらの鍵を解釈しない(binary の読み)が、ADR 0446 決定4 と同じく、規則は両 Provider で揃える。
2. **違反した skill は届けない。** `skills` に入っていても `Skill(<名前>)`(Codex では skill の無効化)で閉じる。許す鍵で組み直した写しは作らない。
   - 写しにすると、呼び名が plugin 名つきに変わり、置き場所で効き方が変わる性質も失う(ADR 0448 が退けた理由)。
   - 解錠の列の写しは、もともと frontmatter を外して届ける(ADR 0448 決定7)。
3. **保護ブランチの版に違反した skill があり、registry のどれかの agent がそれを `skills` で許していれば(`@workspace` を含む)、その workspace のどの task の spawn でも spawn せず、(Harness, workspace) の組の封じ込めを止める**(ADR 0259 の組の停止。question に答えたときも同じ検査をやり直す)。
   - deny しても skill の一覧からは消えないので(ADR 0038 の実測)、worker は呼んで拒否される。`skills` に載せた人間の期待が黙って外れるので、記録だけでは足りない。
   - 条件を「registry のどれかの agent」にするのは、agent に workspace の制限が無く(ADR 0384)、question に答えたときのやり直しでも registry から同じ判定ができるからである。出口は2つで、skill の鍵を直すか、許している agent の `skills` を絞るかである。
   - 単位は ADR 0446 決定4 の「workspace」ではなく組である。組の停止は保護ブランチの tree を読み、答えたときに検査し直す、既存の pickup の止め方だからである。両 Provider に同じ規則を掛けるので(決定1)、Claude と Codex の組は一緒に止まり、効き方は workspace を止めるのと同じになる。
   - 解錠の列と注入の列が名指す skill は条件から外す。写しは frontmatter を外して届き、注入は本文を prompt に入れるので、鍵は効かない。checkout の元の skill は決定2 のとおり閉じる。
   - どの agent も許していない skill の違反は、もともと閉じているので記録だけにする。
4. **spawn のたびに checkout の版から決定2 の deny を組み、届けなかった名前と違反した鍵を spawn の記録に残す。**
   - task のブランチにだけある違反は、ここで閉じて記録するだけにし、task を失敗させない。ADR 0360 決定3 の「task の tree で落ちたら task の失敗、保護ブランチでも落ちたら組の停止」には載せない。保護ブランチに着地した時点で、決定3 が組を止める。
5. **完了の門で、その task が変えた skill と command を決定1 で検査し、違反なら完了を拒んで理由を worker に返す。** 保守役かどうかに依らず掛け、保守役でない worker では ADR 0448 決定4 ①の承認 question より前に掛ける。
   - Claude の保守役でない worker は指示の file への Edit が deny されているが、Codex の worker には path ごとの書き込みの制限が無い(ADR 0448 決定2)。門が無ければ、Codex の worker が書いた違反は ①の question で人間に届き、承認しても閉じたままになる。
   - 保守役でない worker が人間の見ていない保守役の編集のもとで動くことは、もともと無い。ADR 0448 の spawn の線は保守役の門の記録を数えないので、子孫が merge back した変更は承認 question で止まる。
   - この門が要るのは、承認しても床の鍵は通らない版を、人間に question として見せないためである。人間に訊く中身が無いので question にはせず、書いた本人に直させる。
   - 人間名義の commit で系譜に入った違反は人間自身の選択なので、決定4 の deny と記録に留める。
6. **Interview の受験者は ADR 0448 決定8 の形にする。** 面接室の head にある違反した skill は閉じ、受験者の agent の `skills` が許していれば、受験者を task の失敗として止める(failure question で人間に届く)。面接室は保護ブランチを読まない木なので(ADR 0360 決定3)、止める組が無い。

## 既知の限界

- **指示の保守役が session の途中で既存の skill の中身を書き換える経路は、spawn の前の検査では追えない。** 2.1.337 では、途中で足した `allowed-tools` は起動が承認要求になって拒否される(#4285 の M-B2)。版を上げるたびにこれを canary で確かめる(#4423)。次の spawn では決定4 が閉じ、着地の前には決定5 が拒む。機械的に塞ぐには保守役から skill を書く力を取り上げることになり、保守役の役目と衝突する。
- **組が止まっている間は盤面の保守役も spawn されないので、直すのは人間である**(ADR 0446 と同じ)。現実的な引き金は、upstream の skill を vendor するときに `allowed-tools` などの鍵が付いてくることである。取り込むときに鍵を消せば済む。

## 退けた形

- **床に触る鍵を列挙して拒む** —— ADR 0354 が subagent 定義について退けた形である。vendor が足す次の鍵(2.1.337 の `effort`・`shell`)は開いたまま入ってくる。
- **検査を置かず、vendor の挙動の変化を canary で捕まえる** —— 守り手が vendor のままになる。fork の経路は今すでに開いているので、canary は「開いている」を記録するだけになる。
- **spawn 時に許可した skill を `--allowedTools Skill(<名前>)` で開ける**(issue の当初の案)—— 2.1.337 では、開けた skill の `allowed-tools` が床を持ち上げる。
- **違反を spawn の記録に残すだけにする** —— `skills` に載せた人間は、自分が許した skill が届いていないことに気づけない。
- **task のブランチにある違反でその task を止めて question を立てる** —— 壊れた版が系譜に入った後で止まり、同じ系譜の task ごとに question が積もる。書き手の門(決定5)で止めるほうが早い。
- **checkout の skill を全部閉じ、許す鍵で組み直した写しだけを届ける** —— ADR 0448 が退けた「盤面が組んだ層で起動する」形で、skill の効き方が場所で変わる性質を失う。

## 派生

- Status 追記: ADR 0025、ADR 0354 決定2、ADR 0448 決定3・7。
- 本文の `` !`cmd` `` は、Bash と同じ許可の判定を通るので床を越えない(#4339 のコメントの実測)。この ADR の対象外とする。止めたいときに使える鍵は `disableSkillShellExecution` で、flag 層で効く。
- Codex の `agents/openai.yaml` に許す欄の集合を掛けるかは #4425 に分けた。今は盤面が `skill_mcp_dependency_install=false` で MCP の依存を閉じている。
