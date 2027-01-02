import { selectWeightedCardMinimizingRepeat } from '@/lib/gacha'
import { normalizeDropRate } from '@/lib/card-utils'
import { type Result, ok, err } from '@/types/result'
import { logger } from '@/lib/logger.server'
import { reportError } from '@/lib/sentry/error-handler'
// ガチャはカード付与と履歴記録を同じ PostgreSQL トランザクションへ閉じ込める。
// #708 以降は PlanetScale のversioned gacha transaction RPCが唯一の実行経路であり、
// 関数欠落時に非原子的な複数クエリへ縮退させない。
import { getDb } from '@/lib/db/client'

import { withDbRetry } from '@/lib/db/retry'
import {
  getSqlState,
  isPgFunctionNotFoundError,
  isPgMissingNamedColumnError,
  isPgMissingTableError,
} from '@/lib/db/errors'
import { and, count, desc, eq, inArray, isNotNull, } from 'drizzle-orm'
import {
  cards as cardsTable,
  gachaHistory,
  gachaHistoryEventTombstones,
  streamerAdditionalGachaRewards,
  streamerAdditionalGachaRewardsWithGuarantee,
  streamerAdditionalGachaRewardsWithPackNames,
  streamerEventSubGachaRead,
  streamers,
  userCards,
} from '@/lib/db/schema'
import { CARD_ISSUANCE_MESSAGES } from '@/lib/card-issuance'
import { resolveEffectiveRewardPackNames } from '@/lib/validation/collection-name'
import {
  GUARANTEE_COLUMN_NAMES,
  normalizeStoredGuaranteedCount,
  normalizeStoredGuaranteedRarities,
} from '@/lib/validation/gacha-guarantee'
import { buildPackScopePredicate } from '@/lib/collections/pack-scope'
import { computeEffectiveWeights, resolveRarityWeightsForPool } from '@/lib/rarity-weight-calculator'

export interface GachaCard {
  id: string
  name: string
  description: string | null
  image_url: string | null
  // #899: 余白（fit）モードの余白色（overlay 表示で object-contain + 背景色に使う）
  image_padding_color?: string | null
  // migration 00048 で固定 CHECK は撤廃され、配信者定義のカスタムレアリティを
  // 許可している。PG 経路の schema.ts も text として扱うため、旧4種 union に
  // 狭めると正しい DB 行を型上だけ拒否してしまう。
  rarity: string
  drop_rate: number
  max_issuance_count?: number | null
  // Issue #948: 獲得カード自身が属するパック名（未分類カードは null）。
  // チャット通知 {packName} を抽選スコープでなくカードの実パックから解決する
  // ために追加した additive field。旧 outbox payload では undefined。
  collection_name?: string | null
}

/**
 * パック内レアリティ自動配分(Issue #579, #576 フェーズ2)に必要な、配信者の
 * レアリティ重み設定。executeGachaWithoutRepeatProtection に collectionName と一緒に渡し、抽選プールが
 * 特定パックに絞られている場合のみ effectiveWeight 計算に使う。省略時/各
 * フィールドが undefined の場合は resolveRarityWeightsForPool が安全側
 * (手動モード維持 or グローバル配分)にフォールバックする。
 */
export interface RarityWeightsDrawConfig {
  rarityWeightsScope?: string | null
  rarityWeights?: Record<string, number> | null
  packRarityWeights?: Record<string, Record<string, number>> | null
}

/**
 * EventSub用ストリーマー情報（チャット通知設定を含む）
 * executeGachaForEventSub でストリーマークエリを1回に統合するために使用
 */
export interface EventSubStreamerInfo {
  id: string
  chat_announcement_enabled: boolean
  chat_announcement_template: string | null
  chat_announcement_multi_template: string | null
  chat_announcement_multi_show_cards: boolean
  // Issue #597: {packName} プレースホルダでデフォルト(未分類)パックの表示名
  // オーバーライドとして使う(#554 の default_card_pack_name)。raid gacha 経路
  // (executeGachaForRaidEvent)はパックに絞られることが無いため未取得のまま
  // (undefined)でもよいよう optional にする。
  default_card_pack_name?: string | null
  // 20261221120000: チャット通知の生成文言に使う配信者ロケール。outbox payload では
  // SQL trigger が streamers.locale をスナップショットする。旧payload・未指定は
  // 日本語へフォールバックするため optional。
  locale?: string | null
}

export interface GachaResult {
  card: GachaCard
  cards?: GachaCard[]
  userTwitchUsername: string
  rewardId?: string | null
  // Issue #597: 抽選をパックに絞った際の collection_name(DEFAULT_PACK_SENTINEL
  // を含む)。無制限抽選(パック指定なし)の場合は null/undefined。チャット通知
  // の {packName} プレースホルダ解決に使う。
  collectionName?: string | null
  /** EventSub経由の場合のみ設定。クエリ統合のためガチャ結果と一緒に返す */
  streamer?: EventSubStreamerInfo
}

function isRaidOptionsSchemaError(error: GachaReadDriverError | null | undefined) {
  // normalizePgReadError は互換的な code/message に加えて元エラーを cause に保持する。
  // DrizzleQueryError の SQL 文と cause の SQLSTATE を混ぜると別列の欠落を誤認する
  // ため、実際の postgres.js/Drizzle エラーチェーンだけを共通 helper へ渡す。
  return isPgMissingNamedColumnError(error?.cause ?? error, [
    'draw_count',
    'is_raid_limited',
  ])
}

const ADDITIONAL_REWARD_OPTIONS_UNAVAILABLE = 'Additional reward options unavailable'

/**
 * execute_gacha_transaction RPC (migration 00070, RETURNS JSONB) の戻り値の形状。
 * plpgsql 側の jsonb_build_object が返すプレーンオブジェクトで、PostgREST .rpc() の
 * data と pg 直結(postgres.js)の rows[0].result は同一形状になる(#573)。
 * 3キーとも「返らないことがある」(例: is_duplicate:true の early return では
 * limit_reached / history_id が無い)ため全て optional。既存コードも
 * rpcResult?.is_duplicate / rpcResult?.limit_reached と optional アクセスで
 * 消費しており、この型はその実態を明文化したもの。
 */
interface GachaTransactionRpcResult {
  is_duplicate?: boolean
  limit_reached?: boolean
  history_id?: string | null
  /** 最終drawだけが返す、gacha_historyからevent_id順に再構成した完全なbatch。 */
  cards?: GachaCard[] | null
}

/**
 * PlanetScale RPCのthrowを「code + message」形状へ正規化するための最小型(#573)。
 * 低レベル抽選(executeGachaWithoutRepeatProtection)は42883を必須migration不足としてfail-closedにし、その他も
 * reportError + err()へ統一して運用通知するため、この形へ詰め替える。
 * code を optional にしているのは、接続断系(CONNECTION_CLOSED 等)や
 * 非 Error オブジェクトが throw された場合に SQLSTATE が存在しないため。
 */
interface GachaRpcDriverError {
  code?: string
  message: string
}

interface GachaReadDriverError {
  code?: string
  message: string
  /**
   * 元エラー(cause チェーン全体)への参照 (Fable厳格レビュー指摘・高1)。
   * getErrorChain ベースの判定関数（isRaidOptionsSchemaError 等、
   * isPgMissingNamedColumnError / getErrorChain に委譲するヘルパー）は、
   * 渡されたエラー自身の `.cause` を辿って実際の SQLSTATE・メッセージ
   * （Drizzle にラップされた場合は cause 側にしか無い）を見つける。
   * 以前の normalizePgReadError はトップレベルの code/message だけをコピーして
   * cause を捨てていたため、正規化後のエラーを渡すと常に false になり、
   * 本番未デプロイ列の欠落時にデプロイ窓フォールバックが発動しない事故が
   * 起こりうる（getActiveCardsForStreamer と同型のバグ）。cause を保持することで
   * getErrorChain(normalizedError) が元のチェーン全体を辿れるようにする。
   *
   * #954: cards の max_issuance_count / image_padding_color / collection_name
   * 用の判定関数（isMissingCardIssuanceColumnError /
   * isMissingCardPaddingColorError / cards 側の isMissingCollectionNameColumn
   * 利用）は、列実在の実測に基づき撤去した。cause 保持の契約自体は
   * raid options 等の残存判定のために維持する。
   */
  cause?: unknown
}

/**
 * pg 直結経路のエラーを PostgREST .rpc() の error と同じ「code + message」形状へ
 * 正規化する。code は getSqlState でチェーン全体（トップレベル→cause）から
 * 最初に見つかった文字列 code を採用する（Drizzle にラップされたエラーは
 * トップレベルに code を持たないため、トップレベルのみを見ると常に undefined
 * になってしまう）。cause は元エラーそのものを保持し、呼び出し側の
 * getErrorChain ベースの判定関数（isRaidOptionsSchemaError 等）が
 * 実際の SQLSTATE・メッセージへ到達できるようにする（GachaReadDriverError の
 * doc コメント参照）。
 */
function normalizePgReadError(error: unknown): GachaReadDriverError {
  return {
    code: getSqlState(error) ?? undefined,
    message: error instanceof Error ? error.message : String(error),
    cause: error,
  }
}

/**
 * get_issued_card_counts RPC (migration 00069) の JSONB 戻り値
 * ({ "<card_id>": <count>, ... }) を Map<card_id, count> にパースする。
 * Issue #548: 旧実装の issuedCounts と完全に同じ形状を維持する。
 *
 * RPC が未デプロイ/エラー時のフォールバック(select+in→JS集計)と混線しないよう、
 * 想定外の形(null/配列/非オブジェクト)は空Mapとして扱い、呼び出し側で例外を
 * 起こさない防御的パースにする。
 */
function parseIssuedCardCountsRpc(rpcResult: unknown): Map<string, number> {
  const counts = new Map<string, number>()
  if (!rpcResult || typeof rpcResult !== 'object' || Array.isArray(rpcResult)) {
    return counts
  }
  for (const [cardId, rawCount] of Object.entries(rpcResult as Record<string, unknown>)) {
    const count = Number(rawCount)
    if (Number.isFinite(count)) {
      counts.set(cardId, count)
    }
  }
  return counts
}



function isRaidGachaActive(activeUntil: string | null | undefined, now = new Date()): boolean {
  if (!activeUntil) return false
  const activeUntilTime = Date.parse(activeUntil)
  return Number.isFinite(activeUntilTime) && activeUntilTime > now.getTime()
}

/**
 * Issue #512: N連ドローの各カードに割り当てる event_id を計算する。
 * 1枚目は eventId そのもの、2枚目以降は `${eventId}:${連番}` を使う
 * (execute_gacha_transaction RPC の event_id UNIQUE制約により1枚ずつ
 * 独立して重複検知できるようにするため)。executeGachaDraws のループと
 * countCompletedDrawPrefix の両方がこの式を使う — 別々に書くと将来
 * ズレて再開位置の判定が壊れるため、共通化して1箇所にする。
 */
function buildDrawEventId(eventId: string | undefined, index: number): string | undefined {
  if (!eventId) return eventId
  return index > 0 ? `${eventId}:${index + 1}` : eventId
}

/**
 * Issue #1301: 低レベル抽選1回分(=1枚引く)への入力。
 *
 * 旧実装は10個の位置引数を受けていたため、将来の引数追加・並び替えで
 * 「隣の引数へずれたまま型だけ合ってしまう」取り違え事故(ガチャは課金・付与の
 * クリティカルパスなので致命的)をコンパイラが検出できなかった。名前付き
 * オプションへ移行した理由は executeGachaTransactionRpcPg が既に採用している
 * 名前付き引数方針(#803)と同一で、「隣へずれた型が通ってしまう」のを構造的に
 * 防ぐ。特に rewardCost / rewardId / chatOutbox は連続した optional 引数で
 * 位置が1つでもずれると別の値として静かに受け渡されるため、この移行の恩恵が
 * 最も大きい。
 *
 * 各フィールドの意味・互換性は旧位置引数のインラインコメントをそのまま引き継ぐ。
 */
