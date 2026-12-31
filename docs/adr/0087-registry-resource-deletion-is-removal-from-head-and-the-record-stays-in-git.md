# registry リソースの削除は HEAD からの除去であり、記録は registry の git が保つ

**Status 追記: 決定2 の「profile に列挙されているだけの … workspace は消せる」の workspace の半分は当たらなくなる —— profile は workspace を列挙しない。agent の半分はそのまま ([ADR 0384](0384-a-child-shares-its-parents-workspace-and-work-in-another-workspace-becomes-a-root-whose-origin-delegates-only-when-it-is-plan-work.md) 帰結、2026-11-20、issue #1796)。**

**Status 追記: 決定3 の消せない資源から「盤面自身の registry clone」が外れる —— registry clone は workspace にならず、削除の扉が当たる entry が無い。盤面のポインタが指す先の規則はそのまま([ADR 0377](0377-the-registry-clone-is-not-a-workspace-it-is-a-fixed-point-no-workspace-may-overlap-and-the-registry-floor-is-keyed-by-repository-identity.md) 決定1・8、2026-11-15、issue #3178)。**

**Status 追記: 決定2 の拒否の理由に、その名前を名指す Quarantine が開いていて基準の行を持つ workspace が足される。決定4 の「workspace の削除は registry エントリだけ」は、基準の行と sparse の pin も消す(ADR 0351 決定7 から)。決定6 の「記録は registry の commit のみ」に、行を持たない名前の削除が閉じた Quarantine の event が足される([ADR 0373](0373-the-acceptance-of-a-quarantine-only-confirms-that-every-ref-equals-the-baseline-moved-refs-are-restored-by-the-board-and-only-lost-refs-enter-the-baseline-through-a-named-option.md) 決定14、2026-11-15、issue #3178)。**

**Status 追記: 決定5 の流用の条件に、完成した checkout であることが足される —— 規約パスに在ることも `origin` の一致も、作成が済んだことを示さない。盤面が作る checkout は隣の一時ディレクトリで完成してから規約パスへ rename し、既にあるものは自分の git ディレクトリを持ち、bare でも shallow でもなく、HEAD が commit のあるブランチの上にある(create は `main` も持つ)ときだけ流用する。拒否が register モードを案内するのは、register モードも通る形だけになる([ADR 0401](0401-a-death-between-an-outside-write-and-its-record-needs-only-the-post-crash-minimum-fail-closed-no-wrong-record-and-a-named-exit.md) 決定1 の最低線から、2027-01-01、issue #2773)。**

issue #205 のグリリング(2026-08-18)で決定。workspace / agent / authority profile を人間面から消す手段が
無く、うまく働かなかった agent や実験用に作った workspace が registry に残り続ける煩わしさへの回答。
リネームはこの決定の対象外 —— agent は ADR 0019 が「新名で作成し旧名を削除」と答え済みで、workspace /
profile のリネームは痛みが観測されていない(観測されたら別 issue)。

## 決定

1. **削除は registry の committed main からエントリを除去すること**であり、無効化フラグ(`retired: true`
   のような残置)ではない。記録は消えない —— registry は git リポジトリであり、過去タスクが参照する agent
   本文は commit 指定で読まれる(ADR 0020 / `agentBodyAtCommit`)ので、HEAD から消えても履歴参照は壊れない。
   Memory の「削除は無く無効化のみ」は DB 内エントリの線であって、git 自体が履歴を持つ registry には
   フラグを重ねない。削除後の同名再作成は転生(ADR 0019)の抜け道になりうるが、手作業の `git rm` にも同じ
   穴は既にあり、v1 は門を足さない(記録として残す)。
2. **参照中のリソースは扉で拒否する。** 未決着タスクが assignee / workspace として参照している agent /
   workspace は消せない(参照している件数を返す —— 先に cancel か再割当が筋)。いずれかの agent が
   `authority` で参照している profile も消せない(現状その解決失敗は quarantine ではなく素の失敗に落ちる
   穴なので、門で塞ぐのが唯一の安全側)。profile の `assignable_to` / `allowed_workspaces` に列挙されている
   だけの agent / workspace は消せる —— 列挙は許可先であり、存在しない名前が残っても許可先が1つ消えるだけで
   無害。ADR 0019 の「余波は quarantine が受け止める」は帯域外の手作業の安全網であり、人間面の扉は事故を
   作らない門である。
3. **消せない資源**: 盤面自身の registry clone(保護剥奪と同じく永久に拒む)、盤面の既定 agent と既定
   workspace(既定はポインタなので、指し先を消せば未指定タスク全部が止まる)。
   **訂正(2026-08-25 / issue #376)**: この3つは列挙ではなく**規則**として読む —— 消せないのは
   「盤面のポインタが指す先すべて」であり、盤面の第3のポインタである Auditor(CONTEXT.md「Auditor」、
   既定名 `fugu` — ADR 0089)も入る。Auditor の解決失敗は quarantine が受け止めるので決定2の profile
   の穴とは違うが、扉が意図的に quarantine を作ることの根拠には決定2自身がしていない。起票時は実
   registry に auditor が無く縁のケースだったが、種まき(ADR 0089 / issue #365)が auditor を必ず
   載せるようになったので、門は新規盤面すべてに効く。
4. **workspace の削除は registry エントリだけ。** ホスト上の checkout(決着後も残るタスクブランチ = 差分の
   恒久記録を含む)と GitHub 側のリポジトリは触らない。応答は checkout の残る場所を明示する。
5. **作成扉の孤児流用の門を締める。** clone / create モードは規約パスに既にあるディレクトリを「前回失敗の
   孤児」として中身を見ずに流用していたが、削除済み workspace の checkout が残っていると同名で別 repo を
   clone しても古い checkout を静かに採用する。流用は**要求と整合するときだけ** —— clone は `origin` が
   要求 repo と一致するとき、create は `origin` を持たないとき —— に限り、それ以外は checkout の場所を
   名指しして拒否する(register モードで拾うか帯域外で片付ける)。削除とは独立に価値がある(手作業で
   エントリを消した後も同じ事故が起きる)。
6. 記録は registry の commit のみ(作成・編集と同じ)。扉は WebUI のみ(ADR 0088)。

## Considered options

- **削除時に checkout も消す / `<name>.deleted-<日時>` へ退避** —— 前者はタスクブランチの恒久記録を壊す
  破壊的操作、後者は非破壊だがディスクに増え続ける。名前の再利用事故の実体は「中身を見ない流用」なので、
  そちらを直す(決定5)。
- **参照中でも消して quarantine に任せる** —— ADR 0019 の線だが、扉から意図的に事故を作る形になる。

## 追記(2026-09-12 / issue #540)

決定3 の規則に例外が1つ — 組み込み agent(ADR 0117)を shadow している同名エントリは消せる。消えても組み込みに落ちるだけで、
ポインタの指す先が失われる事故にならない。
