# タスクブランチは worker の唯一の可変 ref である

**Status 追記: 決着した受験者の checkout が記録として残る線は取り下げた —— 盤面は task の checkout を、記録に無い作業を記録に入れてからでなければ消さず、入れられなければ壊れたものの持ち主(名前の場所なら Quarantine の受理、それ以外は人間の答え)がやり直すまで持ち、在り処は人間に見せない([ADR 0485](0485-the-board-removes-a-task-checkout-only-after-its-unrecorded-work-is-recorded-holds-it-until-the-owner-of-what-broke-redoes-and-shows-humans-only-the-record.md) 決定1〜3、2026-12-10、issue #4340)。**

**Status 追記: 「なぜ今か」の「自分のタスクブランチへの `git merge` は本不変条件の下で合法」は、他の task のブランチの commit を持つ tip についてだけ狭まる —— 盤面は tip を受ける口で拒む([ADR 0417](0417-a-worker-tip-holding-another-tasks-commits-is-refused-where-the-board-receives-it-the-gate-writes-nothing-and-a-release-fails-and-keeps-the-checkout.md)、2026-11-25、issue #3824)。**

**Status 追記: 決定4 の「失敗した publish は `remote remove` で巻き戻る」は偽になる —— 巻き戻しは `remote add` が書いた節を外し、push の後に書いた写しを publish の前の値へ戻す。撮り直す対象がそもそも残らないことは変わらない([ADR 0066](0066-workspaces-are-born-local-and-publish-grants-the-remote.md) 決定5 の Status 追記、2026-11-19、issue #3197)。**

**Status 追記: 決定4 の表の registry の3行(registry の fetch・push・`update-ref`)は消え、「唯一の保護 workspace で不変条件が最も弱くなる」と、呼び忘れが「registry の fetch は読み取りのたびに走るので即座に露見する」という論拠も当たらなくなる —— registry clone は workspace にならず、registry の書き込みはどの workspace の基準にも掛からない(「呼び忘れは誤検知として quarantine を立てる」は残る)。Considered options が「registry 編集がしょっちゅう拒まれる」で退けた直列化の案は理由が当たらなくなるが、採り直していない([ADR 0377](0377-the-registry-clone-is-not-a-workspace-it-is-a-fixed-point-no-workspace-may-overlap-and-the-registry-floor-is-keyed-by-repository-identity.md) 決定1・8、2026-11-15、issue #3178)。**

**Status 追記: 決定3 の「確認 question は1択」「盤面は検知するだけで巻き戻さない」と、決定7 の「ref が元へ戻っていることは要求しない」「動いた ref のほうが正しいので、そのまま受け入れる」は置き換わる —— workspace の Quarantine の選択肢は常設の3つで、受理は全 ref が基準と同じであることを確かめ、動いた ref は「基準へ戻す」を選ぶと盤面が口を通して書き戻す。Considered options で退けた「quarantine の解除に ref の復旧を要求する」を採ることになる。下の追記の「行そのものが無い workspace では最初の撮りをする」は、基準の行を持つ workspace が全部、引けて基準どおりであるときに限る([ADR 0373](0373-the-acceptance-of-a-quarantine-only-confirms-that-every-ref-equals-the-baseline-moved-refs-are-restored-by-the-board-and-only-lost-refs-enter-the-baseline-through-a-named-option.md) 決定1〜3・13、2026-11-15、issue #3178)。**

**Status 追記: 決定6 の「未設定に分岐は書かない」は、ADR 0351 で pickup が、行そのものが無い場合を「まだ持ったことがない」と読んで最初の撮りをする形に変わっていた。着地も同じ側に立つ —— 行そのものが無い workspace で着地が違反として止めると出口が無い(受理は行を作らず、pickup は収束の後にしか来ない)。release での行無しは今日どおり違反([ADR 0370](0370-landing-compares-every-ref-of-the-named-place-against-the-baseline-before-it-carries-or-records-and-the-acceptance-hole-goes-to-the-door-design.md) 決定1、2026-11-12、issue #3151)。**

**Status 追記: 基準を持つのは名前の場所だけで、見張る相手は人間と盤面自身になる(worker は task の checkout で走り、盤面が読むのは `task/<id>` 1本)([ADR 0356](0356-the-workers-bench-and-the-boards-record-are-different-git-directories.md)、2026-11-07、issue #2956)。**

**Status 追記: 決定3 の「セッション中」の範囲と窓の短さを根拠にした誤検知コスト、決定5 の全撮りの位置(pickup の最後)、決定6 の「未設定に分岐は書かない」(pickup でだけ、行が無い / NULL を「まだ持ったことがない」と読んで最初の撮りをする —— release では今日どおり違反)、決定7 の「次の pickup が常に新しい基準を取る」は [ADR 0351](0351-the-checkout-is-the-boards-territory-from-the-first-pickup-and-the-ref-baseline-never-breaks.md) で変わった(2026-11-02、issue #2911)—— checkout は最初の pickup 以降、休止中も盤面の専有領域で、基準は切れない。全撮りは盤面がその checkout をまだ持ったことがない開き(行の無い pickup・読む場所の最初の開き)と quarantine の受理だけが撮り、以後の pickup は比較する。**

**Status 追記: 決定1 の「見張るのは `refs/*` 全部」に、HEAD の行(指し先)が加わる([ADR 0345](0345-a-teardown-step-is-idempotent-or-skipped-from-the-record-and-the-boards-own-head-move-goes-through-the-ref-gate.md) 決定2、2026-11-01、issue #2889)—— 盤面が休止位置や merge back の帰り先へ checkout を動かすときは同じ口で予告し、畳む。worker が終わりに自分のブランチに居ない違反は今日どおり tree rule の HEAD 検査が先に捕まえる。**

**Status 追記: 決定4 の「書いた後に撮り直す」と「成功したときにしか撮り直さない」は [ADR 0243](0243-the-boards-own-ref-write-is-announced-in-the-baseline-before-the-write-and-folded-after-it.md) で「書く前に基準へ予告し、書いた後に2択で畳む」に置き換わった(2026-10-13)。決定1〜3・5〜7 はそのまま。**

**Status 追記: 決定2 の「タスクブランチは決着後も削除されない」は、決着した pin の子のブランチについて [ADR 0263](0263-an-interview-examinee-reads-what-production-work-reads-except-what-reveals-the-measurement-or-unevens-the-targets.md) 決定5 が例外を置いた(2026-10-15)—— 盤面が後から走る pin の子の pickup の準備で、全 ref のスナップショットの前に外し、head を記録に残す。worker による削除が違反であることは変わらない。**

**Status 追記: 上の ADR 0263 決定5 の例外は [ADR 0276](0276-an-interview-examinee-solves-in-its-own-checkout-fetched-from-the-posed-head-and-a-settled-examinees-checkout-stays-as-the-record.md) で消えた(2026-10-19)—— 決着した受験者の checkout は残り、タスクブランチは決着後も削除されない、に戻る。ref snapshot の鍵は受験者の checkout ごとになる。**

issue #234 のグリリング(2026-08-10)で決定。実運用テストで、worker が Tidepool の checkout した
`task/<id>` から別ブランチへ移動する挙動が観測された。終了時の HEAD 確認だけで「タスクブランチ以外を
変更できない」という境界を本当に保証できているかを測り、必要なら強化する、というのが元の射程である。

## 測定 —— 現行実装の境界

issue が挙げた4ケースの答えは、コードを読めば確定する(実験は現行実装の再確認にしかならない)。

| ケース | remote-backed | purely-local |
|---|---|---|
| 1. 別ブランチのまま終了 | 捕まる —— `releaseTree` の HEAD 検査(`src/workspace.ts:357`) | 捕まる(同じ) |
| 2. 保護ブランチを変更してタスクブランチへ戻る | 捕まる —— `parkOnProtectedBranch` の位置一致検査(`src/workspace.ts:400`)。ローカルがリモートより先行 | **素通り** —— `isRemoteBacked` で早期 return(`src/workspace.ts:395`)。ADR 0053 決定3 の着地(ff-only)まで無防備で、着地判断が `hold` なら永久に捕まらない |
| 3. 別の非保護ブランチを変更 | 素通り | 素通り |
| 4. `git update-ref` 等で ref を直接変更 | 対象が保護ブランチなら2と同じ、他は素通り | 素通り |

加えて、**現行実装には静かな潜在バグが1つある**。worker が
`git update-ref refs/remotes/origin/<保護> <自分のタスクブランチの先端>` を撃ってから escalate または
失敗すると:

1. 非 mergeBack の解放は `refreshWorkspace` を呼ばない(`src/workspace.ts:624` の `if (mergeBack)`)
2. `parkOnProtectedBranch` が偽の ref へローカル保護ブランチを ff し、**位置一致検査も通る**
   —— 比較の両側が同じ偽値なので一致する
3. 次の pickup の fetch が `refs/remotes` を真の値に戻す
4. **その次のタスク**の解放で位置検査が落ち、無実のセッションに quarantine が誤帰属する

## 決定

**タスクブランチは worker の唯一の可変 Git ref である。** pickup 時に workspace の全 ref のスナップ
ショットを取り、slot 解放時に比較して、自分のタスクブランチ以外が1つでも動いていれば workspace を
quarantine する。

### 1. 見張るのは `refs/*` 全部。除外は自分のタスクブランチ1本のみ

タグも stash も remote-tracking ref も含む。symref(`refs/remotes/origin/HEAD` 等)も対象に残るが、
その状態は解決値ではなく**指し先**で数える(ADR 0081 / issue #304 — 解決値で数えると `origin/main`
1本の書き込みで2行動き、決定4 の外科的再基準化が symref の行を取り残す)。荷重が今日かかっているのは
保護ブランチ(ローカルと remote-tracking)と `refs/heads/task/*` だけだが、**列挙は黙って古くなる** —— #234 が書かれた時点で
荷重を持っていたのは保護ブランチ1本で、ADR 0053 が祖先のタスクブランチを統合幹(fork 元 / merge back
先)にした瞬間に増えた。CONTEXT.md が付帯子を「列挙ではなく補集合」で定義したのと同じ理由である。

名前で範囲を切れないもう1つの理由が ADR 0023 にある。`branch` は**参照**であって fork 事実ではない
ので、今日 non-protected なブランチは registry のエントリが編集された瞬間に保護ブランチになる。範囲を
名前で切ると、床の切り方が registry の状態に依存する —— ADR 0013 の「床はデータの状態に依存しない」の
反対側に立つ。

引き受けるコストは、git の道具が残す一時 ref(`refs/stash`、`refs/bisect/*`、`git worktree add` が
作るブランチ)である。いずれも道具を使い終えて片付けなかった場合にだけ残り、「セッションが終わったのに
git に持ち越しがある」は規律の側に倒す(WIP コミットが拾えない場所に成果が残っている状態でもある)。

### 2. 集合そのものの一致を要求する —— 移動・削除・新規作成すべてが違反

削除が最も静かな破壊である。タスクブランチは決着後も削除されず「そのタスクが産んだ差分の恒久記録」で
あり続ける(CONTEXT.md の Review)ので、`git branch -D task/<兄弟>` は監査記録を消し、痕跡をどこにも
残さない。移動だけを見る綴りはこれを通す。

新規作成を許すと、規則が「既にどの ref があったか」に依存する分岐を持ち、その分岐自体が抜け道の在り処に
なる。集合一致は1つの述語で済む。worker がスクラッチブランチを必要とする理由も無い —— 実験も試行錯誤も
自分のタスクブランチ上でできて、WIP コミットで退避される。

違反時のメッセージは**動いた ref を名指しする**。quarantine の確認 question の本文に載り、人間の修理
手順がそのまま読める形になるためで、ハッシュだけを比べて「どれかが動いた」としか言えない実装は選ばない。

### 3. 逃げ道は作らない —— ホスト上の人間の手作業も違反として扱う

セッション中にホスト上の同じ checkout でブランチを作れば、それが人間の手であっても quarantine が立つ。
線は既に一部引かれている: `parkOnProtectedBranch` は今日すでに「帯域外の手作業でローカルの保護ブランチが
分岐している」ことを quarantine 事由にしている(`src/workspace.ts:401`)。本決定はそれを全 ref へ広げる。

`refs/human/*` のような除外名前空間は**成立しない**。この不変条件は git の最終状態だけを見る(issue の
Non-goal —— コマンドの列挙禁止ではなく状態の不変条件で守る)ので、盤面には ref を動かしたのが人間か
worker かを区別する手段がない。**逃げ道は必ず両方に開く。**

誤検知のコストは低い。確認 question は1択で、動いた ref が並ぶ。踏んだ人間は自分がやったと即座に分かり
30秒で答えて解除でき、作った ref は消えない(盤面は検知するだけで巻き戻さない)。窓は pickup→release の
間だけである。

### 4. 盤面自身の書き込みはスナップショットを取り直す(再基準化)

**盤面はセッション実行中に、同じ workspace の ref を書く**。すべて人間面から入るので slot=1 でも並行する。

| 経路 | 動く ref | 条件 |
|---|---|---|
| `src/registry.ts` registry の fetch(registry 読み取りのたび) | `refs/remotes/*` | registry clone が workspace 登録されている |
| `src/registry-write.ts` push(remote-backed の registry 着地) | `refs/remotes/*` | 同上 |
| `src/registry-write.ts` `update-ref`(purely-local の registry 着地) | `refs/heads/<REGISTRY_BRANCH>` | 同上 |
| `src/github.ts` PR 昇格の push | `refs/remotes/*` | 任意の workspace |
| `src/human-verbs.ts` `mergeTaskToProtected`(purely-local の着地 question への回答) | `refs/heads/<保護>` | 任意の workspace |
| `src/workspace-create.ts` `publishWorkspace` の push(ADR 0066 決定2/4) | `refs/remotes/origin/*`(push したブランチぶん) | 任意の purely-local な workspace |

タスクA の着地 question に人間が答えた瞬間にタスクB が同じ workspace で走っていれば、B の解放で不変
条件が落ちる —— 無実のセッションの quarantine である。したがって**盤面が workspace の ref を書いたら、
その時点でスナップショットを取り直す**。

**取り直すのは盤面が実際に書いた ref の行だけである(外科的な再基準化)。** 全 ref を撮り直すと、
その瞬間までに worker が動かした ref も新しい基準に含まれてしまい、解放時の比較が素通りする ——
違反を飲み込む静かな穴になる。しかも最も起きやすいのが registry clone(人間面からの registry 編集が
`refreshRegistryForWrite` を撃つ)であり、**唯一の保護 workspace で不変条件が最も弱くなる**。書いた ref は
どの経路でも **N 本だが確定している**(registry の fetch は `REGISTRY_BRANCH` だけ、`update-ref` は
`refs/heads/<REGISTRY_BRANCH>` だけ、PR 昇格の push は `refs/remotes/origin/task/<id>` だけ、
`mergeTaskToProtected` は保護ブランチだけ、`publishWorkspace` は push したブランチぶんの
`refs/remotes/origin/*`)ので、外科的に書けないケースは無い。全 ref のスナップショットは
pickup の1回だけが撮る。

`publish` だけが N > 1 になる(ADR 0066 決定4 が本テーブルへ足した6行目)。撮り直す先が確定しているという
根拠は変わらないが、**確定させる場所が要件になる**: publish は push の直前に `refs/heads/*` を読み、その集合を
そのまま「自分が書いた ref」として盤面へ渡す。事後に checkout を覗いて `refs/remotes/origin/*` を列挙し直す
綴りは採れない —— worker は event loop に縛られない別プロセスなので、push から列挙までの窓で偽造した
remote-tracking ref が「盤面が書いた」に化け、下の「静かな潜在バグ」がそのまま戻る。

**成功したときにしか撮り直してはならない**のも同じ理由による。拒否や push 失敗の後に撮ると、その窓で
偽造された ref を基準へ迎え入れることになる(失敗した publish は `remote remove` で巻き戻るので、撮り直す
対象もそもそも残らない)。

`refs/remotes/*` を検査対象から外して「盤面は使う直前に必ず fetch する」に頼る案も採らなかった。安全性が
**コード全体に散った性質**に依存し、将来 fetch を挟まない読み口が1つ足された瞬間に静かに崩れるためで、
ADR 0052 が「宣言を clone の実態から推測しない」を選んだのと同じ形の危険である。再基準化の**呼び忘れは
静かに壊れない** —— 忘れた経路は誤検知として quarantine を立て、registry の fetch は読み取りのたびに走る
ので即座に露見する。

### 5. 検査の位置 —— pickup の最後と、`releaseTree` の直後

```
pickup (prepareWorkspaceAtPickup):
  宣言の突き合わせ → refreshWorkspace → ensureTaskBranch
  → スナップショット           ← ここ。worker に手渡した瞬間の状態が基準になる

release (releaseWorkspace):
  releaseTree                  ← HEAD 検査 + WIP コミット(自分のタスクブランチへ)
  → スナップショット比較        ← ここ。worker のセッションが終わった直後
  → refreshWorkspace / merge back / parkOnProtectedBranch   ← 盤面が他の ref を書き始める
```

`refreshWorkspace` が `refs/remotes` を動かすので、スナップショットは fetch の**後**でなければならない。
比較は盤面自身の書き込みの**前**でなければならない —— 順序を誤ると盤面が自分の不変条件を踏んで自分を
quarantine する。

**WIP コミットは撃つ。** issue 本文の「WIP の通常処理を続けない」から意図的に外れる。WIP コミットの
着地先は worker の唯一の可変 ref であり、不変条件と直交する。成果を失わなければ人間は `git log` で
worker が何をしたかを読める。そして解除の検証は `verifyWorkspaceClean`(ツリーがクリーン)なので、
退避を飛ばすと人間は ref を戻すだけでなく worker の残骸の処分まで判断しないと答えられなくなる。WIP
コミットは元々「エージェントの善意に依存しない機械的退避」であって、内容の正当性の承認ではない。

### 6. スナップショットは `workspace_state` の列に置く

制約が3つある —— 盤面の再起動を跨ぐこと(watchdog / 再起動の失敗経路も `releaseWorkspace` を通る)、
盤面が取り直せること、そして **worker が書ける場所であってはならない**こと。

`refs/tidepool/snapshot` のような git の ref に置くのは**自己矛盾**である(不変条件の基準を、その不変
条件が見張っている相手が書ける場所に置くうえ、決定2 の集合一致の下ではその ref 自身が検査対象に入る)。
イベント payload は、追記専用の監査ログを「今の状態」の保存に使うことになり、しかも再基準化のたびに全 ref
の写像が積まれてタスクブランチは削除されないので単調に育つ —— イベント履歴は判断と観測の記録であって
状態のキャッシュではない。`workspace_state` は既に「workspace 単位の、盤面側が持つ状態」(`needs_human`)
のテーブルであり、意味論が一致する。キーが workspace 名なのも、再基準化の5経路が「どのタスクが走って
いるか」ではなく「どの workspace を触ったか」しか知らないことと合う。

値は `git for-each-ref --format='%(objectname) %(refname)'` のソート済み出力をそのまま1本のテキストと
して持つ。比較が文字列比較で済み、決定2 が要求する「動いた ref の名指し」が行差分でそのまま取れる。
symref の行だけは objectname ではなく `symref=<指し先>` を持つ(ADR 0081 — 解決値は指し先の ref と
連動して動くため、保存すると二重計上になる)。

**スナップショット未設定(NULL)の分岐は書かない。** 移行の瞬間に `in_progress` なタスクは高々1つで、
当たっても quarantine が1枚立って人間が30秒で答えるだけである。一方 `NULL = 検査スキップ` は静かな穴で、
将来 pickup を経ない解放経路が足されたときその経路では不変条件が黙って走らなくなる。分岐を書かなければ
NULL は自然に「基準と現在が一致しない」= 違反に落ち、fail-closed 側に倒れる(ADR 0028 の「fail-closed は
可視化とセット」と同じ姿勢)。

### 7. quarantine の解除条件は拡張しない

ref が元へ戻っていることは要求しない。既存の検証条件(registry に存在し、ツリーがクリーンで、盤面の
状態パスと重ならない)が測っているのは「**資源が使えるか**」であって「原因が取り消されたか」ではない
—— ツリーが dirty な workspace は次のタスクを走らせられないが、ブランチが1本増えた workspace は完全に
使える。

そして復旧を要求すると、人間の正当な修理が「**動いた ref のほうが正しいので、そのまま受け入れる**」で
あるケースを塞ぐ。解除後にスナップショットを取り直す必要も無い —— 次の pickup が常に新しい基準を取る
ので、古い基準が残って同じ quarantine が再発することはない。

## なぜ今か —— 観測された痛みは1件も無い

正直に置く。**「他の ref を書き換えた worker」の観測は今日まで1件もない。** #234 自身の観測(別ブランチ
への移動)はケース1であり `releaseTree` が既に捕まえる。#228 の観測(自分のタスクブランチへの
`git merge --ff`)は本不変条件の下で**合法**であり、しかも ADR 0053 決定1 が fork 元を系譜から決めた
以上、あの操作をする**動機そのものが消えている**(ADR 0053 決定4 が「検知しない」と決めたのはこの
理由による。本 ADR とは重ならない —— 土台の移動を捕まえるには保護ブランチとの merge-base の不変性が
要り、それは ADR 0023 が降りた「fork 事実の記録」へ一歩戻る)。

「observed pain over speculation」を素直に適用すれば、答えは「足さない」に倒れる。それを打ち消したのは
**壊れ方の静かさ**である。

- **ADR 0053 が保護ブランチ以外の ref にも盤面の正しさの荷重をかけた。** 祖先のタスクブランチは統合幹で
  あり、worker がそれを動かせば親の統合復帰は嘘の土台の上に立つ。しかも動かされたことはどこにも現れない
  —— #228 が見つかったのは worker が自分で decision log に書いたからである
- **その構造はまだ一度も実運用を通っていない。** #220 / #228 の実環境動作確認は ADR 0053 の実装**前**の
  観測であり、「痛みが観測されていない」の一部はそれを反映しているにすぎない
- **観測された2件は同じ族である。** 個別の操作は違っても、「worker が自分の git 状況を自力で修復する」
  という挙動は短い試行の中で2回出ている
- **既存の潜在バグを1つ閉じる**(上の `refs/remotes` 偽造 → 無実の次セッションへの誤帰属)

判断基準は件数ではなく、ADR 0023 が毎回解決を選び ADR 0052 が宣言と実態のずれを quarantine にしたときと
同じ「静かには壊れないか」である。素通りするケースの壊れ方は、親の統合復帰が誤った土台の上で成功し、
誰も気づかない、という形をとる。

## Considered options

- **保護ブランチだけを守る**(issue のケース3 が明示的に問う分岐)—— ADR 0023 が宣言した境界(保護
  ブランチは「worker が直接書き込んではならない対象」)をそのまま執行するだけなので、新しい主張を
  1つも足さない。しかし ADR 0053 の下では祖先のタスクブランチが保護ブランチと**同じだけ荷重を持つ**
  ため、守れる範囲が今日の正しさに届かない。
- **荷重のある ref だけを列挙する**(保護ブランチ + `refs/heads/task/*`)—— 誤検知面がほぼ無く、人間の
  スクラッチブランチも registry clone の衝突も起きない。決定1の「列挙は黙って古くなる」と ADR 0023 の
  「`branch` は参照」の2点で退けた。
- **`git switch` / `git checkout` をコマンド allowlist で禁止する** —— issue の Non-goal がそのまま
  理由である。`REVIEW_BASH_WRITE_DENIALS`(`src/claude-worker.ts`)が review 専用に留まっている経緯と
  同じく、`sh -c` で抜けられる。守りたいのは操作の列ではなく最終的な Git 状態である。
- **`refs/remotes/*` を見張らず、park の直前に必ず fetch する** —— 再基準化の経路が5から2へ減り、
  「remote-tracking ref は盤面のキャッシュであって誰の領土でもない」という筋も通る。決定4 の理由で
  退けた(不変条件の文が literally true でなくなり、安全性がコード全体に散った性質に依存する)。
- **セッション中は盤面自身の書き込みを直列化する** —— ADR 0052 が並行着地を「黙って上書きせず、再試行
  可能な失敗にする」形にしている姿勢とは整合する。しかし slot=1 で常に何かが走っている以上、registry
  編集がしょっちゅう拒まれる。
- **違反したセッションでは WIP コミットも撃たない**(issue 本文の文言)—— 決定5 の理由で退けた。
- **quarantine の解除に ref の復旧を要求する** —— 決定7 の理由で退けた。
- **現行の境界で走らせ続け、実際に他の ref が動く事件が出てから設計する** —— この repo の
  observed pain over speculation の既定の答えであり、真剣に検討した。「なぜ今か」の4点で退けた。
