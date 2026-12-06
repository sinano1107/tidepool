# Codex の read-only 保証を運ぶ type は、spawn の時点で checkout の根に無かったものにだけ書ける —— 根を書けるようにし、在る entry をすべて読むだけに束縛する

2026-12-06 の grilling(issue #4326)で決定。ADR 0460 決定7 は、Codex の read-only 保証を運ぶ type の profile で、checkout の中にしか置けない依存の dir(`node_modules`)にだけ `write` を開けた。
ところが Codex は、書ける root にはどれでも直下に `.git`・`.agents`・`.codex`・`.aws` を読むだけで重ねる。このため、入れ子の書ける root にした `node_modules` の中にもこの4つが重なる。
`npm ci` は依存の dir の中身を消してから入れるので、ここで EBUSY になって落ちる。重ねを外す明示の `write` は、worker が仕込む symlink を通して checkout の外へ書けてしまう(#4310)。
`npm ci` だけの問題ではない。依存の dir を空にしてから入れる道具なら、どれも同じ形で落ちる。実測の表は #4326 と #4310 のコメントに置く。

## 決定

1. **Codex の read-only 保証を運ぶ type の profile では、checkout の根を `write` にする。そのうえで、spawn の時点で根の直下に在る entry すべてに `read` を明示する。** 書けるのは、spawn の時点で根に無かったものだけである。依存の dir の一覧は持たない。言語を問わず、新しく作る dir(`node_modules`、`.venv`、`target/` など)が普通の dir になり、Codex の重ねはその中に付かない。ADR 0460 決定7 の「checkout の中にしか置けない依存の dir にだけ書き込みを開ける」は、この形に置き換わる。目的(ADR 0033 追記 #146 の、判定する suite を回せること)と、Claude の側は変わらない。
2. **根の直下の symlink には `read` を与えず飛ばす。** Codex は、symlink への `read` を与えると起動しない。spawn を止めると、`CLAUDE.md -> AGENTS.md` のように根に symlink を置く repo を Codex で review できなくなる。symlink を通した書き込みは、行き先が checkout の中なら `read` の束縛で拒まれ、外なら sandbox から見えない。
3. **根に新しく作れる file は許容する。** Codex は指示の file を session の開始時に1回だけ読み、盤面は Codex を resume しない。`.agents` と `.codex` は、在れば `read` に束縛され、無ければ Codex 自身が根に読むだけの重ねを付けるので作れない(無い場合は `.aws` で観測した同じ仕組みからの推論で、実装の受け入れで確かめる)。checkout は解放で何も運ばずに消える(ADR 0463)。そのため、新しい file を後から読む相手がいない。**この決定は ADR 0463 の実装を前提とする。** それが無いと、解放の WIP が新しい file を後続の spawn へ運ぶ。
4. **依存を入れるのはモデルのままとし、入れ方のヒントを渡す仕組みは盤面に持たない。** workspace ごとの入れ方は、その workspace の指示の file(ADR 0448 の線が版を確かめたもの)に書く場所とする。

## 退けた案

- **依存の dir を task temp に置き、checkout からは盤面が張る symlink で見せる** —— npm は `node_modules` が symlink だと、それを消して作り直そうとする。checkout は読むだけなので失敗する(`--force` を付けても同じ)。
- **注入文で、Codex の reviewer に `npm install --no-save` を使うよう伝える／受け入れをそれに読み替える** —— npm だけを避ける回り道で、根は残る。さらに `npm ci` は lock と `package.json` が食い違うと失敗し、reviewer はそれを判定の材料に使える。Codex の reviewer だけがそれを失う。
- **盤面が worker と同じ sandbox の中で依存を入れる** —— work の型では、task の途中で依存が変わるのでモデルも入れることになり、経路が2本になる。workspace ごとの install コマンドを置く欄が要る。同じ PR の lifecycle スクリプトが走るので、sandbox の形の問題は解けない。失敗を reviewer の判定材料として運ぶ経路も要る。
- **上流(Codex)に、書ける root ごとに重ねを切る設定を求める** —— こちらでは動かせず、決定1 で要らなくなる。
- **checkout の根を丸ごと `write` にする(在る entry を束縛しない)** —— reviewer が、対象のコードを書き換えてから判定できてしまう。

## 帰結

- 書けるのは根の直下に新しく作るものだけである。monorepo の `packages/a/node_modules` のように、在る dir の下に置く依存の dir には書けない(派生 issue)。
- Codex の版上げで、重ねや入れ子の `read` の効き方が変わりうる。封じ込めの canary は「根に新しい entry を書ける」「在る entry には書けない」の両方を確かめる。
- ネイティブ macOS の Codex の sandbox では入れ子の `read` が効かないので、canary が落ちて Codex の read-only 保証を運ぶ type は使えなくなる(fail closed)。盤面はもともとネイティブ macOS で worker を拾わない(ADR 0100 決定6)。