export interface ExecuteGachaParams {
  /** 抽選対象の配信者。cards / gacha_history / user_cards の両方でこのIDを使う。 */
  streamerId: string
  /** 引き換えた視聴者の Twitch user id (gacha_history.user_twitch_id)。 */
  userTwitchId: string
  /** 結果に載せる表示名。通知・overlay の表示にそのまま使われる。 */
  userTwitchUsername: string
  /**
   * EventSub の messageId 相当の一意キー。gacha_history.event_id の UNIQUE と
   * RPC の advisory lock を成立させる冪等化の鍵。手動ドロー API は毎回一意な
   * 合成ID(`manual:${uuid}`)を渡す(#661)。
   */
  eventId?: string
  /** 引き換え1回で消費した点数(gacha_history.reward_cost)。N連では1枚目だけに載る。 */
  rewardCost?: number
  /**
   * Issue #393: when set, restrict the draw pool to this card pack. NULL/undefined
   * keeps the legacy "all active cards" behavior.
   */
  collectionName?: string | null
  /**
   * Issue #1994: 報酬に割り当てられたパック集合（resolveEffectiveRewardPackNames
   * 済み・重複除去済み）。2要素以上のときだけ和集合プール経路になり、
   * collectionName より優先される。0/1要素は従来経路と同一のため、呼び出し側は
   * その場合 collectionName のみを渡せばよい（本項目は2要素以上のときだけ使う）。
   */
  collectionNames?: readonly string[]
  /**
   * レアリティ確定枠: この1枠だけ、指定レアリティのカードから抽選する（N連の末尾
   * guaranteed_count 枠に executeGachaDraws が付ける）。空/未指定は通常抽選。
   * 確定プール（availableCards のうち該当レアリティ）が空・選択不能（重み0等）・
   * limit_reached で尽きた場合は、ガチャを失敗させず通常プールへフォールバックして
   * logger.warn に残す（視聴者はポイントを消費済みで、カードを渡せない方が被害が大きい）。
   */
  guaranteedRarities?: readonly string[]
  /**
   * Issue #579 (#576 フェーズ2): パック内レアリティ自動配分に使う配信者の
   * 重み設定。collectionName が未指定の場合や手動モードの場合は無視され、
   * 従来どおり drop_rate ベースの抽選になる。
   */
  weightsConfig?: RarityWeightsDrawConfig
  /**
   * Issue #591: Twitchチャネルポイント報酬ID(streamer_additional_gacha_rewards.reward_id
   * / GachaResult.rewardId と同じ形の値、cards.id とは無関係)。execute_gacha_transaction
   * RPC経由でgacha_history.reward_idに永続化することで、Realtime broadcastが届かない
   * ポーリング経路(/api/overlay/[streamerId]/events)でも報酬別効果音ルール
   * (gacha-sound-rules.ts の targetType: 'reward', #451/#586)が発火するようにする。
   * EventSub経由(executeGachaForEventSub)のみ利用可能。レイドガチャ
   * (executeGachaForRaidEvent)はチャネルポイント報酬に紐付かないため常にundefined。
   */
  rewardId?: string | null
  /**
   * EventSub/raidのN連をtransactional chat outboxへ順番どおり組み立てる情報。
   * 手動ガチャはチャット通知対象外なので未指定のままにする。
   */
  chatOutbox?: {
    batchId: string
    drawIndex: number
    drawCount: number
    collectionName?: string | null
  }
  /**
   * Issue #1296: 呼び出し元が直前カードを取得済みなら渡す。undefined は
   * 従来の独立抽選を意味し、低レベルAPIと既存テストの後方互換を保つ。
   *
   * Issue #1300: Promise<string | null> も受け付ける。
   * executeGachaWithRepeatProtection が直近履歴readをawaitせずPromiseのまま
   * 渡し、カードプールread等の独立したreadとDB往復を重ねるために使う。
   * 低レベル側は消費点(selectCardFromPool)の直前で Promise.resolve して
   * 1回だけ解決し、それより前の早期returnでは解決を待たない。
   *
   * 反復抑制つき公開エントリポイント(executeGachaWithRepeatProtection)は、この項目を
   * Omit して型で渡させない。ただし Omit による Excess Property Check は
   * オブジェクトリテラル直書きにしか効かないため、ExecuteGachaParams 型の変数や
   * any を経由した previousCardId の偽装は型検査を通る。真正の防線は
   * executeGachaWithRepeatProtection 側で計算した previousCardId を spread の後ろに
   * 置くこと(同メソッドのコメント参照)。並べ替えないこと。
   */
  previousCardId?: string | null | Promise<string | null>
}

/**
 * Issue #1723: N連ドロー(executeGachaDraws)1回分の入力。
 *
 * Issue #1301 で低レベル単発抽選 ExecuteGachaParams へ名前付き化したのと同じ理由で、
 * N連側の入口も名前付きへ寄せる。旧実装は
 * `streamerId, userTwitchId, userTwitchUsername, drawCount, eventId?, rewardCost?,
 *  collectionName?, weightsConfig?, rewardId?` の9位置引数で、`eventId` / `rewardCost` /
 * `rewardId` が連続する optional のため、引数の追加や並べ替えで隣の値へずれても
 * すべて同じ型になり、型検査では検出できない。
 *
 * 実際にずれると、N連の event_id(`eventId:2` …形式)や消費ポイント(reward_cost)、
 * 報酬別サウンドルールの判定キー(reward_id)が別の値としてそのまま
 * gacha_history / chat_notification_outbox へ永続化される。ガチャは課金・付与の
 * クリティカルパスなので、ここは低レベル側と同様の扱いが必要。
 *
 * previousCardId は意図的に含めない。本メソッドがバッチ冒頭で
 * getLatestCardIdForStreamer を1回だけ呼び出して内部で引き継ぐため
 * (Issue #1296)、呼び出し側から直前カードを渡せる余地を残さない。
 *
 * export しないのは消費側が gacha.ts 内の private メソッドだけのため。
 * 参照元が他モジュールに増えた時点で初めて公開する。
 */
interface ExecuteGachaDrawsParams {
  /** 抽選対象の配信者。 */
  streamerId: string
  /** 引き換えた視聴者の Twitch user id (gacha_history.user_twitch_id)。 */
  userTwitchId: string
  /** 結果に載せる表示名。通知・overlay の表示にそのまま使われる。 */
  userTwitchUsername: string
  /** この N 連で引く枚数。1 以下なら単発として扱われる。 */
  drawCount: number
  /**
   * EventSub の messageId 相当の一意キー。N連では `${eventId}:2` … へ派生し、
   * gacha_history.event_id の UNIQUE と RPC の advisory lock を成立させる。
   */
  eventId?: string
  /** 引き換え1回で消費した点数(gacha_history.reward_cost)。N連では1枚目だけに載る。 */
  rewardCost?: number
  /**
   * Issue #393: when set, each draw in the batch is restricted to this card pack.
   * NULL/undefined keeps the legacy "all active cards" behavior.
   */
  collectionName?: string | null
  /**
   * Issue #1994: 報酬に割り当てられたパック集合（ExecuteGachaParams.collectionNames
   * と同じ規約）。2要素以上のときだけ和集合プール経路になる。
   */
  collectionNames?: readonly string[]
  /**
   * レアリティ確定枠（追加報酬の guaranteed_rarities / guaranteed_count）。count>0 かつ
   * rarities が非空のとき、N連の末尾 count 枠（index >= drawCount - count）だけに確定
   * フィルタを渡す。「末尾」にするのは、EventSub 再送による resumeFromIndex > 0 の
   * 途中再開でも、各 index が確定枠かどうかが index と drawCount だけで決まり、
   * 状態を持たず冪等に再現できるため（先頭側に置くと再開位置によって枠数が食い違う）。
   * null/undefined/count=0 は確定なし。単発（drawCount<=1）では無視する。
   */
  guarantee?: { rarities: readonly string[]; count: number } | null
  /**
   * Issue #579 (#576 フェーズ2): 各ドローに同じ重み設定を forward する
   * (複数枚ドローでも同じレアリティ配分を一貫して適用するため)。
   */
  weightsConfig?: RarityWeightsDrawConfig
  /**
   * Issue #591: 各ドローに同じ報酬IDを forward する。rewardCost(N連ループ内の
   * drawRewardCost)とは異なり index===0 に限定しない — reward_cost は
   * 「引換1回で消費した合計ポイント数」なので1件だけに紐付けるが、
   * reward_id は「どの報酬から起点になったガチャか」というN連の全カード
   * 共通の属性であり、ポーリング経路(events API)は履歴行ごとに独立して
   * サウンドルールを判定する(pickSoundBearingCardIndexへ1件ずつ渡す)ため、
   * 1枚目以外が reward_id=null のままだと2枚目以降だけ報酬別ルールが
   * 発火しないバグになる。
   */
  rewardId?: string | null
}

/**
 * Issue #1723: EventSub / raid 入口の入力。
 *
 * これら2つの旧シグネチャは `(event, eventId?)` の2引数で、`event` は大きな
 * オブジェクトリテラル、`eventId` は `string | undefined` だったため、引数を
 * 入れ替えても型エラーになり、元々「隣へずれて型だけ通る」事故は起き得なかった。
 * そのため本 interface 化は低レベル側(ExecuteGachaParams / ExecuteGachaDrawsParams)
 * のような安全上の効果ではなく、同一サービス内の呼び出し規約を揃えるための変更である。
 * ただし eventId は複数経路から合成されるため、名前付きに統一수록
 * 「event を取り違えたまま eventId だけ差し替える」誤りが減る。
 *
 * こちらは2つの公開エントリポイントが引数オブジェクトの形を揃えるための道具で、
 * 外部から必要とする公開 API ではないため export しない。
 */
interface ExecuteGachaForEventParams<TEvent> {
  /** Twitch からのイベント本体(EventSub redemption / raid)。 */
  event: TEvent
  /** 冪等化キー。EventSub は messageId、raid は呼び出し元が合成した一意ID。 */
  eventId?: string
}

