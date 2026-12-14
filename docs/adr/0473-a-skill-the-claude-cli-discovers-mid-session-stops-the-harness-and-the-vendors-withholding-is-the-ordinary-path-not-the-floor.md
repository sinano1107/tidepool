# Claude の worker の session の途中で skill が増えたら、盤面がその session を回収し Claude の封じ込め能力を止める —— vendor の入れ子の探索の抑止は普段の経路であって床ではない

**Status 追記: 補集合の閉じ方は deny でなく `skillOverrides` の `off` になった。途中で見つかる入れ子の skill は init の一覧にも列挙にも載らないので、この ADR の途中の検査が引き続き受け持つ** ([ADR 0501](0501-claude-closes-the-skills-its-allowlist-closes-with-a-skill-override-not-a-deny-and-the-init-surface-check-observes-the-skill-surface.md)、2026-12-15、issue #4597)。

2026-12-09 の grilling(issue #4432、#4434 を畳む)で決定。決定1 は同日 #4439 の実測で改めた。Claude CLI は、読んだ file の祖先にある入れ子の `.claude/skills` を session の途中で読み込む。その skill は spawn 前の列挙に無いので、skill allowlist の補集合 deny(ADR 0025)にも鍵の検査(ADR 0472)にも掛からない。session の中で展開した archive から生えた skill は、信頼できる書き手の線(ADR 0448)の tree の差分にも現れない。固定版 2.1.337 は、Bash の sandbox が有効なとき(盤面の worker は常にそう)この探索を抑止する。ただしその抑止は vendor の server 側の feature gate に掛かっており、版を上げなくても外れうる。実測は #4432 のコメントが持つ。

## 決定

1. **Claude の worker の session で、spawn の後に CLI が command の一覧を変えたと知らせたら、それを「session の途中の skill の発見」と呼び、盤面が観測する。** 判定は知らせが出たかどうかだけで、一覧の中身 —— 名前も出どころの文言も —— は読まない。文言の綴りが変われば見逃す側に落ちるのと同じく、名前の集合を比べる判定は CLI の名前の付け方に依る。2.1.337 は衝突した入れ子の skill に `<dir>:<名前>` の接頭辞を付けるので集合が増えるが(#4439 の実測)、付け方が変わって置き換えになれば集合は増えず、黙って見逃す側に落ちる。spawn 時の一覧は名前だけで中身を持たないので、置き換えは比べて見つけられない。盤面が許した skill は spawn 時の一覧に全部入っており、入れ子の skill の無い普段の session では知らせは出ないので、正当な変化は無い。名前が減るだけの知らせも数える。
2. **発見は、その session を強制回収し、Claude の Harness の封じ込め能力を quarantine に落とす。** 壊れているのは「sandbox の下では入れ子の skill を読み込まない」という Harness の性質で、task や workspace の性質ではない。gate が外れればどの workspace でも起きる。session の途中の sandbox の失敗(ADR 0331 の帰結、#2703 / #2746)と同じ形にする。ターンは走っているので task の failure question も残り、2枚になる(ADR 0145 決定5)。work・review・Interview のどの Claude の session にも掛ける。
3. **起動時と pickup ごとの封じ込めの検査には入れ子の探索の probe を足さない。quarantine の回答の受理時の再検査にだけ足す。** 探索を起こすには model のターンが要るので、pickup ごとには払えない。決定2 の観測は、model がその skill を呼ぶ前に止める —— 発見は、それを起こした Read の結果が model に渡る前に stream に出る。回答の門は、gate が外れたままの再開を通さないために要る。
4. **鍵の検査(ADR 0472)の置き場は root のまま。完了の門にも入れ子の skill の門は置かない。** 入れ子の skill は、gate が効いていれば読み込まれず、外れていれば決定2 が呼ぶ前に止めるので、どちらでも frontmatter の鍵は効かない。
5. **Codex には何も足さない。** Codex 0.174.0 は session の途中で入れ子の skill を読み込まない(#4432 の実測7)。

## 既知の限界

- model が名前を知っていて Read と Skill を同じターンで呼べば、Skill の起動は回収より先に走りうる(未測定)。それでも本文に従うのは次のターンで、API の往復を要するので回収が先になる。`context: fork` の subagent も最初の API 呼び出しで止まる。本文の `` !`cmd` `` は起動時に走るが、Bash と同じ許可の判定と sandbox を通る(ADR 0472)。
- vendor が session の途中で command の一覧を変えれば(skill や command を足す・外す・書き換える)、決定1 は Claude の Harness を止める。閉じる側の誤りとして許し、quarantine の理由に知らせの中身(spawn 時の一覧との名前の差)を載せる。
- 発見の event を観測したのは sandbox なしの条件だけである。床が要るのは sandbox ありで gate が外れた条件で、それは作れない。その条件でも同じ event が出ると仮定している —— binary の読みでは抑止の分岐は探索の手前にあるが、発見の後の経路が sandbox の有無で分かれないかは読んでいない。
- gate の状態は account によって違いうる。開発 VM の account では効いていたが、盤面の account で効いているかは確かめていない。
- 回答時の probe は Provider の認証と使用量に乗る。それが走れないときは、gate が外れていることと区別できる理由を返す。

## 退けた形

- **spawn 時の一覧に無い名前が増えたときだけを発見にする**(当初の決定1、#4439 で改めた)—— CLI の名前の付け方に依り、付け方が変われば見逃す側に落ちる。版上げの probe と canary は衝突しない名前の skill で測るので、その変化を捕まえない。
- **vendor の gate に任せ、版上げの canary で確かめるだけ** —— gate は版と関係なく外れる。ADR 0472 が退けた「守り手が vendor のまま」の形である。
- **spawn 時に checkout の入れ子の skill を走査し、CLI の名前の付け方(衝突時の `<dir>:<名前>`)を写して deny する、または入れ子の skill を持つ checkout を止める** —— spawn の後に生える skill(#4434)を覆えず、gate が効いている間は何もしない。
- **発見を (Harness, workspace) の組の停止にする / task の失敗だけにする** —— 組は狭すぎ、task の失敗は pickup ごとに question を積む。

## 派生

- Status 追記: ADR 0025(spawn 前の列挙が覆うのは spawn 時の skill だけで、途中で増えた skill は本 ADR が止める)、ADR 0472(置き場は root のまま、入れ子は本 ADR が持つ)、ADR 0331(帰結の「session の途中の sandbox の失敗」と同じ形の観測が加わる)。
- #4423 の canary に3行: sandbox の下で入れ子の skill が読み込まれない / 決定1 の観測が発見を受け取れる / 入れ子の skill の無い普段の session では init の行の後に `commands_changed` が出ない。
