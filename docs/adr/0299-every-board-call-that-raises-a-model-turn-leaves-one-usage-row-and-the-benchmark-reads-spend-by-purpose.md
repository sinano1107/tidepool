# 盤面が model turn を立てる Board call は呼び出し1回 = 1行で usage を残し、ベンチマークの費用は支出の目的で分けて読む

**Status 追記: 決定1・2 の用途に「会話の文」が1つ増える。支出の目的は人間面に置く([ADR 0552](0552-the-decision-log-is-read-as-one-conversation-per-root-whose-messages-are-written-when-a-session-ends-and-reading-advances-only-over-what-was-shown.md) 決定5、2026-12-30、issue #5247)。**

2026-10-22 の triage → grilling(issue #2447)で決定。ベンチマークの走行の記録(spec #2439 / ADR 0298)は課題の費用を
`worker_exited.usage` から積むが、盤面自身の Board call の usage は翻訳(`translation_calls`、ADR 0296 決定5)を除いてどこにも残らず、
runner が受け取った usage を client が捨てていた。判断の段の行だけを替えた2走行は、振り返りの model が替わるのに費用の列が同じになる。
呼び手と書き先の `file:line`、使用量の TUI の実測は #2447 のコメントに置く。

## 決定

1. **盤面が model turn を立てる Board call は、種類を問わず呼び出し1回 = 1行で usage を残す。** 答えを取りに行く8用途(翻訳・下書き4・
   振り返り3)と、model turn を立てる probe(認証の検査と model probe、Claude と Moonshot)。`-p /usage` の ping は model turn を立てない
   (cost 0 / num_turns 0)ので行を持たない。probe を外す案は退ける —— 1回の上限は回数を抑えず、認証 probe は使用量を読めないまま候補の
   ある poll のたびに撃ち、Moonshot は従量課金である。揃えて壊れるものは無い。
2. **置き場は1つの表 `board_calls` で、`translation_calls` を畳む。** 行は用途・Provider / model / effort・token 4欄・費用(null は
   測れない)・作成時刻を持ち、断片数は翻訳の行だけが持つ。Provider は probe の分 `moonshot` も取る。task は持たない(決定5)。
   ADR 0296 決定5 の「記録は cache ではない」はそのまま。
3. **CLI が usage を報告した呼び出しは、成否を問わず1行。** schema に合わない答えも、予算の上限で止まった probe もターンは走っている。
   受け取れない率は model で変わり、それは構成の比較が測る差そのもの。usage の無い呼び出し(行の拒否・401・時間切れ・spawn の失敗)は
   観測できない消費として記録の外にある。行は成否を持たない(振り返りの失敗は `*_failed` の event が持つ)。
4. **答えを取りに行く呼び出しで envelope に usage が無いなら、呼び出しの失敗にする。** 版を固定して形を門で確かめている以上、欄の欠けは
   壊れた答えであって記録の劣化ではない。判定だけ受け取ると消費が黙って抜け、0 で書くと ADR 0296 決定5 が避けた偽のゼロになる。判定は
   runner の1箇所に置く。probe には当てない —— 401 や行の拒否の envelope に usage が無いのは観測の答えそのもので、行を書かずに読み続ける。
5. **ベンチマークの費用は支出の目的で分けて読み、どの task に付いたかでは分けない。** 課題は2種類 —— 期待解で対処を決める仕事の課題
   (宣言が `task`)と、最適化プロセスを走らせてその判断を読む最適化の課題(宣言が `interview`、今は Interview だけ)。課題の行の費用は
   どちらも、課題の木の session から記録から学ぶもの(RCA・記憶と routing の修理子)を除いた分で、仕事の課題では仕事の支出、最適化の
   課題では最適化の支出として読む。記録から学ぶ支出(振り返り Board call・meta-review・RCA・修理子)、人間面(下書き・翻訳)、観測
   (probe)は走行の節に用途と task の種別ごとに置く。Board call を課題の木に紐づける案は退ける —— 課題の木を足す今の算出は Board call を
   考えずに作られた形で、README の人間の手順(異議)の数で増減する学びの支出を対処の費用に混ぜる。同じ理由で RCA と修理子の session も
   課題の行から外す。所要時間は分けない —— 着地は付帯子を待つ(ADR 0092)ので、RCA の時間は実運用でも対処の時間に入る。
6. **行を書くのは Provider に依らない呼び手で、client は usage を返すだけ。** Codex の client(#2417)は費用 null で同じ表に乗る。

## 帰結

- 使用量の読み取りの TUI は起動のたびに quota の確かめ(`max_tokens: 1` の `messages.create`、binary の読みでは haiku 系)を1回撃つが、usage をどこにも
  報告しないので行にできない(2.1.300 / 2.1.308 で実測、固定版 2.1.286 は未測)。headless の `-p "/usage"` は model を呼ばないので、
  #2010 の置き換えでこの欠けごと消える。
- ベンチマークの記録は「usage の無い呼び出しと、使用量の読み取りの quota の確かめは含まない」と書く。
- settings の translation spend は用途が翻訳の行だけを読む。Board call 全体の費用の面は足さない —— 読み手がいない。
- meta-review の worker の費用は、決定5 の走行の節で初めて記録に載る(課題の木の外にあり、どこにも足されていなかった)。

## 退けた案

- **ベンチマークの記録に「Board call の消費は含まない」と書くだけにする** —— 判断の段の行だけを替えた比較が差ゼロになる。
- **結果の event の payload に usage を足す** —— 5種類以上の event に散り、下書きは event を持たず、起草の成功の event は task を持たない。
- **翻訳の表の隣に別の表を置く** —— 同じ形の表を読み手が2本足す。

## 追記(2026-10-22 の triage、issue #2493)

決定5 の「記録から学ぶもの」は task 自身の種別で判定し、祖先では判定しない。RCA・学びの task の下に立つ work の修理子(RCA の所見の行への
異議が立てるものも、RCA が行為として立てるものも)は、最も近い work の祖先のブランチから fork してそこへ帰る(ADR 0283 決定2)ので、成果物を
直す対処として課題の行に残る。祖先で外すと、RCA が対処として立てる修理子まで学びの支出に入る。

## 追記(2026-10-23 の triage、issue #2486)

決定3 の「usage の無い呼び出し」は封筒に usage の欄が無いことではなく、**turn が走らなかった構造化された証拠**(行の拒否の 404 /
`claude_code_version_too_old`・401・上限到達による中断の 429)で判定する。404 の封筒は usage の欄を 0 で埋めて届き(2026-10-01 実測、#1249)、401 は runner のテストが usage 欄つきの形を釘付けしている(実測の
401 封筒の欄は ADR 0070 に無い)—— どちらも行にしない(実装済み)。429 も同じ族で、ADR 0104 決定2 が認める確定的な証拠(`api_error_status: 429`)であり、答えを取りに行く呼び出しも probe も
行を書かない。全 0 の usage や `num_turns` の値からは判定しない(ADR 0104 の線)。行を残す案は退ける —— 表の定義は model turn を立てた
呼び出しで、429 の封筒は `duration_api_ms: 0`(2.1.241 の実測 fixture)で turn が走っていない。固定版の適合試験も 429 の result 行を
「result line usage」の面として合格にしていない。この追記は Claude CLI の封筒の話で、Codex の答えを取りに行く runner(#2417)に上限到達の
構造化された証拠は無く、そこで行を書くかは #2417 で決める。worker 側が 429 session の
`worker_exited.usage` に 0 を書くのは別の記録(slot を握った session の消費、途中の 429 は前の turn の消費を運ぶ)で、先例にしない。
固定版 2.1.286 の `-p --output-format json` の 429 封筒は未観測で、binary の構造(result の object は1箇所で組まれ `api_error_status`
を載せ、headless の loop は `json` と `stream-json` を同じ流れから読む)からの推論である。