export class GachaService {
  /**
   * 反復抑制(直前カードとの即時反復を減らす抽選、Issue #1296)を一切通さない
   * 低レベルの単発抽選。直前カードを渡さない限り従来どおりの独立抽選になる。
   *
   * Issue #1301: 本番コードから直接呼んではならない。本番の公開エントリポイントは
   * `executeGachaWithRepeatProtection` / `executeGachaForEventSub` /
   * `executeGachaForRaidEvent` の3つだけで、いずれも直前カードを取得してから
   * この低レベル実装を呼ぶ。直接呼び出しは `tests/unit/gacha-public-entrypoint-contract.test.ts`
   * のホワイトリストで禁止している(本番経路のスキャンであり、単体テストは
   * 低レベル契約の検証のために呼んでよい)。
   *
   * あえて private にしていない理由: 低レベルの RPC bind 値・duplicate/limit_reached/
   * soldOut の安全側分岐は課金系の回帰の正本であり、反復抑制用の履歴readを経由させると
   * 各テストfixtureに無関係なDB readが1本増え、何を検証しているのかが曖昧になる。
   * そのため「名前で意図を明示し、本番からの直接呼び出しを契約テストで塞ぐ」構成を採る。
   */
  async executeGachaWithoutRepeatProtection(
    params: ExecuteGachaParams
  ): Promise<Result<GachaResult>> {
    try {
      // 展開は try の内側に置く。params 自体が不正(undefined等)でも、try の外へ
      // TypeError として投げ出さず、`Unexpected error:` の Result へ正規化して
      // 呼出元の Result 処理へ流すため。
      const {
        streamerId,
        userTwitchId,
        userTwitchUsername,
        eventId,
        rewardCost,
        collectionName,
        collectionNames,
        guaranteedRarities,
        weightsConfig,
        rewardId,
        chatOutbox,
        // Issue #1300: 値または起動済みの未解決Promiseが届く(型注釈参照)。
        // 消費点はこの先のselectCardFromPoolのみなので、ここでは展開せず
        // previousCardIdInput として保持し、早期return経路では解決を待たない。
        previousCardId: previousCardIdInput,
      } = params

      // Issue #1994: 実効のパック割り当て。collectionNames（2要素以上）が
      // あれば和集合経路、なければ従来の単一 collectionName。単一経路の SQL・
      // 重み解決・{packName} 挙動は一切変えないため、isMultiPackScope 分岐は
      // プール条件・SELECT 列・重み・通知スコープだけに閉じ込める。
      const multiPackNames =
        collectionNames && collectionNames.length >= 2 ? collectionNames : null
      const isMultiPackScope = multiPackNames !== null
      const effectivePackNames: readonly string[] = multiPackNames
        ?? (collectionName ? [collectionName] : [])

      // Get active cards for this streamer (optionally scoped to a pack).
      // collection_name は抽選後に下流で使われないため SELECT しない。これにより
      // パック未指定のガチャ(=大多数)はクエリが従来と完全に同一になり、列構成の
      // 変更に巻き込まれない。パック指定時のみ WHERE で列を参照する。
      // collection_name is not consumed downstream, so it is not selected. With no
      // pack requested the query is byte-identical to the legacy one; the column is
      // only referenced in the WHERE clause when a specific pack is requested.
      // max_issuance_count is selected here (Issue #108) so per-card issuance caps
      // can be enforced below.
      //
      // Issue #579 (#576 フェーズ2): intra_rarity_weight (migration 00026) は
      // パック内レアリティ自動配分の計算にのみ必要なので、パック指定時だけ取得する。
      // #718/#803: 抽選プールの読み取りから課金トランザクションまでを同じ
      // PlanetScale 接続先に揃え、異なる provider を参照する split-brain を防ぐ。
      // この読み取りは冪等なので、接続断に限ってリトライを許可する。
      //
      // #954: 以前は max_issuance_count（#108/#548）と image_padding_color（#899）
      // の各列が migration 未適用の環境でも抽選が継続するよう、列を外した
      // 再試行（loadPgCards(false) / loadPgCards(true, false)）へフォールバック
      // していたが、#834 (PR #953) と同じ手順で PlanetScale 本番・preview の
      // information_schema.columns 実測により両列とも実在を確認したため撤去した
      // （Issue #954）。常に全列込みの単一経路。
      let cards: Array<{
        id: string
        name: string
        description: string | null
        image_url: string | null
        image_padding_color: string | null
        rarity: string
        drop_rate: number
        max_issuance_count: number | null
        intra_rarity_weight?: number | null
      }>
      const loadPgCards = async () => {
        const { db } = await getDb()
        const predicates = [
          eq(cardsTable.streamer_id, streamerId),
          eq(cardsTable.is_active, true),
        ]
        // Issue #1994: buildPackScopePredicate が 0/1/2+ 要素の3経路を
        // 一元化する。1要素は旧実装（eq / isNull）と同一の SQL を生成し、
        // 2要素以上だけ `IN (...) [OR IS NULL]` の和集合条件になる。
        const scopePredicate = buildPackScopePredicate(
          cardsTable.collection_name,
          effectivePackNames,
        )
        if (scopePredicate) {
          predicates.push(scopePredicate)
        }
        const rows = await db.select({
          id: cardsTable.id,
          name: cardsTable.name,
          description: cardsTable.description,
          image_url: cardsTable.image_url,
          image_padding_color: cardsTable.image_padding_color,
          rarity: cardsTable.rarity,
          drop_rate: cardsTable.drop_rate,
          max_issuance_count: cardsTable.max_issuance_count,
          ...(collectionName || isMultiPackScope
            ? {
                intra_rarity_weight: cardsTable.intra_rarity_weight,
                // Issue #1994: 和集合経路では {packName} を当たったカード自身の
                // パックから解決するため、カードの実パック名が下流（結果の
                // GachaCard.collection_name）で必要になる。
                ...(isMultiPackScope ? { collection_name: cardsTable.collection_name } : {}),
              }
            : {}),
        }).from(cardsTable).where(and(...predicates))

        return rows.map(row => ({
          ...row,
          max_issuance_count: row.max_issuance_count ?? null,
        }))
      }

      // Issue #1301: 下記の `gacha:executeGacha:*` context 文字列は、メソッドの
      // リネーム(executeGacha → executeGachaWithoutRepeatProtection)に合わせて
      // 変更しない。これはログ/Observability の検索キーであり、既存の保存済み検索・
      // アラート・障害調査の相関を壊さないことを優先した意図的な非変更である。
      // このメソッド内の後続ラベルも同じ理由で `executeGacha` プレフィックスを維持する。
      try {
        cards = await withDbRetry(
          loadPgCards,
          'gacha:executeGacha:cards',
          { idempotent: true }
        )
      } catch (error) {
        // #954: 列欠落を原因とする再試行経路は撤去済み（上記コメント参照）。
        // パック指定時に cards.collection_name 列が欠落する環境では 42703 が
        // ここへ到達するが、#834 と同じ方針でフォールバックせずエラーとして
        // 報告する（誤って全カードを抽選プールにするより fail-fast が安全）。
        return err(`Database error: ${normalizePgReadError(error).message}`)
      }

      if (!cards || cards.length === 0) {
        // Issue #1996 (任意6): 和集合経路では collectionName が null のため、
        // このままだと複数パックの空プールが 'No cards available for this
        // streamer'（呼び出し元で retryable=false の warn のみ）に分類され、
        // 単一パックの 'No cards available for this collection'（reportError +
        // retryable）と扱いが分かれていた。パックスコープ指定時は単一・複数を
        // 問わず collection 側のエラーで返し、下流の扱いを揃える。
        return err(collectionName || isMultiPackScope ? 'No cards available for this collection' : 'No cards available for this streamer')
      }

      const limitedCards = cards.filter((card) => card.max_issuance_count !== null && card.max_issuance_count !== undefined)
      let availableCards = cards
      if (limitedCards.length > 0) {
        const issuedCountsResult = await this.getIssuedCounts(limitedCards.map((card) => card.id))
        if (!issuedCountsResult.success) {
          return err(issuedCountsResult.error)
        }
        const issuedCounts = issuedCountsResult.data

        availableCards = cards.filter((card) => {
          if (card.max_issuance_count === null || card.max_issuance_count === undefined) return true
          return (issuedCounts.get(card.id) || 0) < card.max_issuance_count
        })
      }

      if (availableCards.length === 0) {
        return err(CARD_ISSUANCE_MESSAGES.soldOut)
      }

      // Select a card based on drop rates — unless the pool is pack-scoped AND
      // the streamer is in rarity auto mode, in which case the effective
      // per-card weight computed from the pack's rarity distribution
      // (Issue #579, #576 フェーズ2) is used for selection instead.
      // resolveRarityWeightsForPool returns null for manual mode / unrestricted
      // draws / no config, in which case behavior is unchanged (drop_rate
      // renormalized within the pool).
      //
      // Issue #108 との合成順序: 実効重みは「発行上限フィルタ後の availableCards」
      // をプールとして計算する。売り切れカードは抽選プールに存在しないため、
      // その分の配分は残りのカードへ比例再分配される(#576 設計の欠落レアリティと
      // 同じ規則)。
      // ドロップ率に基づいてカードを選択（パック指定+自動モード時はパック内
      // 実効重みで選択、それ以外は従来どおり drop_rate ベース）
      // Issue #1994: 2パック以上ではパック別上書き（per_pack scope）は使わず、
      // グローバルの rarityWeights を和集合プールへ適用する（issue 本文の案A）。
      // rarityWeights が null/{} の手動モードは従来どおり drop_rate 再正規化。
      const globalWeights =
        weightsConfig?.rarityWeights && Object.keys(weightsConfig.rarityWeights).length > 0
          ? weightsConfig.rarityWeights
          : null
      const resolvedRarityWeights = isMultiPackScope
        ? globalWeights
        : collectionName
          ? resolveRarityWeightsForPool(
              weightsConfig?.rarityWeightsScope,
              weightsConfig?.rarityWeights,
              weightsConfig?.packRarityWeights,
              collectionName
            )
          : null

      // R1 (PR #450 レビュー follow-up): execute_gacha_transaction は、選択した
      // カードが「同時実行中の別ドローに先に発行枠を取られた」または「選択後に
      // 行自体が消えた」場合に limit_reached:true を返す(migration 00067
      // L44-65: FOR UPDATE ロック取得後の NOT FOUND / 上限到達チェックは、どちらも
      // gacha_history への INSERT (L67) より前に return するため、副作用ゼロで
      // 中断される)。したがって同じ eventId で RPC を再実行しても二重付与や
      // 二重履歴は発生しない — 安全に「選び直して再試行」できる。
      //
      // 修正前は limit_reached を「抽選全体の失敗」として即 soldOut を返して
      // いたため、フェッチ済みプールの残り(多くの場合 90% 以上を占める無制限
      // カード)がまだ選べるにもかかわらず、ユーザーはチャネルポイントを消費した
      // 上でカードを受け取れなかった。max_issuance_count=1 の「ユニークカード」
      // 争奪タイミング(バーストで同一カードに複数ドローが殺到する場面)で最も
      // 深刻だった。
      //
      // 対策: limit_reached を受けたら、選ばれたカードだけをローカルの抽選
      // プールから除外し、残りのプールに対して選択ロジック(実効重み/手動を
      // 問わず selectCardFromPool に共通化)を再実行してから RPC を呼び直す。
      // MAX_LIMIT_REACHED_RETRIES=5 で打ち切るのは、(a) 少数の上限カードへの
      // バーストであれば数回の再選択で豊富な残りプールへ確実に落ちる一方、
      // (b) 何らかの異常(例: プール全体が上限到達直前)で毎回 limit_reached が
      // 続く場合に、1回のガチャで無制限に RPC を叩き続けてDB/RPCへ負荷を
      // かけ続けることを防ぐため。プールが尽きた場合、または再試行上限に
      // 達した場合のみ soldOut を返す。
      //
      // #2130: 再試行上限は確定プールと通常プールで別カウントにする。共有
      // カウンタだと、確定プール(ユニークカード=上限到達しやすい)での
      // limit_reached が通常プールの再試行余地を食い、通常プールに選べる
      // カードが残っていても soldOut になり得た。確定プール側が上限に達した
      // 場合は soldOut ではなく通常プールへの縮退(既存の warnGuaranteeFallback
      // と同じ方針)とし、通常プールは独自の上限まで再試行する。
      // Issue #1300: previousCardIdInput は「取得済みの値」または「並列起動
      // 済みの未解決Promise」のどちらでもありうる。消費点はこの先の
      // selectCardFromPool のみなので、ここに来た時点(=早期returnを全て
      // 通過済み)で Promise.resolve により値/Promiseの両方を一様に解決する。
      // 履歴readが未完了ならここでのみ待ち、既に解決済みなら待ち時間はゼロ。
      const previousCardId = await Promise.resolve(previousCardIdInput)
      const MAX_LIMIT_REACHED_RETRIES = 5
      let pool = availableCards
      // プール別の limit_reached 回数。どちらのプールで選ばれたカードが
      // limit_reached になったかでインクリメント先を分ける。
      let guaranteedLimitReachedCount = 0
      let normalLimitReachedCount = 0
      // 確定プールの再試行上限に達したら true。以降の試行は通常プールのみ
      // から選ぶ(確定プールに残カードがあっても選ばない)。
      let guaranteeRetriesExhausted = false

      // レアリティ確定枠: 確定プールは「現在の pool のうち該当レアリティ」を毎回導出する。
      // limit_reached で外したカードは pool から消えるので、確定プールと通常プールの
      // 両方から同時に除外され、通常プールへフォールバックしたときに売り切れ済みの
      // カードを選び直すことがない（別々に管理すると片方に残って再選択しうる）。
      const guaranteedRaritySet = new Set(guaranteedRarities ?? [])
      let guaranteeFallbackLogged = false
      const warnGuaranteeFallback = (reason: string) => {
        // 1回の抽選でフォールバック理由を何度も出さない（再試行で同じ理由が続くため）。
        if (guaranteeFallbackLogged) return
        guaranteeFallbackLogged = true
        logger.warn('Guaranteed rarity draw fell back to the normal pool', {
          reason,
          streamerId,
          eventId,
          guaranteedRarities: [...guaranteedRaritySet],
        })
      }

      for (;;) {
        let selectedCard: GachaCard | null = null
        // この試行で確定プールから選ばれたか。limit_reached 時にどちらの
        // 再試行カウンタを進めるかの判定に使う。
        let selectedFromGuaranteedPool = false
        if (!guaranteeRetriesExhausted && guaranteedRaritySet.size > 0) {
          const guaranteedPool = pool.filter((card) => guaranteedRaritySet.has(card.rarity))
          if (guaranteedPool.length === 0) {
            // 該当レアリティのカードが無い（パック内に存在しない・全て売り切れ・
            // 削除済みカスタムレアリティなど）。
            warnGuaranteeFallback('guaranteed pool is empty')
          } else {
            // 重みの解決・自動配分・反復抑制は通常抽選と同じ selectCardFromPool を、
            // 確定プールだけに対して使う（自動モードでは確定プール内の存在レアリティ間で
            // 重みが再正規化される）。重み合計0などで null なら通常プールへ進む。
            selectedCard = this.selectCardFromPool(guaranteedPool, resolvedRarityWeights, previousCardId)
            if (!selectedCard) {
              warnGuaranteeFallback('guaranteed pool has no selectable weight')
            } else {
              selectedFromGuaranteedPool = true
            }
          }
        }
        if (!selectedCard) {
          selectedCard = this.selectCardFromPool(pool, resolvedRarityWeights, previousCardId)
        }

        if (!selectedCard) {
          // #2221: プールに残りがあっても、全カードの選択重みが0(残りが drop_rate=0
          // のカードのみ、自動配分で重み0のレアリティのみ、limit_reached で重み>0の
          // カードを全て除外した後など)だと選択不能になる。この時点で視聴者は既に
          // チャネルポイントを消費済みなので、汎用の 'Failed to select card' だと
          // 再試行対象の障害として reportError され、返還もチャット通知も行われない。
          // 「引けるカードが尽きた」状態は soldOut と実質同じなので soldOut を返し、
          // 既存の返還・通知経路(eventsub-redemption の soldOut 分岐)に乗せる。
          // プール自体が空の場合もここに来うるが、同じく引けるカードが無い状態。
          logger.warn('No selectable card in pool (all weights zero or pool exhausted)', {
            streamerId,
            eventId,
            poolSize: pool.length,
          })
          return err(CARD_ISSUANCE_MESSAGES.soldOut)
        }

        // gacha_history, users, user_cards を1トランザクションでアトミックに実行
        // 従来は3回の個別DB操作で中間状態（履歴あり・カード未付与）が発生しえた
        //
        // ガチャ書き込みは課金・EventSub の高頻度クリティカルパスなので、取引全体を
        // PlanetScale の単一 RPC に閉じ込める。これにより履歴と発行済み数が別接続先へ
        // 分かれる中間状態を作らない。
        //
        // RPC結果を { data, error } に正規化し、42883を含む失敗はfail-closed、
        // 成功時だけ is_duplicate / limit_reached の後続処理へ進む。停止済みDBへ
        // 逃がす非原子的な経路は持たず、課金結果の正本をPlanetScaleに固定する。
        const { data: rpcResult, error: rpcError } = await this.executeGachaTransactionRpcPg({
              eventId: eventId || null,
              userTwitchId,
              userTwitchUsername,
              cardId: selectedCard.id,
              streamerId,
              rewardCost: rewardCost ?? null,
              rewardId: rewardId ?? null,
              chatBatchId: chatOutbox?.batchId ?? null,
              drawIndex: chatOutbox?.drawIndex ?? 1,
              drawCount: chatOutbox?.drawCount ?? 1,
              collectionName: chatOutbox?.collectionName ?? null,
            })

        if (rpcError) {
          // #708: Supabase 停止後は旧3クエリ経路へ逃がせない。旧経路は履歴・
          // ユーザー・所持カードを別々に書くため原子性もない。RPC 欠落は明示的に
          // fail-closed とし、通常の reportError 経路で運用へ通知する。
          if (rpcError.code === '42883') {
            logger.error('execute_gacha_transaction_with_chat_outbox is required but not deployed', {
              streamerId, userTwitchId, eventId,
            })
          }

          await reportError(new Error(`Gacha RPC failed: ${rpcError.message}`), {
            context: 'gacha:executeGacha:rpc',
            streamerId,
            userTwitchId,
            eventId,
          })
          return err(`Failed to execute gacha transaction: ${rpcError.message}`)
        }

        // EventSub重複通知の場合（event_idが既に処理済み）
        if (rpcResult?.is_duplicate) {
          if (
            chatOutbox
            && chatOutbox.drawCount > 1
            && rpcResult.cards?.length === chatOutbox.drawCount
          ) {
            // N連最終drawの応答消失・歯抜け回復では、duplicate RPCがDB履歴から
            // 完全batchを再構成して返す。単発や途中drawのduplicateは従来どおり
            // 終端し、完全batchがある場合だけoverlay用成功結果へ復元する。
            return ok({
              card: rpcResult.cards[chatOutbox.drawIndex - 1] ?? rpcResult.cards[0],
              cards: rpcResult.cards,
              userTwitchUsername,
            })
          }
          return err('Duplicate event')
        }

        if (rpcResult?.limit_reached) {
          pool = pool.filter((card) => card.id !== selectedCard.id)
          if (pool.length === 0) {
            return err(CARD_ISSUANCE_MESSAGES.soldOut)
          }
          if (selectedFromGuaranteedPool) {
            guaranteedLimitReachedCount += 1
            if (guaranteedLimitReachedCount >= MAX_LIMIT_REACHED_RETRIES) {
              // 確定プールの limit_reached が上限まで続いた場合は、soldOut に
              // せず通常プールへ縮退する（既存のフォールバック方針と同じ）。
              // 通常プール側の再試行カウンタは別枠なので、まだ再試行できる。
              guaranteeRetriesExhausted = true
              warnGuaranteeFallback('guaranteed pool retries exhausted')
            }
          } else {
            normalLimitReachedCount += 1
            if (normalLimitReachedCount >= MAX_LIMIT_REACHED_RETRIES) {
              return err(CARD_ISSUANCE_MESSAGES.soldOut)
            }
          }
          continue
        }

        return ok({
          card: selectedCard,
          cards: rpcResult?.cards ?? undefined,
          userTwitchUsername,
        })
      }
    } catch (error) {
      return err(`Unexpected error: ${error}`)
    }
  }

