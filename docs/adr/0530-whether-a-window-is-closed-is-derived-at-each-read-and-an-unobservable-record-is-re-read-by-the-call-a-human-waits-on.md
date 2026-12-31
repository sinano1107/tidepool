# 窓が閉じているかは保存せず読むたびに導き、読めなかった記録は人間が待つ呼び出しが読み直す

**Status 追記: 決定3(人間が待つ Board call の読み直し)は、読めない記録でも読み直さずに撃つ形で置き換え。決定4 の断る文は残り、人間が始めた呼び出しには「使用量が読めない」が無くなる([ADR 0554](0554-the-pace-line-holds-only-the-spending-the-board-starts-and-a-call-a-human-starts-stops-only-at-a-full-window.md) 決定2・3、2026-12-31、issue #5702)。**

**Status 追記: 決定1 の導く材料に、短い窓の取り分の残し方と Quiet hours が加わる([ADR 0532](0532-when-the-human-share-of-a-short-window-is-kept-is-a-setting-and-while-the-human-sleeps-the-board-may-spend-up-to-the-line-at-waking.md)、2026-12-26、issue #5184)。**

2026-12-26 の triage(issue #4879)で決定。盤面は使用量の観測と一緒に、その時点の「絞る / 絞らない」と再開時刻を保存していた。どちらも使用率・
経過時間・Spend-down・オフセットから決まる判定で、時間がたつだけで変わる。使用量を読むのは pickup の候補があるときだけ([ADR 0008](0008-usage-polling-throttle.md))なので、
直後に読む pickup には正しい。しかし後から加わった Board call の門は、同じ判定をいつまでも今の答えとして読む。列が空の盤面では、再開時刻を
過ぎても Spend-down を押しても issue つきの登録が拒まれ、登録できないので記録も更新されなかった。観測は #4879 に置く。

## 決定

1. **保存するのは観測した事実だけにし、窓が閉じているかと再開時刻は、読むたびに今の時刻・Spend-down・オフセットから導く。** 評価器は
   [ADR 0144](0144-one-pace-line-evaluator-and-provider-specifics-live-in-the-observation-adapter.md) の1本のままで、pickup も、保存された記録の読み手(Board call の門・queue の `skipped`・Pickable head・使用量の表示)も同じ式を通る。
   記録の整合の検査(窓の開始が観測より後なら壊れている)は観測の時点の事実なので、記録するときに済ませる。
2. **リセット時刻を過ぎた窓は、判定にも表示にも入らない。** その窓はもう無い。式に残すと、使用率 100% で保存された窓が、リセットの後も
   閉じ続ける。次の窓の使用率は分からないが、開いている記録を古さを問わず信じるのは今までと同じである。
3. **観測できなかった記録は、人間が待つ Board call(issue の検査・AI 下書き)が、撃つ前に1回だけ読み直す。** 導く元の事実が無いので、
   決定1 では開かない。読み直しても観測できなければ fail-closed のまま断る。読みは pickup と同じ1つの口で、記録・Spend-down の失効・
   認証の確かめまで同じに行い、同時に来た読みは1本を共有する。認証の Quarantine が開いている間は読み直さない。解くのは人間の回答である。
   [ADR 0058](0058-board-wide-halt-answers-through-one-read-with-its-observation-freshness.md) が人間の応答を使用量の読みで待たせないとしたのは表示の読み口で、この2つはもともと model の答えを待つ。
   読み直しで観測できるようになったら、候補が増えたかもしれないので pickup の契機を撃つ([ADR 0119](0119-a-pickup-trigger-is-any-event-that-may-have-grown-the-pickable-set-or-freed-the-slot.md) 決定1)。
4. **断る文は、使用量が読めない・窓が閉じている(再開の時刻つき)・認証の Quarantine の回答待ちを分けて言う。** 待つ、ログインを確かめる、
   question に答える、と人間の次の手が違う。

pickup が候補のたびに読み直すことは変わらない。

## 塞がないもの

振り返り Board call と表示時翻訳は読み直さない。観測できなかった記録のまま列が空なら、次に誰かが読むまで撃てない。振り返りは後の poll が
撃ち直し、翻訳は原文が出ている。表示のたびに読み直せば、使用量の画面を何度も起こすことになる。

## 退けた形

- **登録の入口だけで、閉じた記録をいつも読み直す** —— 古い判定を読むほかの読み手が残り、読まなくても分かる場合まで人間を待たせる。
- **候補が無くても poll が読む** —— slot の使用中と Pause 中の poll は使用量に届く前に返るので、その間の登録は拒まれ続ける。
- **再開時刻を過ぎた記録だけを開いていると読む** —— 後から押した Spend-down と変えたオフセットが効かず、観測できなかった記録にも効かない。
- **認証の question の回答が使用量を読み直す** —— 決定3 で、次の登録が自分で読む。
