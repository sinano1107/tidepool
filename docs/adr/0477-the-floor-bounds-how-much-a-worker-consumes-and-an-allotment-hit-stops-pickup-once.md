# 床は worker が消費する量も縛り、取り分に当たった session は pickup を1回だけ止める

**Status 追記: 決定6 の「取り分に当たった」の読み方と、当たっても停止を立てない場合を定めた(2026-12-20、issue #4475)。** メモリは、容器自身の `memory.events` の `oom` と `oom_kill` がどちらも増えたか、`max` が増えてその時点の `anon` + `shmem` が `memory.max` の9割以上であること。process の数は、`pids.events` の `max` が増えたこと。`oom_kill` だけなら親の cgroup かホストのメモリ不足による kill で、この session の取り分ではない。`max` だけなら page cache が回収されただけで、何も失敗していない。`oom_kill` を待つだけでは、殺されずに止まりかけたまま残る session を見落とす。9割はコードの定数である。task が決着した後に表に出た当たりは停止を立てない —— 走らせ直す task が無く、成果はもう記録されている。実測の表は [#4475 のコメント](https://github.com/sinano1107/tidepool/issues/4475#issuecomment-7884997013)に置く。

**Status 追記: 決定3 の取り込みの上限の導き方と、決定6 の「取り分に当たった」「当たっても停止を立てない場合」を取り込みの量について定めた(2026-12-20、issue #4478)。** 記録の file(transcript・stderr・hook の台帳・subagent の台帳)は1つずつ、記録の dir のディスクの空きの 0.5% を上限にする。tip の写しは、盤面の一時置き場の空きの5分の1を上限にし、tip と未 commit の変更の写しが分け合う(写した作業は多くて5つ重なる)。どちらも session を始める時か写す時の空きから導き、MiB に切り捨てて比べる。上限で切れた記録は「無かった」の根拠にしない —— exit の読み手は読めなかった transcript と同じ欠測にし([ADR 0432](0432-recovery-that-could-not-read-a-transcript-marks-the-exit-and-a-board-call-input-drops-what-cannot-be-observed-and-explains-only-what-it-holds.md) 決定1 の「途中で切れた transcript は読めたうちに入る」は、上限で切れたものには当たらない)、Episode は切れた印を持ち、行動列も数も judge に渡さない。#4475 の「決着した後の当たりは停止を立てない」の決着は task の決着を指す: 解放が未決着の task の写しで上限を超えたら、session が終わった後でも停止を立てる。作業はまだ task の checkout にしか無いので、解放を負ったまま残し、「取り分を広げた」の受理が運んでから解く。「この task を走らせない」の受理は [ADR 0485](0485-the-board-removes-a-task-checkout-only-after-its-unrecorded-work-is-recorded-holds-it-until-the-owner-of-what-broke-redoes-and-shows-humans-only-the-record.md) 決定1・2 のとおり取り置くか持つ。決着した task の解放では、写しの上限超過はホストの故障でも名前の場所の Quarantine にしない。

2026-12-10 の grilling(issue #3130)で決定。床はこれまで、worker が**どこに**書けて何を読めるかだけを縛り、**どれだけ**使えるかは
縛っていなかった。盤面と worker は同じ uid で動き、ホストの一時置き場、ディスク、メモリ、process の数を共有している。そのため
worker 1つがそれらを使い切ると、盤面自身の作業も一緒に落ちる。悪意は要らない。worker の `TMPDIR` と cache は task temp に向いており
(ADR 0460 決定3)、正当なビルドでも埋まりうる。容器(ADR 0099)は session を殺すためだけに使われ、量の上限は決めても退けても
いなかった。実測とコードの読みは #3130 に置く。

## 決定

1. **床は量も縛る。worker の形で走る process 全体の消費で、盤面が止まることはない。** この保証は、同時に走る worker の数に依らない。
2. **ホストの量を、盤面の取り分と worker の取り分に分ける。worker の取り分は、session の取り分(worker session と Board call の1回
   ごと)に分ける。** session の取り分の合計は worker の取り分に収めるので、兄弟の session も止まらない。
   合計を収めるには同時に走る session の数が決まっている必要があるので、Board call にも全体の同時実行の上限を置く。上限は
   Board call の取り分を1回の取り分で割って導き、超えた呼び出しは空くまで待つ。待たされた Board call は遅れるだけで、失敗しない。
3. **縛るのはメモリ、process の数、session の置き場(ファイルの数を含む)、盤面が session から取り込む量(transcript・stderr・台帳
   などの session の記録と、worker tip の写し)。** CPU と通信帯域は縛らない。使い切られても遅くなるだけで、止まらないからである。
4. **session の置き場は、人間がホストを用意するときに1回作る worker の区画に置く。** 区画は盤面の置き場と別の filesystem である。
   worker の形で走る process が使う session の置き場は、すべてここに置く。ホストの一時置き場は盤面専用になる。ディスクだけは
   session ごとに切らない。一般ユーザーの盤面には、ディスクを session ごとに切る手段が無い。そして区画を共有する兄弟の session は
   今は居ない。切り方は #4471 で決める。
5. **取り分の大きさは、コードの規則が起動時にホストの大きさから導く。** 人間の設定では緩まない(床はデータに依らない、ADR 0013)。
   ディスクについては、人間が作った worker の区画の大きさが、導く元になるホストの大きさにあたる。人間が決めるのは区画の大きさで、
   取り分の値を直接書く口は無い。
6. **session が取り分に当たったら、盤面はその session を回収し、worker の取り分という資源の Quarantine を1つ立てて pickup を
   止める。** 1回当たっただけでは、取り分が小さすぎるのか session が暴走したのかを決められない。task の失敗にすると、次の task も
   同じ取り分に当たって中断され続ける。出口は2つ。
   - 「取り分を広げた」: 回答の時点で取り分を導き直し、当たった資源の取り分が広がっていなければ拒む。task は位置を変えずに `todo`
     へ戻る(ADR 0333)。
   - 「この task を走らせない」: 停止を解き、task は当たった資源を名指す failure question へ渡す。

   pickup で task の checkout を区画に作れないときも、session が走る前に区画が小さすぎると分かったのだから、同じ停止を立てる。
   Board call には走らせ直す task が無いので、出口は前者だけである。
7. **取り分を立てられないホストでは、worker の pickup も Board call も起きない。** 容器と同じ扱いで(ADR 0136 決定7)、弱い縛りへ
   黙って落ちない(ADR 0099 決定5)。
8. **床が縛るのは session 1つの消費で、session をまたいで盤面に溜まる記録の総量は縛らない。** 総量は正当な成長と区別できない。
   ホストの容量として人間が見る。書けなくなれば、盤面の記録の器の停止が受ける。

## Considered options

- **盤面の一時置き場だけを別の場所へ移す** —— ディスクの問題が移るだけである。メモリと process の数はカーネルで共有されるので、
  置き場を分けても守れない。
- **痛みの観測を待つ** —— 止まった後の片付け(quarantine の解除と記録の掃除)は、盤面の外での人間の作業になる。
- **worker の取り分だけを置き、session の取り分は置かない** —— 失敗した Board call と原因の worker がずれ、停止の帰属が決まらない。
- **取り分に当たったら task の失敗にする / 連続 N 回で止める** —— 取り分が小さいと全 task が中断され続ける。N には根拠が無い。
- **盤面に root の補助を持たせて、ディスクを session ごとに切る** —— 盤面の権限の扱いは、盤面と worker の身元をどう分けるかの一部
  なので、#4471 で決める。
- **session の置き場をすべて大きさを決めた tmpfs にする** —— 権限は要らないが、task のファイルがすべて RAM に載る。

並列化(#4469)は決定1と決定2の形を変えない。worker session の取り分は、worker の取り分から Board call の取り分を引いた残りを slot の数で割って導かれる。