  /**
   * Issue #1296: 単発ガチャ向けの反復抑制エントリポイント。
   * 最新履歴の読み取りはUX改善用で、失敗時はgetLatestCardIdForStreamerがnullへ
   * フォールバックするため、カード付与・履歴記録の本処理は止めない。
   *
   * Issue #1301: `Omit<ExecuteGachaParams, 'previousCardId'>` にすることで、
   * 呼び出し側がオブジェクトリテラル直書きで直前カードを捏装すると型エラーになる。
   * リテラル以外(ExecuteGachaParams 型の変数・any)経由は Excess Property Check の
   * 適用外なので型検査を通るが、下の展開順により実際に偽装が効くことはない。
   *
   * 手動ドローAPIはこの専用ラッパーを維持する(#1301 の「executeGachaDraws の単発
   * 利用へ寄せる案」に対する比較結果)。executeGachaDraws へ寄せると、内部で
   * `eventId ? { batchId, drawIndex, drawCount } : undefined` と chatOutbox を組み立てる
   * ため、手動ドローの合成 event_id にも transactional chat outbox 行が作られ、
   * これまで通知対象外だったQA用の手動ドローまでTwitchチャット通知されてしまう。
   * 通知の有無は chatOutbox の有無で決まる既存仕様を変える必要がないため、
   * 単発1枚の専用ラッパーを残すほうが安全側である。
   */
  async executeGachaWithRepeatProtection(
    params: Omit<ExecuteGachaParams, 'previousCardId'>
  ): Promise<Result<GachaResult>> {
    // Issue #1300: 直近履歴readはUX改善用の独立readで、値が必要になるのは
    // 低レベル側のカード選択時(selectCardFromPool)のみ。ここでawaitせず
    // Promiseのまま渡し、カードプールread等とのDB往復を重ねる。
    // withDbRetryはqueryFnを同期起動するため、await前にクエリは既に発火済み。
    // getLatestCardIdForStreamerは全エラーをnullへ畳み込みrejectしないため、
    // 低レベル側が早期returnしてこのPromiseがawaitされなくてもunhandled
    // rejectionにはならない。
    const previousCardId = this.getLatestCardIdForStreamer(params.streamerId)
    // 展開順が防御線。previousCardId を必ず spread の後ろに置くことで、呼び出し元が
    // Omit をすり抜けた(any 経由、または ExecuteGachaParams 型の変数を経由して
    // Excess Property Check が効かない)形で previousCardId を偽装しても、上で起動した
    // 履歴readが必ず後勝ちで上書きされる。`{ previousCardId, ...params }` へ並べ替えると
    // 偽装が採用され反復抑制が無効化されるため、並べ替えないこと(#1301)。
    return this.executeGachaWithoutRepeatProtection({ ...params, previousCardId })
  }

