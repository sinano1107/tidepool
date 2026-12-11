# 盤面は起動時に自身の code の commit を盤面の版として記録し、origin から取り出せない分を board home に留める

2026-12-10 の triage と grilling(issue #2844)で決定。実稼働の不具合を追うとき、記録を書いた盤面がどの code で動いていたかが
記録から分からない。`worker_spawned` が運ぶのは registry・agent 定義・CLI の版で、盤面の code の版は無い。ADR 0117 の
2026-09-16 追記は盤面の版を「別の決定」に預け、ADR 0270 は組み込み agent の当時版だけを本文の hash で決めた。ADR 0291 決定4 は
judge の入力の話で、不具合を追う人間という読み手は検討されていなかった。盤面には package の version が無く、配備は git の commit
単位なので、版は commit で刻む。盤面は `tsx` で checkout を直接走らせ、起動後に code を読み直す経路が無いので、記録は起動時に1回で
足りる。現行の調べは #2844 に置く。

## 決定

1. **盤面は起動時に1回、盤面スコープの event `board_started` に盤面の版を書く。** 盤面の版は、盤面の実行 checkout の HEAD の commit
   である。ある記録を書いた版は、その記録の直前の `board_started` から導く。
2. **dirty で起動したときは、追跡済みファイルの変更を snapshot commit にし、未追跡ファイルはパスの一覧だけを載せる。** 未追跡の
   ファイルを object にすると、ignore されていない秘密や大きなファイルを永久に留めてしまう。dirty の印だけでは、その版を取り出せない。
3. **版を取り出すための object は、checkout ではなく board home の保管用 repo に keep-around で留める。** 留めるのは origin の main
   から辿れない分(未 push の commit と snapshot)だけで、同じ sha は作り直さない。盤面は checkout に書かない。記録は board home に
   残るので、版も同じ場所に置けば、checkout を clone し直しても記録の版を取り出せる。scratch board の checkout に書かないという約束
   (`scripts/scratch-board.sh`)も守られ、worktree の `.git` の実体(worktree の外)へ sandbox の中から書けるかにも依らない。
4. **commit が読めない、snapshot を作れない、保管用 repo に書けない、のいずれかのとき、盤面は起動を拒む。** 盤面は workspace の操作に
   git を必須としており、拒んで壊れる運用は `.git` を除外する Pi の配備経路(`scripts/deploy-pi.sh`)だけである。Pi は実稼働の前に
   作り直すので、この経路は直さない。
5. **`board_started` は push 通知・決定ログの未読数・judge の入力のどれにも載せない。** 読み手は不具合を追う人間だけで、再起動の
   たびに未読が増えるのは雑音である。judge の入力から外すのは ADR 0291 決定4 と同じ線。
6. **`board_started` は盤面の版に並べて、盤面を走らせている Node の版(`process.version`)を載せる。** 2026-12-11 の triage
   (issue #4467)で追加。VM の provision が固定するのは Node のメジャー版だけで、minor・patch は VM を作った日や手の
   `apt upgrade` で決まり、commit から導けない。入っている依存(`node_modules`)は、更新が `npm ci` を通る(#4424)ので commit の
   lock から導ける —— lock の全項目が integrity を持ち、install 時に取る native の binary は Node の ABI(メジャー版の中で不変)と
   platform で決まる。npm は Node に同梱のものを使い、provision も更新も npm を別に上げないので、Node の版から導ける。Node の版は
   盤面の版(commit)とは別の事実で、盤面の版には含めない。Node の版が読めないことは無いので、決定4 の起動の拒否に足す条件は無い。

## 退けた案

- **spawn ごとに盤面の版を刻む** —— 版が変わるのは再起動だけで、起動時の1回から導ける。
- **dirty の印だけを残す(起票時の案)** —— dirty で起動した盤面の記録が、後から再構成できない事実のまま残る。
- **keep-around を盤面の checkout に置く** —— scratch board の約束を破り、checkout と一緒に版が消える。
- **commit が読めなければ `commit: null` で起動を続ける** —— 壊れる運用が使っていない Pi の経路だけで、緩める理由が無い。

## 帰結

- event を伴わない表の行は、`created_at` で直前の `board_started` に結ぶ。時計が再起動をまたいで戻ると、この対応は狂いうる(#4468)。
- commit と実際に入っている依存(`node_modules`)のずれは、更新を `npm ci` に揃えた(#4424)ことで、手順の外の操作(手の `git pull`、`npm ci` の失敗後の起動、systemd の外で走る盤面の下での更新)でしか起きない。この残りは機構で閉じない(#4467)。
