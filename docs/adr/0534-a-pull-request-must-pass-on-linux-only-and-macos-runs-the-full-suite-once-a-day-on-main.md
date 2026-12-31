# PR で確かめるのは Linux だけにし、macOS は main の先端で1日1回 full suite を走らせる

2026-12-27 の triage(issue #5327)で決定。[ADR 0155](0155-the-full-suite-is-checked-on-ci-for-ubuntu-and-macos-not-in-the-local-implementation-flow.md) は、CI の test ジョブを ubuntu と macOS の両方で、すべての PR の必須にした。その後、盤面は最新の
保護ブランチと組み合わせた CI が緑の PR だけを、1本ずつ走らせ直して merge するようになった([ADR 0529](0529-a-merge-is-pinned-to-the-head-and-protected-branch-its-ci-tested-and-a-stale-pair-is-caught-up-and-retested.md) 決定1・4)。CI 1周の長さが、ほぼそのまま
着地の速さになる。GitHub の macOS の同時実行は5本までで、1つの run が5本を使い切るので、run が重なると macOS の所で1列に並び、1周は約3倍に
延びていた。測定は #5327 に置く。

## 決定

1. **PR と main への push の CI は Linux だけで走らせ、macOS の test ジョブは置かない(ADR 0155 決定1 の「2本とも必須」を置き換える)。** 盤面と
   worker が動くのは Linux の上である([ADR 0100](0100-a-board-on-its-owners-mac-runs-inside-a-linux-vm-and-host-form-is-orthogonal-to-platform.md) 決定2・6)。macOS でだけ落ちるもので困るのは、主に手元の Mac での開発で、merge を待たせる理由にならない。
   full suite の合否を CI で確かめ、実装の流れでは流さないことは変わらない。
2. **macOS は、main の先端で1日1回 full suite を走らせて拾う(ADR 0155 決定3 を置き換える)。** ADR 0155 が退けたのはこの Mac での任意実行で、
   理由は流されない日に何も拾われないことだった。定期実行はこれに当たらない。main が進んでいない日も飛ばさない —— runner の image の変化でも
   赤くなり、枠はほかに使い手がいない。
3. **落ちたら別の runner で1回だけ試し直し、それも落ちたときだけ issue で知らせる。** macOS だけが赤かった run の多くは、再実行で緑になった。
   1回の赤で知らせると flaky のたびに issue が立つ。前に立てた issue が開いていれば、新しく立てずにコメントを足す。
4. **赤い定期実行は赤のまま終え、盤面の側では何もしない。** 盤面が保護ブランチの CI を読む GraphQL の `statusCheckRollup` には、`schedule` と
   `workflow_dispatch` の run の check が入らない(公開 repo の失敗した run で確かめた)。よって [ADR 0516](0516-a-red-ci-on-the-boards-pr-is-rerun-once-checked-against-main-and-then-repaired-by-the-roots-executor-at-most-twice.md) 決定3 は、これを main の赤と読まない。

## 引き受けること

- macOS でだけ落ちる変更に気づくのが、最大で約1日遅れる。原因の commit は、その日に入ったものの中から探す。
- 定期実行そのものが動かなくなっても、知らせは出ない。困るのは手元の Mac での開発だけなので、監視は足さない。

## 退けた形

- **macOS のジョブを PR に残し、必須にしない** —— 盤面は PR の check が全部終わるまで待つので、待ちは減らない。
- **main への push からだけ外す** —— PR 同士は1列のまま残る。
- **shard の数を変える** —— 要る枠の合計が変わらない。退けたのは PR の待ちを減らす手としてで、1日1回の run が1本の時間の上限に収まるように
  割り直すことは妨げない(2026-12-31 に5つから10にした)。
- **枠を増やす** —— macOS の5本の上限は Free から Team まで、larger runner でも同じで、上がるのは Enterprise だけである。
- **macOS の CI をやめる** —— 手元の Mac でだけ壊れたことに、誰かがそのテストを流すまで気づけない。