  /**
   * execute_gacha_transaction_with_chat_outbox RPC のPlanetScale直結実装 (#573/#803)。
   * 低レベル抽選の単一路線として呼ばれ、既存の { data, error } 形状を維持することで、
   * 呼び出し側の後続分岐(42883 fail-closed・is_duplicate・limit_reached 再抽選)
   * を共有する。
   *
   * 名前付き引数(p_event_id => ...)で呼ぶ理由: 位置引数だと将来のパラメータ追加・
   * 並び替えで「隣の引数へズレたまま型だけ合ってしまう」取り違え事故(課金系では
   * 致命的)を検出できない。Issue #803のversioned 11引数シグネチャと名前で
   * 1対1対応させる。値はすべて postgres.js のバインドパラメータとして送られるため
   * SQL インジェクションは構造的に不可能。uuid 引数は明示 ::uuid キャストで
   * 型解決を固定する(integer も同様)。text 引数は unknown のまま送っても
   * 名前付き引数の関数解決で text へ一意に強制されるためキャスト不要。
   *
   * jsonb 戻り値: postgres.js は fetch_types:false (src/lib/db/client.ts)でも
   * json/jsonb (OID 114/3802) の組み込みパーサ(JSON.parse)を常に登録している
   * (node_modules/postgres/src/types.js の types.json.from: [114, 3802] で確認)。
   * したがって RETURNS JSONB の値は rows[0].result で既に JS オブジェクトになって
   * おり、PostgREST .rpc() の data ({ is_duplicate?, limit_reached?, history_id? })
   * と同一形状。drizzle() が上書きするのは timestamp/date 系パーサのみで
   * json/jsonb には影響しない。
   *
   * リトライ: withDbRetry(..., { idempotent: eventId !== null })。
   * - eventId が非 null の場合のみリトライを許可する。RPC はevent advisory lockと
   *   gacha_history.event_id UNIQUEで同じeventを直列・冪等化する。接続断リトライ後の
   *   is_duplicate:true は「初回が実はコミット済み」を含む。単発は完了済みとして
   *   終端し、N連はexecuteGachaDrawsがDB prefixを再読込して残drawへ進む。
   * - Issue #661 (migration 00076) 以降、RPC 自体が p_event_id=NULL を
   *   RAISE EXCEPTION で拒否するため、eventId=null での呼び出しは(このメソッドに
   *   到達する前段の呼び出し元がすべて非 null を渡す設計であることも合わせ、
   *   下記参照)構造的に発生しない。手動ドローAPI(src/app/api/gacha/route.ts)は
   *   #661 対応で `manual:${crypto.randomUUID()}` という毎回一意な合成 event_id を
   *   渡すよう修正済みで、これも ON CONFLICT (event_id) DO NOTHING により冪等
   *   (=リトライ安全)になった。したがって現状、低レベル抽選の全呼び出し元
   *   (route.ts の手動ドロー → executeGachaWithRepeatProtection、
   *   executeGachaDraws 経由の EventSub/raid N連)が
   *   非 null の一意な event_id を渡すため `idempotent: eventId !== null` は
   *   実質的に常に true として評価される。型シグネチャ上 `eventId: string | null`
   *   を維持しているのは、将来この不変条件が崩れた場合にも
   *   (a) RPC 側の NULL 拒否、(b) ここでの idempotent:false によるリトライ抑止、
   *   の二重防御を残すため(意図的な安全側の設計。片方だけに依存しない)。
   *   既存 postgrest 経路の withRetry は eventId に関わらず 502/503 をリトライ
   *   するが、あちらは HTTP ゲートウェイ層のエラー分類であり、pg 直結では
   *   接続断の結果不明性を優先して非冪等時はリトライしない(意図的な安全側の差)。
   * - リトライ回数・バックオフは既存 withRetry と同一の既定値
   *   ([100,300,1000]ms・最大3回)で、冪等時のリトライ特性は両経路で揃う。
   */
  private async executeGachaTransactionRpcPg(params: {
    eventId: string | null
    userTwitchId: string
    userTwitchUsername: string
    cardId: string
    streamerId: string
    rewardCost: number | null
    rewardId: string | null
    chatBatchId: string | null
    drawIndex: number
    drawCount: number
    collectionName: string | null
  }): Promise<{ data: GachaTransactionRpcResult | null; error: GachaRpcDriverError | null }> {
    try {
      // セキュリティレビュー指摘対応: 接続断リトライが実際に発生したかどうかを
      // 観測するため、queryFn の実行回数をクロージャでカウントする(外部挙動は不変)。
      let attemptCount = 0
      const data = await withDbRetry(
        async () => {
          attemptCount += 1
          // 規約: getDb() は queryFn の中で呼ぶ(リクエストスコープ破棄からの回復には
          // クライアント再取得が必要。src/lib/db/retry.ts 参照)
          const { sql } = await getDb()
          const rows = await sql<{ result: GachaTransactionRpcResult | null }[]>`
            select execute_gacha_transaction_with_chat_outbox(
              p_event_id => ${params.eventId},
              p_user_twitch_id => ${params.userTwitchId},
              p_user_twitch_username => ${params.userTwitchUsername},
              p_card_id => ${params.cardId}::uuid,
              p_streamer_id => ${params.streamerId}::uuid,
              p_reward_cost => ${params.rewardCost}::integer,
              p_reward_id => ${params.rewardId},
              p_chat_batch_id => ${params.chatBatchId},
              p_draw_index => ${params.drawIndex}::integer,
              p_draw_count => ${params.drawCount}::integer,
              p_collection_name => ${params.collectionName}
            ) as result
          `
          return rows[0]?.result ?? null
        },
        'gacha:executeGacha:rpc(pg)',
        { idempotent: params.eventId !== null },
      )
      // 2回以上実行された(=接続断リトライが発生した)後のis_duplicateは、
      // 「初回COMMIT成功・応答だけ消失」を含む。N連では呼出側がDB prefixを再読込して
      // 残りへ進むが、接続品質の観測と単発overlayのgap調査に使えるようwarnを残す。
      // limit_reachedはevent advisory lock導入後、同一eventのcommit済み履歴を
      // duplicate確認より後回しにして誤判定することはなく、別eventが発行枠を先取
      // した本物の競合を示す。ログにtoken等の秘密情報は含めない。
      // ログにトークン等の秘密情報は含めない。
      if (attemptCount >= 2 && (data?.is_duplicate || data?.limit_reached)) {
        logger.warn(
          `[db:pg] gacha rpc returned ${data.is_duplicate ? 'is_duplicate' : 'limit_reached'} after connection retry`,
          {
            eventId: params.eventId,
            streamerId: params.streamerId,
            userTwitchId: params.userTwitchId,
            cardId: params.cardId,
            attempts: attemptCount,
          },
        )
      }
      return { data, error: null }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)

      // 42883 (undefined_function) = 必須RPC未デプロイ。code:'42883'へ正規化し、
      // 呼び出し側で明示的にfail-closedにする。履歴・所持カードを分割更新する
      // 非原子的経路へ逃がすとポイント消費との不整合を再導入するため禁止する。
      // isPgFunctionNotFoundError を明示的に使うのは、検知ロジックを
      // src/lib/db/errors.ts に一元化し、将来判定方法が変わっても正規化後の
      // code が '42883' で安定するようにするため。
      if (isPgFunctionNotFoundError(error)) {
        return { data: null, error: { code: '42883', message } }
      }

      // その他のエラー(接続断・SQLSTATE 各種・非 Error throw)は code をそのまま
      // 透過し、呼び出し側の既存分岐で PostgREST エラーと同じ外部挙動
      // (reportError + err('Failed to execute gacha transaction: ...'))になる。
      const code = (error as { code?: unknown } | null)?.code
      return {
        data: null,
        error: { code: typeof code === 'string' ? code : undefined, message },
      }
    }
  }

  /**
   * 発行上限付きカード(max_issuance_count が設定されたカード)について、
   * card_id ごとの発行済み枚数を取得する。
   *
   * Issue #548: 旧実装は user_cards から該当card_idの行を .in() で全件フェッチし、
   * アプリ側(JS)で card_id ごとに1行ずつ数えていた。発行数が多い人気の限定
   * カードほど、件数を知りたいだけなのに数千行をDBからアプリへ転送することになり、
   * 転送量・メモリ・レイテンシが発行済み枚数に比例して線形に悪化していた。
   * get_issued_card_counts RPC (migration 00069) はDB側で GROUP BY / COUNT(*) を
   * 実行し、{ "<card_id>": <count> } 形式のJSONBオブジェクト1個だけを返す。
   * これにより転送量は「発行上限付きカードの種類数」(通常一桁〜十数件)にしか
   * 依存しなくなる。
   *
   * 無停止デプロイの過渡期でRPCが未デプロイ(42883)の場合は、旧来の
   * select+in によるフェッチ→JS集計にフォールバックする。Map<card_id, count>
   * の中身は両経路で完全に同一になるため、呼び出し側(低レベル抽選)の
   * フィルタリングロジックへの影響はない。
   */
  private async getIssuedCounts(cardIds: string[]): Promise<Result<Map<string, number>>> {
    // get_issued_card_counts はガチャ実行フローの内部処理であり、実行 RPC と同じ
    // PlanetScale 接続先を使う。発行済み数だけが別経路に分かれないようにする。
    try {
      const rpcData = await withDbRetry(
        async () => {
          // 規約: getDb() は queryFn の中で呼ぶ(src/lib/db/retry.ts 参照)
          const { sql } = await getDb()
          // migration 00069 の定義は RETURNS JSONB ({ "<card_id>": <count> })。
          // RETURNS TABLE ではないため行集合展開(select * from fn(...))は不要で、
          // スカラー SELECT + rows[0].result で PostgREST .rpc() の data と同一
          // 形状のオブジェクトが得られる(jsonb→JS オブジェクト変換の根拠は
          // executeGachaTransactionRpcPg の doc コメント参照)。両経路とも
          // 同じ parseIssuedCardCountsRpc に通すため Map の中身も完全一致する。
          //
          // p_card_ids (uuid[]) の渡し方: postgres.js は fetch_types:false
          // (src/lib/db/client.ts)では配列型の型情報(typeArrayMap)を接続時に
          // 取得しないため、JS 配列をそのままバインドすると PG の配列リテラル
          // ではなく 'id1,id2' 形式の壊れたテキストに直列化される
          // (node_modules/postgres/src/types.js の inferType が配列を unknown
          // 扱いにし、connection.js の Bind が '' + x で文字列化するため。
          // sql.array() ヘルパーも typeArrayMap が空のため同様に壊れる)。
          // その値は関数解決に失敗して 42883 を誘発し、下の「未デプロイ」
          // フォールバックへ*静かに常時*落ちてしまう(性能改善 #548 が無効化
          // されたままアラートも出ない)。これを避けるため、カンマ結合した
          // テキスト1個をバインドし DB 側で string_to_array(...)::uuid[] に
          // 展開する。値は常にバインドパラメータのままなので SQL インジェク
          // ションは構造的に不可能。cardIds は DB 由来の UUID(16進+ハイフン)
          // でカンマを含まず、区切りが曖昧になることもない。
          const rows = await sql<{ result: unknown }[]>`
            select get_issued_card_counts(
              p_card_ids => string_to_array(${cardIds.join(',')}, ',')::uuid[]
            ) as result
          `
          return rows[0]?.result
        },
        'gacha:executeGacha:issuedCounts(pg)',
        // 読み取り専用(migration 00069 で STABLE 宣言)のため冪等としてリトライを
        // opt-in する。リトライ回数・バックオフは既存 postgrest 経路の withRetry
        // (オプション未指定)と同じ既定値([100,300,1000]ms・最大3回)で特性が揃う。
        { idempotent: true },
      )
      return ok(parseIssuedCardCountsRpc(rpcData))
    } catch (error) {
      if (!isPgFunctionNotFoundError(error)) {
        // 既存 postgrest 経路の非 42883 エラーと同じ外部挙動(`Database error:`
        // プレフィックスの err)に揃える。
        return err(`Database error: ${error instanceof Error ? error.message : String(error)}`)
      }
      // 42883 の場合だけ、同じ PlanetScale 上の user_cards を直接集計する。
      // 接続先を変えずにデプロイ窓の読み取り可用性を維持し、停止済み Supabase
      // への暗黙フォールバックを構造的に排除する。
      logger.warn('get_issued_card_counts unavailable; aggregating user_cards directly', {
        cardCount: cardIds.length,
      })
      // 42883 は直接集計で正しい抽選結果を維持できるが、必須migrationの欠落を
      // warnだけで恒久運用すると高コストなfallbackが常態化しても検知できない。
      // 本処理はガチャ確定前のread-only補助クエリなので、errorsテーブルへ確実に
      // 記録した後も同じPlanetScale上の集計へ進める（Supabaseへの退避はしない）。
      try {
        await reportError(
          new Error(
            `get_issued_card_counts RPC unavailable (SQLSTATE 42883): ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
          {
            context: 'gacha:getIssuedCounts:missingRpc',
            sqlState: '42883',
            cardCount: cardIds.length,
          },
        )
      } catch (reportingError) {
        // 監視保存は抽選の補助処理。reporter障害で安全な直接集計まで失敗させず、
        // DB非依存のWorkerログを残して同じPlanetScale上のfallbackへ進む。
        logger.warn('Failed to persist missing get_issued_card_counts alert', {
          error: reportingError instanceof Error
            ? reportingError.message
            : String(reportingError),
        })
      }
    }

    try {
      const rows = await withDbRetry(
        async () => {
          const { db } = await getDb()
          return db
            .select({ cardId: userCards.card_id, issuedCount: count() })
            .from(userCards)
            .where(inArray(userCards.card_id, cardIds))
            .groupBy(userCards.card_id)
        },
        'gacha:executeGacha:issuedCounts(fallback)',
        { idempotent: true },
      )
      return ok(new Map(rows.map((row) => [row.cardId, Number(row.issuedCount)])))
    } catch (error) {
      return err(`Database error: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Issue #1296: 配信者の直近ガチャ結果を1件だけ取得する。
   * 既存covering index (#672) の `(streamer_id, redeemed_at, card_id, ...)` に
   * 合わせ、redeemed_at DESC / card_id DESC で読む。streamer_id は等値条件なので
   * backward scan がこの2キーを供給でき、redeemed_at単独indexは第2キーを
   * 単独では供給できない。新しいindexやplanner設定は追加しない。
   *
   * Issue #1300: redeemed_at単独でも公開PG17 CIのgeneric planがglobal indexを
   * 選び、stale-heavyで200,026行をFilterした。第2キーを既存index内のcard_idへ
   * 揃える案の性能は、同じprepared-statement fixtureで検証する必要がある。
   *
   * 最大redeemed_atの履歴を読む契約は不変。同時刻のN連履歴は最後の挿入行を
   * 特定できる契約ではなく、card_idの順で安定させる。card_idはNOT NULL。
   * redeemed_atがNULLの履歴は引き続き除外する。
   *
   * この読み取りは反復体感を改善する補助情報であり、課金・付与の正本ではない。
   * 接続断や一時障害ではガチャ全体を失敗させずnullを返し、従来の独立抽選へ
   * フォールバックする。
   */
  private async getLatestCardIdForStreamer(streamerId: string): Promise<string | null> {
    try {
      const rows = await withDbRetry(async () => {
        const { db } = await getDb()
        return db.select({ card_id: gachaHistory.card_id })
          .from(gachaHistory)
          .where(and(
            eq(gachaHistory.streamer_id, streamerId),
            isNotNull(gachaHistory.redeemed_at),
          ))
          .orderBy(desc(gachaHistory.redeemed_at), desc(gachaHistory.card_id))
          .limit(1)
      }, 'gacha:getLatestCardIdForStreamer', { idempotent: true })
      return rows[0]?.card_id ?? null
    } catch (error) {
      logger.warn('Failed to read latest gacha card; using independent draw', {
        streamerId,
        error: error instanceof Error ? error.message : String(error),
      })
      return null
    }
  }

  /**
   * 抽選プールから1枚選択し、返却/RPC送信用に再構築したカードを返す。
   * 低レベル抽選の初回選択と、limit_reached 時の再抽選(R1: PR #450
   * follow-up)の両方から呼ばれる共通ロジック。呼び出しごとに(縮小した)
   * プールを渡すことで、pack-scoped 自動配分の effectiveWeight もその都度
   * プール全体で再計算され、正しく再正規化される(normalizeDropRate による
   * 型保証含め、低レベル抽選を直接呼ぶ経路と同じ挙動を維持)。
   *
   * プールが空、または全カードの選択重みが0で選択不能な場合は null を返す。
   */
  private selectCardFromPool<
    T extends {
      id: string
      name: string
      description: string | null
      image_url: string | null
      image_padding_color?: string | null
      rarity: GachaCard['rarity']
      drop_rate: unknown
      max_issuance_count?: number | null
      intra_rarity_weight?: number | null
    }
  >(
    pool: T[],
    resolvedRarityWeights: Record<string, number> | null,
    previousCardId?: string | null,
  ): GachaCard | null {
    if (pool.length === 0) {
      return null
    }

    // drop_rate の正規化(DECIMAL文字列→number)は選択方式に関わらず必ず先に
    // 通す。返却カードの再構築(下記)もこの正規化済み配列を参照することで、
    // 生 rows の文字列 drop_rate が GachaResult/broadcast へ漏れないようにする
    // (従来は selectWeightedCard の戻り値=正規化済みクローンをそのまま返して
    // いたため保証されていた性質。再構築方式でも同じ保証を維持する)。
    const normalizedCards = normalizeDropRate(pool)

    // 選択プールは「id + 選択重み」だけの最小型に落とす(WeightedCard)。
    // 両分岐の配列型が異なるユニオンのままだと selectWeightedCard の
    // ジェネリック推論が単一の T を選べないため、明示的に共通型へ寄せる。
    const selectionPool: Array<{ id: string; drop_rate: number }> = resolvedRarityWeights
      ? computeEffectiveWeights(normalizedCards, resolvedRarityWeights).map(({ card, effectiveWeight }) => ({
          id: card.id,
          drop_rate: effectiveWeight,
        }))
      : normalizedCards

    const picked = selectWeightedCardMinimizingRepeat(selectionPool, previousCardId)

    if (!picked) {
      return null
    }

    // 選択には effectiveWeight (パック内実効重み) を drop_rate の代わりに
    // 使うことがあるが、返す値・下流に渡す値は必ず元カード(正規化済み)から
    // 再構築する。effectiveWeight は選択専用の一時的な重みであり実際の
    // drop_rate とは異なる値になりうるため、gacha_history や配信オーバーレイ
    // へのブロードキャストペイロードに漏れてはならない。intra_rarity_weight も
    // GachaCard 型に存在しないフィールドなので同様に除外する。
    const originalCard = normalizedCards.find((card) => card.id === picked.id)
    if (!originalCard) {
      return null
    }

    return {
      id: originalCard.id,
      name: originalCard.name,
      description: originalCard.description,
      image_url: originalCard.image_url,
      image_padding_color: originalCard.image_padding_color,
      rarity: originalCard.rarity,
      drop_rate: originalCard.drop_rate,
      // Issue #108: 発行上限の再チェックに参照するため、再構築後も必ず引き継ぐ。
      max_issuance_count: originalCard.max_issuance_count ?? null,
      // Issue #1994: 和集合経路で SELECT した実パック名を GachaCard へ引き継ぐ
      // （{packName} が当たったカード自身のパックから解決される規約の一部。
      // 単一パック経路では SELECT しないため undefined のまま）。
      ...('collection_name' in originalCard
        ? { collection_name: (originalCard as { collection_name?: string | null }).collection_name ?? null }
        : {}),
    }
  }

  /**
   * Issue #512: N連ドロー(executeGachaDraws)の [eventId, eventId:2, ...] のうち、
   * 先頭から連続して何件が既に gacha_history または削除済み履歴の墓石に存在する
   * (=完了済みである)かを数える。EventSub再送(redelivery)がバッチ途中までしか完了していない
   * ドローのリトライを兼ねるケースで、どこから再開すべきかを判定するために使う。
   *
   * event_id は migration 00001 で TEXT UNIQUE(グローバルに一意)なので、
   * 単純な IN 句の存在チェックだけで安全に判定できる(排他ロックは不要 —
   * 既にCOMMIT済みの行を読むだけで書き込みとは競合しない)。「先頭から連続」で
   * カウントを打ち切るのは、ドローループが index=0 から順番にしか進まないため
   * 通常は歯抜けが起きない前提の下、万一歯抜けがあってもそこで止めて以降を
   * 未完了扱いにする(実際には完了していない枠を誤ってスキップしない)安全側の
   * 判定にするため。
   */
  private async countCompletedDrawPrefix(eventId: string, drawCount: number): Promise<Result<number>> {
    const candidateEventIds = Array.from(
      { length: drawCount },
      (_, index) => buildDrawEventId(eventId, index) as string
    )

    let data: Array<{ event_id: string | null }> | null
    let error: GachaReadDriverError | null
    try {
      data = await withDbRetry(async () => {
        const { db } = await getDb()
        return db.select({ event_id: gachaHistory.event_id })
          .from(gachaHistory)
          .where(inArray(gachaHistory.event_id, candidateEventIds))
      }, 'gacha:executeGachaDraws:completedPrefix', { idempotent: true })
      error = null
    } catch (queryError) {
      data = null
      error = normalizePgReadError(queryError)
    }

    if (error) {
      return err(`Database error: ${error.message}`)
    }

    // 視聴者が削除した履歴行は墓石として残り、RPC もそれを duplicate と判定する。
    // ここで墓石を数えないと、削除された draw から再開して duplicate で打ち切られ、
    // 後続 draw が付与されないまま batch が終わる（20261027000000 migration 参照）。
    const tombstoneResult = await this.findTombstonedEventIds(candidateEventIds)
    if (!tombstoneResult.success) {
      return err(tombstoneResult.error)
    }

    const completedEventIds = new Set([
      ...(data ?? []).map((row) => (row as { event_id: string | null }).event_id),
      ...tombstoneResult.data,
    ])
    let prefixCount = 0
    while (prefixCount < drawCount && completedEventIds.has(candidateEventIds[prefixCount])) {
      prefixCount += 1
    }
    return ok(prefixCount)
  }

  /**
   * 削除済み履歴の墓石（gacha_history_event_tombstones）にある event_id を返す。
   * アプリと migration の適用は非同期なので、テーブルが未作成（42P01）の窓では
   * 墓石なしとして扱い、従来の履歴だけの判定に戻す。
   */
  private async findTombstonedEventIds(eventIds: string[]): Promise<Result<string[]>> {
    try {
      const rows = await withDbRetry(async () => {
        const { db } = await getDb()
        return db.select({ event_id: gachaHistoryEventTombstones.event_id })
          .from(gachaHistoryEventTombstones)
          .where(inArray(gachaHistoryEventTombstones.event_id, eventIds))
      }, 'gacha:executeGachaDraws:tombstonedEvents', { idempotent: true })
      return ok(rows.map((row) => row.event_id))
    } catch (queryError) {
      if (isPgMissingTableError(queryError)) {
        return ok([])
      }
      return err(`Database error: ${normalizePgReadError(queryError).message}`)
    }
  }

  private async executeGachaDraws(
    params: ExecuteGachaDrawsParams
  ): Promise<Result<GachaResult>> {
    // 名前付き化した理由と各項目の意味は ExecuteGachaDrawsParams のコメントを参照。
    const {
      streamerId,
      userTwitchId,
      userTwitchUsername,
      drawCount,
      eventId,
      rewardCost,
      collectionName,
      collectionNames,
      guarantee,
      weightsConfig,
      rewardId,
    } = params
    // 確定枠の枚数。drawCount を超える分は無視し、単発は確定なし（ExecuteGachaDrawsParams 参照）。
    const guaranteedSlots =
      guarantee && drawCount > 1 && guarantee.rarities.length > 0
        ? Math.min(Math.max(guarantee.count, 0), drawCount)
        : 0
    const cards: GachaCard[] = []
    let firstResult: GachaResult | null = null
    let persistedBatchCards: GachaCard[] | null = null

    // Issue #512: EventSub再送がバッチ途中(例: 5連中2枚目まで成功、3枚目で
    // 失敗)のリトライを兼ねる場合、常に index=0 からやり直すと1枚目が
    // is_duplicate と判定された時点でバッチ全体を「重複だから何もしない」と
    // 打ち切ってしまい、3枚目以降が永久に実行されないバグがあった(下記
    // resumeFromIndex 起点のループで解消)。単発ドロー(drawCount<=1)は
    // 「1枚目のis_duplicate=バッチ全体が重複」が常に正しくこの問題が起きない
    // ため、追加クエリも不要(ホットパスである単発ガチャに毎回1クエリ増える
    // 無駄を避ける)。
    // Issue #1300: 直近履歴readは #1296 のバッチ冒頭1回取得を維持しつつ、
    // prefix再開チェック(別の独立read)と重ねるため await せず先に起動する。
    // getLatestCardIdForStreamer は全エラーを null へ畳み込み reject しない
    // ため、下の早期return(Duplicate event 等)でこのPromiseがawaitされ
    // なくても unhandled rejection にはならない。
    const latestCardIdRead = this.getLatestCardIdForStreamer(streamerId)
    let resumeFromIndex = 0
    if (eventId && drawCount > 1) {
      const prefixResult = await this.countCompletedDrawPrefix(eventId, drawCount)
      if (!prefixResult.success) {
        return err(prefixResult.error)
      }
      resumeFromIndex = prefixResult.data

      // 全ドローが既に完了済み = 設定変更を挟まない通常のEventSub再送
      // (完全な重複)。呼び出し元は単発ドローの is_duplicate と同じ
      // 'Duplicate event' を「正常系・再通知不要」として静かにスキップする
      // 既存分岐を持つため、同じ文言を返して単発ドローと観測可能な挙動を揃える。
      if (resumeFromIndex >= drawCount) {
        return err('Duplicate event')
      }
    }
    let completedDrawCount = resumeFromIndex
    let requiresPersistedBatch = resumeFromIndex > 0
    // Issue #1296: バッチ冒頭で1回だけDB履歴を読み、以降はこのリクエストで
    // 確定した直前カードを引き継ぐ。15連でも履歴クエリを15回へ増やさない。
    // Issue #1300: ここでもawaitせずPromiseのまま先頭drawへ渡す。低レベル側は
    // 消費点(selectCardFromPool)でのみ解決するため、初回drawのカードプールread
    // とも履歴readの往復が重なる。2枚目以降は成功drawの確定カード(実値)を
    // 引き継ぐため、Promiseが渡るのは先頭drawのみ。
    let previousCardId: string | null | Promise<string | null> = latestCardIdRead

    for (let index = resumeFromIndex; index < drawCount; index += 1) {
      const drawEventId = buildDrawEventId(eventId, index)
      const drawRewardCost = index === 0 ? rewardCost : undefined
      // 位置引数時代は drawEventId/drawRewardCost を4番目/5番目に並べる必要があり、
      // 引数追加でずれると「別の値が event_id としてRPCへ渡る」事故が型では検出
      // できなかった(#1301)。名前付きなら値と意味が一致していることを読むだけで確認できる。
      const result = await this.executeGachaWithoutRepeatProtection({
        streamerId,
        userTwitchId,
        userTwitchUsername,
        eventId: drawEventId,
        rewardCost: drawRewardCost,
        collectionName,
        collectionNames,
        guaranteedRarities:
          guarantee && index >= drawCount - guaranteedSlots ? guarantee.rarities : undefined,
        weightsConfig,
        rewardId,
        chatOutbox: eventId
          ? {
              batchId: eventId,
              drawIndex: index + 1,
              drawCount,
              // Issue #1994: 和集合経路（2パック以上）の抽選スコープは null。
              // RPC のシグネチャは変えず、{packName} はカード payload の
              // collection_name（カード自身の実パック）から解決される。
              collectionName: collectionNames && collectionNames.length >= 2 ? null : collectionName,
            }
          : undefined,
        previousCardId,
      })

      if (!result.success) {
        if (result.error === 'Duplicate event' && eventId && drawCount > 1) {
          // RPCの接続断リトライでは「初回COMMIT成功・応答消失」の後、同じdrawを
          // 再実行してduplicateが返る。このduplicateをバッチ全体の重複として
          // 終端すると、1〜N-1枚だけ確定して最終outboxが永久に作られない。
          // 正本のDB prefixを再読込し、今回のdrawまで進んでいればその次へ飛ぶ。
          const refreshedPrefix = await this.countCompletedDrawPrefix(eventId, drawCount)
          if (!refreshedPrefix.success) {
            return err(refreshedPrefix.error)
          }
          if (refreshedPrefix.data > completedDrawCount) {
            completedDrawCount = refreshedPrefix.data
            requiresPersistedBatch = true
            if (completedDrawCount >= drawCount) {
              // 最終drawのduplicate RPC自身が全履歴からoutboxを冪等再構成済み。
              return err('Duplicate event')
            }
            // 初回COMMIT成功・応答消失では、メモリ上のpreviousCardIdだけが
            // COMMIT済み履歴より1枚古い。次drawの反復抑制もDB正本へ再同期する。
            previousCardId = await this.getLatestCardIdForStreamer(streamerId)
            index = completedDrawCount - 1
            continue
          }
        }

        // 過去のリトライと、このリクエスト中にDBで確認できた進捗を合わせた
        // バッチ全体の確定済み枚数。cards.lengthだけで判定すると、再開
        // 直後の1件目で早速エラーになった場合に「0枚成功」扱いになり、実際は
        // completedDrawCount枚が既に確定済みであるにもかかわらず生の
        // soldOut/DBエラーがそのまま呼び出し元に伝播してしまう(soldOut側の
        // 全額返還処理などが、既に一部カードを受け取ったユーザーに対して
        // 誤って走りかねない)。
        const totalCompleted = completedDrawCount
        if (totalCompleted > 0 && result.error !== 'Duplicate event') {
          logger.warn('Multi-draw gacha stopped after partial success', {
            streamerId,
            userTwitchId,
            eventId,
            resumedFromIndex: resumeFromIndex,
            completedDraws: totalCompleted,
            requestedDraws: drawCount,
            error: result.error,
          })
          // Issue #512: 以前はここで break し、firstResult があれば ok(部分的な
          // cards配列)を返していた。呼び出し元はこれを「N連が要求どおり完了
          // した」結果と区別できず、視聴者はチャネルポイントを消費したのに
          // 一部カードしか受け取れないまま何のエラーも報告されなかった
          // (通知の drawCount 表示も cards.length にフォールバックするため、
          // 要求連数より少ない結果がそのまま「成功」として表示されてしまう)。
          // エラーを返して呼び出し元の reportError 経路に乗せる。既に成功
          // した分は gacha_history 上ロールバックしない(取り消す手段が
          // なく、ユーザーは既にカードを受け取っているため取り消すべきでも
          // ない)ため、EventSub再送があれば上の resumeFromIndex 起点の
          // 再開ロジックにより残りだけ再試行される。
          return err(
            `Partial gacha completion: ${totalCompleted}/${drawCount} draws succeeded before error: ${result.error}`
          )
        }
        return result
      }

      previousCardId = result.data.card.id
      cards.push(result.data.card)
      firstResult ??= result.data
      if (result.data.cards?.length === drawCount) {
        persistedBatchCards = result.data.cards
      }
      completedDrawCount = Math.max(completedDrawCount, index + 1)
    }

    if (!firstResult) {
      return err('Failed to execute gacha draws')
    }
    if (requiresPersistedBatch && !persistedBatchCards) {
      // prefix再開時のローカルcardsは残drawだけなので、そのままpublisherへ渡すと
      // batch, batch:2...へ誤採番して既存drawを上書きし、末尾を欠落させる。
      // versioned RPCの完全batchが無ければ誤ったoverlayを送らずretryableに倒す。
      return err('Completed multi-draw is missing persisted batch cards')
    }

    const completeCards = persistedBatchCards ?? cards

    return ok({
      ...firstResult,
      card: completeCards[0],
      cards: completeCards,
    })
  }

  /**
   * Execute gacha for EventSub channel point redemption
   * Checks both main reward and additional rewards for matching reward ID.
   * Streamer query includes chat announcement settings to avoid a second query in route.ts.
   *
   * EventSubチャネルポイント引き換え用のガチャ実行
   * メイン報酬と追加報酬の両方で報酬IDの一致をチェック。
   * route.ts での2回目のクエリを排除するため、チャット通知設定も同時に取得する。
   */
  async executeGachaForEventSub(
    params: ExecuteGachaForEventParams<{
      broadcaster_user_id: string
      user_id: string
      user_login: string
      user_name: string
      reward: { id: string; cost?: number }
    }>
  ): Promise<Result<GachaResult>> {
    try {
      // 展開は try の内側に置く(低レベル抽選と同じ規約)。params が undefined 等の
      // 不正値でも try の外へ TypeError として投げ出さず、`Unexpected error:` の
      // Result へ正規化して呼出元の Result 処理へ流す。
      const { event, eventId } = params
      // chat_announcement_enabled/template も同時取得してクエリ統合（CPU時間削減）
      // rarity_weights / rarity_weights_scope / pack_rarity_weights は Issue #579
      // (#576 フェーズ2) のパック内レアリティ自動配分に使う。
      // default_card_pack_name (migration 00063, Issue #554) は {packName} プレースホルダで
      // デフォルト(未分類)パックの表示名オーバーライドとして使う(Issue #597)。
      let streamer: {
        id: string
        channel_point_reward_id: string | null
        channel_point_collection_name: string | null
        channel_point_pack_names?: unknown
        chat_announcement_enabled: boolean
        chat_announcement_template: string | null
        chat_announcement_multi_template: string | null
        chat_announcement_multi_show_cards: boolean
        raid_gacha_active_until: string | null
        rarity_weights: Record<string, number> | null
        rarity_weights_scope: string | null
        pack_rarity_weights: Record<string, Record<string, number>> | null
        default_card_pack_name: string | null
      } | null
      let streamerError: GachaReadDriverError | null

      try {
        const rows = await withDbRetry(async () => {
          const { db } = await getDb()
          return db.select({
            id: streamerEventSubGachaRead.id,
            channel_point_reward_id: streamerEventSubGachaRead.channel_point_reward_id,
            channel_point_collection_name: streamerEventSubGachaRead.channel_point_collection_name,
            channel_point_pack_names: streamerEventSubGachaRead.channel_point_pack_names,
            chat_announcement_enabled: streamerEventSubGachaRead.chat_announcement_enabled,
            chat_announcement_template: streamerEventSubGachaRead.chat_announcement_template,
            chat_announcement_multi_template: streamerEventSubGachaRead.chat_announcement_multi_template,
            chat_announcement_multi_show_cards: streamerEventSubGachaRead.chat_announcement_multi_show_cards,
            raid_gacha_active_until: streamerEventSubGachaRead.raid_gacha_active_until,
            rarity_weights: streamerEventSubGachaRead.rarity_weights,
            rarity_weights_scope: streamerEventSubGachaRead.rarity_weights_scope,
            pack_rarity_weights: streamerEventSubGachaRead.pack_rarity_weights,
            default_card_pack_name: streamerEventSubGachaRead.default_card_pack_name,
          }).from(streamerEventSubGachaRead).where(eq(streamerEventSubGachaRead.twitch_user_id, event.broadcaster_user_id)).limit(1)
        }, 'gacha:executeGachaForEventSub:streamer', { idempotent: true })
        streamer = rows[0] ?? null
        streamerError = null
      } catch (error) {
        // Issue #1994: channel_point_pack_names 列のみ未デプロイなら、新列を
        // 含まない本体定義で再読込し '[]'（= 旧単一列を読む）で補完する。
        // それ以外の列欠落・接続障害は従来どおり streamerError として報告する。
        if (isPgMissingNamedColumnError(error, ['channel_point_pack_names'])) {
          try {
            const rows = await withDbRetry(async () => {
              const { db } = await getDb()
              return db.select({
                id: streamers.id,
                channel_point_reward_id: streamers.channel_point_reward_id,
                channel_point_collection_name: streamers.channel_point_collection_name,
                chat_announcement_enabled: streamers.chat_announcement_enabled,
                chat_announcement_template: streamers.chat_announcement_template,
                chat_announcement_multi_template: streamers.chat_announcement_multi_template,
                chat_announcement_multi_show_cards: streamers.chat_announcement_multi_show_cards,
                raid_gacha_active_until: streamers.raid_gacha_active_until,
                rarity_weights: streamers.rarity_weights,
                rarity_weights_scope: streamers.rarity_weights_scope,
                pack_rarity_weights: streamers.pack_rarity_weights,
                default_card_pack_name: streamers.default_card_pack_name,
              }).from(streamers).where(eq(streamers.twitch_user_id, event.broadcaster_user_id)).limit(1)
            }, 'gacha:executeGachaForEventSub:streamer(no pack_names)', { idempotent: true })
            streamer = rows[0] ? { ...rows[0], channel_point_pack_names: [] } : null
            streamerError = null
          } catch (fallbackError) {
            streamer = null
            streamerError = normalizePgReadError(fallbackError)
          }
        } else {
          streamer = null
          streamerError = normalizePgReadError(error)
        }
      }

      // Issue #579 (#576 フェーズ2): rarity_weights_scope / pack_rarity_weights は
      // migration 00065(#578)で追加された列で、channel_point_collection_name
      // (00061)より後発のため、この2列だけが欠落し他の列は揃っている状態が
      // 現実的な唯一のデプロイ窓シナリオ(逆に collection_name だけが欠落する
      // ケースでは、より後発のこの2列も必然的に欠落している)。両者は同一
      // マイグレーションファイルで追加され常に一緒にデプロイされるため、
      // 既存の1列ずつ剥がすチェイン方式ではなく1回のリトライにまとめる。
      // rarity_weights (安定した既存列, migration 00025) は保持したまま
      // 再取得する。欠落時は rarity_weights_scope=null
      // (resolveRarityWeightsForPool は null/undefined を 'global' として扱う)
      // / pack_rarity_weights=null (パック別上書きなし) を安全側デフォルトとする。
      // PlanetScale 側で 42703 が出た場合も、停止予定の旧 provider へ跨いだ
      // fallback は行わない。異なる DB の古い状態を読んで抽選する危険を避けるため、
      // 現行経路のエラーとして停止し、migration 不足を明示的に修復する。

      // Issue #393: targeted fallback when ONLY channel_point_collection_name is
      // missing (00061 deploy window). Re-select WITHOUT that column but WITH all
      // the other columns intact — crucially raid_gacha_active_until — so that
      // raid-limited rewards are NOT wrongly skipped (which would consume channel
      // points without running gacha). Runs before the broad
      // isStreamerSettingsSchemaError fallback, which would otherwise null out
      // raid_gacha_active_until. 列が複数欠落していれば後続の広域 fallback が拾う。
      // rarity_weights_scope/pack_rarity_weights はこの分岐に来る時点で確実に
      // 未デプロイ(上のコメント参照)なので選択せず null 固定にする。




      if (streamerError) {
        return err(`Database error fetching streamer: ${streamerError.message}`)
      }

      if (!streamer) {
        return err('Streamer not found')
      }

      // Issue #1994: 実効のパック割り当てを抽選引数へ展開する。
      // 0要素 = 全カード、1要素 = 従来の単一パック経路、2要素以上 = 和集合経路。
      const toDrawScope = (names: readonly string[]) =>
        names.length >= 2
          ? { collectionName: null as string | null, collectionNames: names }
          : { collectionName: (names[0] ?? null) as string | null, collectionNames: undefined }

      // ガチャ実行用のヘルパー: 結果にストリーマー情報を付加して返す
      // Issue #393: collectionName を受け取り、指定パックに抽選対象を絞る
      // Issue #1994: collectionNames（2要素以上）を受け取り、和集合プールに絞る
      const executeAndAttachStreamer = async (
        drawCount = 1,
        collectionName?: string | null,
        collectionNames?: readonly string[],
        guarantee?: { rarities: readonly string[]; count: number } | null
      ): Promise<Result<GachaResult>> => {
        const scope = collectionNames ? toDrawScope(collectionNames) : { collectionName, collectionNames: undefined }
        const result = await this.executeGachaDraws({
          streamerId: streamer.id,
          userTwitchId: event.user_id,
          userTwitchUsername: event.user_name,
          drawCount,
          eventId,
          rewardCost: event.reward.cost,
          collectionName: scope.collectionName,
          collectionNames: scope.collectionNames,
          guarantee,
          weightsConfig: {
            rarityWeightsScope: streamer.rarity_weights_scope,
            rarityWeights: streamer.rarity_weights,
            packRarityWeights: streamer.pack_rarity_weights,
          },
          // Issue #591: gacha_history.reward_id に永続化するため、実際に
          // マッチした報酬ID(メイン報酬 or 追加報酬、いずれも event.reward.id
          // は同一のEventSub通知由来)をそのまま forward する。
          rewardId: event.reward.id,
        })
        if (!result.success) return result
        return ok({
          ...result.data,
          rewardId: event.reward.id,
          // Issue #597: {packName} プレースホルダ解決用に、この抽選が絞られた
          // パックの collection_name をそのまま結果に持たせる。
          // Issue #1994: 和集合経路の抽選スコープは null（{packName} は当たった
          // カード自身のパックから解決される。eventsub-redemption.ts 参照）。
          collectionName: scope.collectionNames ? null : (scope.collectionName ?? null),
          streamer: {
            id: streamer.id,
            chat_announcement_enabled: streamer.chat_announcement_enabled,
            chat_announcement_template: streamer.chat_announcement_template,
            chat_announcement_multi_template: streamer.chat_announcement_multi_template,
            chat_announcement_multi_show_cards: streamer.chat_announcement_multi_show_cards ?? true,
            default_card_pack_name: streamer.default_card_pack_name ?? null,
          },
        })
      }

      // Check if the reward ID matches the main reward
      // メイン報酬のIDと一致するかチェック
      if (streamer.channel_point_reward_id === event.reward.id) {
        // Issue #1994: メイン報酬の複数パック割り当て（channel_point_pack_names）。
        // 列欠落フォールバック時は []（= 旧単一列を読む）で補完済み。
        const effectiveNames = resolveEffectiveRewardPackNames(
          streamer.channel_point_pack_names,
          streamer.channel_point_collection_name,
        )
        // Issue #393: メイン報酬に紐付くパックで抽選対象を絞る
        return await executeAndAttachStreamer(1, undefined, effectiveNames)
      }

      // Check if the reward ID matches any additional reward
      // 追加報酬のいずれかと一致するかチェック
      let additionalReward: {
        id: string
        draw_count: number
        is_raid_limited: boolean
        collection_name: string | null
        // Issue #1994: 複数パック割り当て。列欠落フォールバック時は [] 補完
        // （= 旧単一列を読む）。
        reward_pack_names: unknown
        // レアリティ確定枠。列欠落フォールバック時は []（= 確定なし）/ 0 補完。
        guaranteed_rarities: unknown
        guaranteed_count: unknown
      } | null
      let additionalError: GachaReadDriverError | null
      const additionalRewardWhere = and(
        eq(streamerAdditionalGachaRewards.streamer_id, streamer.id),
        eq(streamerAdditionalGachaRewards.reward_id, event.reward.id),
      )
      // 読み取りの縮退チェイン（新しい列の定義ほど先に試す）:
      //   1. 確定列まで含む全列（通常はここで成功。EventSub のホットパスなので追加往復なし）
      //   2. 確定列が未デプロイ（42703 で列名が確定列）: reward_pack_names までの定義 + 確定なし補完
      //   3. reward_pack_names が未デプロイ（1 か 2 の失敗列名）: 本体定義の旧単一列のみ +
      //      確定なし・パック空補完
      // 各段の判定は「その段で失敗した列名」に限る（isPgMissingNamedColumnError）。接続断など
      // 列欠落以外のエラーは握りつぶさず additionalError へ畳む（従来と同じ）。
      const readAdditionalReward = async () => {
        try {
          const rows = await withDbRetry(async () => {
            const { db } = await getDb()
            return db.select({
              id: streamerAdditionalGachaRewardsWithGuarantee.id,
              draw_count: streamerAdditionalGachaRewardsWithGuarantee.draw_count,
              is_raid_limited: streamerAdditionalGachaRewardsWithGuarantee.is_raid_limited,
              collection_name: streamerAdditionalGachaRewardsWithGuarantee.collection_name,
              reward_pack_names: streamerAdditionalGachaRewardsWithGuarantee.reward_pack_names,
              guaranteed_rarities: streamerAdditionalGachaRewardsWithGuarantee.guaranteed_rarities,
              guaranteed_count: streamerAdditionalGachaRewardsWithGuarantee.guaranteed_count,
            }).from(streamerAdditionalGachaRewardsWithGuarantee).where(additionalRewardWhere).limit(1)
          }, 'gacha:executeGachaForEventSub:additionalReward', { idempotent: true })
          return rows[0] ?? null
        } catch (error) {
          const missingGuarantee = isPgMissingNamedColumnError(error, GUARANTEE_COLUMN_NAMES)
          // PostgreSQL は SELECT 列のうち最初に見つけた欠落列だけを報告する。reward_pack_names は
          // 確定列より前に並べているので、両方未デプロイならこちらが先に報告される。
          const missingPackNames = isPgMissingNamedColumnError(error, ['reward_pack_names'])
          if (!missingGuarantee && !missingPackNames) {
            throw error
          }
          if (missingGuarantee) {
            // 確定列だけ未デプロイ: パック列までの定義で再読込し、確定なしを補う。
            try {
              const rows = await withDbRetry(async () => {
                const { db } = await getDb()
                return db.select({
                  id: streamerAdditionalGachaRewardsWithPackNames.id,
                  draw_count: streamerAdditionalGachaRewardsWithPackNames.draw_count,
                  is_raid_limited: streamerAdditionalGachaRewardsWithPackNames.is_raid_limited,
                  collection_name: streamerAdditionalGachaRewardsWithPackNames.collection_name,
                  reward_pack_names: streamerAdditionalGachaRewardsWithPackNames.reward_pack_names,
                }).from(streamerAdditionalGachaRewardsWithPackNames).where(additionalRewardWhere).limit(1)
              }, 'gacha:executeGachaForEventSub:additionalReward(no guarantee)', { idempotent: true })
              return rows[0] ? { ...rows[0], guaranteed_rarities: [], guaranteed_count: 0 } : null
            } catch (packNamesError) {
              // Issue #1994: reward_pack_names 列も未デプロイなら、新列を除いた
              // 本体定義で再試行し旧単一列だけで動作する（メイン報酬と同じ規約）。
              if (!isPgMissingNamedColumnError(packNamesError, ['reward_pack_names'])) {
                throw packNamesError
              }
            }
          }
        }
        const rows = await withDbRetry(async () => {
          const { db } = await getDb()
          return db.select({
            id: streamerAdditionalGachaRewards.id,
            draw_count: streamerAdditionalGachaRewards.draw_count,
            is_raid_limited: streamerAdditionalGachaRewards.is_raid_limited,
            collection_name: streamerAdditionalGachaRewards.collection_name,
          }).from(streamerAdditionalGachaRewards).where(additionalRewardWhere).limit(1)
        }, 'gacha:executeGachaForEventSub:additionalReward(no pack_names)', { idempotent: true })
        return rows[0] ? { ...rows[0], reward_pack_names: [], guaranteed_rarities: [], guaranteed_count: 0 } : null
      }
      try {
        additionalReward = await readAdditionalReward()
        additionalError = null
      } catch (error) {
        additionalReward = null
        additionalError = normalizePgReadError(error)
      }

      // Deploy-window fallback: only the collection_name column is missing.
      // Handled separately from raid-option errors so we don't needlessly block
      // the additional reward gacha (it just falls back to "all cards").
      // collection_name 列のみ未デプロイなら null fallback（追加報酬ガチャは止めない）。


      if (isRaidOptionsSchemaError(additionalError)) {
        logger.warn('Additional reward options schema is unavailable; refusing to execute a 1-draw fallback', {
          rewardId: event.reward.id,
          streamerId: streamer.id,
          error: additionalError?.message,
        })
        return err(ADDITIONAL_REWARD_OPTIONS_UNAVAILABLE)
      }

      // maybeSingle()を使用しているため、行が見つからない場合はerrorではなくdata=nullが返る
      if (additionalError) {
        logger.warn(`Error checking additional reward: ${additionalError.message}`)
        return err(`Database error checking additional reward: ${additionalError.message}`)
      }

      if (additionalReward) {
        if (additionalReward.is_raid_limited && !isRaidGachaActive(streamer.raid_gacha_active_until)) {
          logger.info('Raid-limited gacha skipped because raid gacha is inactive', {
            rewardId: event.reward.id,
            streamerId: streamer.id,
            raidGachaActiveUntil: streamer.raid_gacha_active_until,
          })
          return err('Raid-limited reward inactive')
        }

        // Additional reward matched, execute gacha
        // 追加報酬が一致したのでガチャを実行
        // Issue #641: upper bound raised from 10 to 15 (fixed limit, confirmed by owner).
        const drawCount = Math.min(Math.max(Number(additionalReward.draw_count ?? 1), 1), 15)
        const effectiveNames = resolveEffectiveRewardPackNames(
          additionalReward.reward_pack_names,
          additionalReward.collection_name,
        )
        // レアリティ確定枠。DB の CHECK が count<=draw_count / N連のみを保証するが、
        // 読み取り側でも drawCount の範囲へ丸める（executeGachaDraws が最終的に clamp する）。
        const guaranteeRarities = normalizeStoredGuaranteedRarities(additionalReward.guaranteed_rarities)
        const guaranteeCount = normalizeStoredGuaranteedCount(additionalReward.guaranteed_count)
        const guarantee =
          drawCount > 1 && guaranteeCount > 0 && guaranteeRarities.length > 0
            ? { rarities: guaranteeRarities, count: Math.min(guaranteeCount, drawCount) }
            : null
        logger.info(`Gacha triggered by additional reward: rewardId=${event.reward.id}, streamerId=${streamer.id}, drawCount=${drawCount}, raidLimited=${Boolean(additionalReward.is_raid_limited)}, packNames=${effectiveNames.length > 0 ? effectiveNames.join('|') : 'all'}${guarantee ? `, guarantee=${guarantee.count}x[${guarantee.rarities.join('|')}]` : ''}`)
        // Issue #393/#1994: 追加報酬に紐付くパック（単一 or 和集合）で抽選対象を絞る
        return await executeAndAttachStreamer(drawCount, undefined, effectiveNames, guarantee)
      }

      return err('Reward ID mismatch')
    } catch (error) {
      return err(`Unexpected error: ${error}`)
    }
  }

  async executeGachaForRaidEvent(
    params: ExecuteGachaForEventParams<{
      to_broadcaster_user_id: string
      from_broadcaster_user_id: string
      from_broadcaster_user_login?: string
      from_broadcaster_user_name?: string
    }>
  ): Promise<Result<GachaResult>> {
    try {
      // 展開は try の内側に置く(低レベル抽選と同じ規約)。不正な params でも
      // `Unexpected error:` の Result へ正規化され、reject が漏れない。
      const { event, eventId } = params
      let streamer: {
        id: string
        chat_announcement_enabled: boolean
        chat_announcement_template: string | null
        chat_announcement_multi_template: string | null
        chat_announcement_multi_show_cards: boolean
        raid_gacha_draw_count: number
      } | null
      let streamerError: GachaReadDriverError | null
      try {
        const rows = await withDbRetry(async () => {
          const { db } = await getDb()
          return db.select({
            id: streamers.id,
            chat_announcement_enabled: streamers.chat_announcement_enabled,
            chat_announcement_template: streamers.chat_announcement_template,
            chat_announcement_multi_template: streamers.chat_announcement_multi_template,
            chat_announcement_multi_show_cards: streamers.chat_announcement_multi_show_cards,
            raid_gacha_draw_count: streamers.raid_gacha_draw_count,
          }).from(streamers).where(eq(streamers.twitch_user_id, event.to_broadcaster_user_id)).limit(1)
        }, 'gacha:executeGachaForRaidEvent:streamer', { idempotent: true })
        streamer = rows[0] ?? null
        streamerError = null
      } catch (error) {
        streamer = null
        streamerError = normalizePgReadError(error)
      }



      if (streamerError || !streamer) {
        return err('Streamer not found')
      }

      // Issue #641: upper bound raised from 10 to 15 (fixed limit, confirmed by owner).
      const drawCount = Math.min(Math.max(Number(streamer.raid_gacha_draw_count ?? 0), 0), 15)
      if (drawCount < 1) {
        return err('Raid gacha disabled')
      }

      const userName = event.from_broadcaster_user_name || event.from_broadcaster_user_login || event.from_broadcaster_user_id
      const result = await this.executeGachaDraws({
        streamerId: streamer.id,
        userTwitchId: event.from_broadcaster_user_id,
        userTwitchUsername: userName,
        drawCount,
        eventId,
        // レイドガチャはチャネルポイント報酬に紐付かないため reward_cost /
        // reward_id を持たない(#591)。
      })

      if (!result.success) return result

      return ok({
        ...result.data,
        streamer: {
          id: streamer.id,
          chat_announcement_enabled: streamer.chat_announcement_enabled,
          chat_announcement_template: streamer.chat_announcement_template,
          chat_announcement_multi_template: streamer.chat_announcement_multi_template,
          chat_announcement_multi_show_cards: streamer.chat_announcement_multi_show_cards ?? true,
        },
      })
    } catch (error) {
      return err(`Unexpected error: ${error}`)
    }
  }
}
