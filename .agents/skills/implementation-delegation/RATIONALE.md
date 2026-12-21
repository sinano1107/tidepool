# 選定規則の根拠（2026-12-22 時点）

[SKILL.md](SKILL.md) を改訂するときの資料。委任先を選ぶだけなら読まなくてよい。

## 規則ごとの根拠と見直す条件

| 規則 | 根拠 | 見直す条件 |
|---|---|---|
| Sonnet 5.6 を、1モジュールに閉じた通常の作業まで使う | FrontierCode 2.0 の `medium` で Sonnet 5.6 は 47%、Opus 5.6 は 56%、前の主力の Opus 5.5 は 31% [A]。Anthropic のモデル選定表は、範囲の明確なバグ修正とコード生成に Sonnet 5.6 を置く [B] | Sonnet で実装した ticket のレビューで、推論の誤りが繰り返し見つかる |
| Terra 6.1 は小修正に留める | OpenAI の選定ガイドは「既存ソフトウェアの修正」の釣り合いの列に Sol `medium`、低コストの列に Terra `medium` を置く [C]。Terra 6.1 のコーディングの測定値は見つからなかった | Terra の新世代か、Sol と並べた測定値が出る |
| 廉価の推論の誤りは、effort でなくモデルを上げる | Sonnet 5.6 は FrontierCode 2.0 の `xhigh` でも 52.1% で、Opus 5.6 の `medium`（56%）に届かない [A] | 廉価の高い effort が、主力の `medium` を上回る |
| 失敗を確認不足と推論の誤りに分ける | 読み飛ばしやテストの未実行なら effort を、材料がそろったうえで誤ったならモデルを上げる、という Anthropic の指針 [D]。Codex への適用は類推 | — |
| Claude は Fable より先に Opus の `max` | FrontierCode 2.0 で 57.6% 対 50.2%（ともに `xhigh`）、Terminal-Bench 4.1 で 73.0% 対 68.0% [A]。Fable の単価は Opus の2倍。Anthropic は、Opus の `xhigh` か `max` で足りなければ Fable へ移るよう勧める [B] | Fable の新世代が出る |
| Codex は Sol の `xhigh` の次に Astra | Astra 6.3 対 Sol 6.2 は Terminal-Bench 4.1 で 67.3% 対 61.5%、FrontierCode 2.0 で 44.1% 対 43.8% [A]。Astra の単価は Sol の4倍 | Sol の新世代が出る、または Astra の単価が下がる |
| 上位は初回に選ばない | 2026-11-19 に「複数の境界をまたぐ状態遷移」を上位の条件にしたところ、tidepool の ticket の多くが当たり、実装もレビューも上位に寄った（commit `babe7c77`） | — |
| Claude のレビューは `high` まで | Opus 5.6 の既知の問題の検出率は `low` 73.0%、`medium` 73.8%、`high` 75.5%、`xhigh` 74.3% [E]。残る見逃しには差分の外の問題が挙がるので、effort の代わりに読むファイルを名指す | effort による差が出る測定か、新世代が出る |
| Codex のレビューは `xhigh` まで | Sol 6.2 の effort ごとの検出率は見つからず、従来の上限を残した。`high` での検出率は 75.5%、適合率は 27.5% [E] | effort ごとの測定値が出る |
| 廉価で実装したら主力の `medium` でレビューする | 測定からの結論ではない。Sonnet の範囲を広げた分の保険。検出率は Sonnet 5.6 の `medium` が 70.3%、Opus 5.6 の `medium` が 73.8% と近い [E] | 広げた範囲で Sonnet の実装が安定する |

## 退けた案

- **Sol の `high` の失敗で Astra へ移る**: OpenAI の選定ガイドは高品質の列に Astra `xhigh` を置くが [C]、FrontierCode 2.0 の差が 0.3 ポイントで、単価の4倍に見合う根拠が無かった。

## 数値の読み方

- [A] の数値は Anthropic の発表値で、Astra と Sol の値も同じ表による。effort の記載が無い値は、原則として各モデルの最高の設定。
- 発表元が違う表の値は並べない。Fable 5.2 の Terminal-Bench 4.1 は [A] で 68.0%、OpenAI の発表 [F] で 65.8%。
- [E] はコードレビュー製品の会社が自社の評価集合で測った値。
- tidepool の ticket では測っていない。

## 改訂の手順

1. 提供元のモデル一覧と価格、選定ガイド、effort の指針を読み、変わった世代を確かめる。
2. 上の表を1行ずつ、見直す条件に当てる。
3. 実行環境で使えるモデルと、エイリアスの解決先を確かめる。
4. SKILL.md とこのファイルの日付、根拠、見直す条件を更新する。
5. 盤面の種の表（`src/execution-setting.ts` の `SEED_EXECUTION_SETTINGS`）との差を確かめる。種の更新には CLI の版上げが先に要ることがある。

## 出典

- [A] [Opus 5.6 / Sonnet 5.6 の発表](https://www.anthropic.com/claude-opus-5-6-and-sonnet-5-6)
- [B] [Claude のモデル選定](https://platform.claude.com/docs/en/about-claude/models/choosing-a-model) · [effort](https://platform.claude.com/docs/en/build-with-claude/effort) · [モデル一覧](https://platform.claude.com/docs/en/models/overview)
- [C] [OpenAI のモデル選定ガイド](https://developers.openai.com/api/docs/guides/model-selection?site_locale=en) · [価格](https://developers.openai.com/api/docs/pricing)
- [D] [Claude Code でのモデルと effort の選び方](https://claude.com/blog/claude-model-and-effort-level-in-claude-code)
- [E] [CodeRabbit のレビュー測定](https://www.coderabbit.ai/blog/claude-opus-sonnet-5-6-code-review)
- [F] [GPT-6.3 Astra の発表](https://openai.com/index/introducing-gpt-6-3-astra/)
- 実行環境: [Claude Code のモデル設定](https://code.claude.com/docs/en/model-config) · [サブエージェントのモデル](https://code.claude.com/docs/en/sub-agents#choose-a-model)
