// 公式交換所のリクエスト body の解析と検証(純関数。DB は読まない)。
// 設計の正本: tasks/plans/card-exchange-shop.md §3.1 / §3.4 / §5.1 / §5.3。
//
// ルールの保存は2段階に分ける:
//   1. parseCardExchangeRulesBody — body だけで分かること(形・正規化・境界値・
//      自己ループ・重複の組・総数)
//   2. planCardExchangeRulesSave  — 呼び出し側が読んだ DB の現状と突き合わせること
//      (不変項目の変更・カードの持ち主・コンプ報酬・レアリティ一覧・循環)と、
//      差分(DELETE / UPDATE / INSERT)の組み立て
//
// どちらの検証も DB 側(CHECK・UNIQUE・トリガー・RPC)にもある。ここは利用者に分かる
// エラーを、書き込む前に返すための層。

import {
  MAX_RARITY_KEY_LENGTH,
  RARITY_BIDI_OVERRIDE_REGEX,
  RARITY_CONTROL_CHAR_REGEX,
} from "@/lib/constants";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

import {
  MAX_CARD_EXCHANGE_ITEMS,
  MAX_CARD_EXCHANGE_OUTPUTS,
  MAX_CARD_EXCHANGE_QUANTITY,
  MAX_CARD_EXCHANGE_RULES,
  MIN_CARD_EXCHANGE_QUANTITY,
} from "./constants";
import type { CardExchangeSaveErrorCode } from "./errors";
import { findCardExchangeCycle } from "./graph";

/**
 * ルールの入力。種類ごとに使う列は片方だけで、もう片方は null にそろえる
 * (DB の列、交換 RPC の p_expected_input_rarity / p_expected_input_card_id と同じ形)。
 */
export type CardExchangeRuleInputSide =
  | { ruleType: "rarity"; inputRarity: string; inputCardId: null }
  | { ruleType: "card"; inputRarity: null; inputCardId: string };

/** ルールの内容(「何を N 枚 → どのカードを M 枚」)。 */
export type CardExchangeRuleTerms = CardExchangeRuleInputSide & {
  inputQuantity: number;
  outputCardId: string;
  outputQuantity: number;
};

/** 保存 body の1行。id が null なら新しいルール。 */
export type CardExchangeRuleDraft = CardExchangeRuleTerms & {
  id: string | null;
  enabled: boolean;
  /**
   * 受け取りカードを未所持の視聴者にだけモザイク表示するか。
   * undefined は body での省略を表す。既存行では保存済みの現在値を維持し、新規行では
   * false にする(古いタブが mosaicOutput を送らない保存で、配信者がオンにした公開設定が
   * 勝手に戻らないようにするため)。CardExchangeRuleTerms には含めない(交換の
   * compare-and-set の対象ではない可変項目。enabled と同じ扱い)。
   */
  mosaicOutput?: boolean;
  /**
   * 交換に出すカード(ルールが card のときの入力カード)を未所持の視聴者にだけ
   * モザイク表示するか。mosaicOutput とは独立した設定で、undefined は body での省略を
   * 表す。既存行では保存済みの現在値を維持し、新規行では false にする(古いタブが
   * mosaicInput を送らない保存で、配信者がオンにした設定が勝手に戻らないようにするため)。
   * レアリティ別ルールには入力カードが無いので true は受け付けない(parse で拒否し、
   * DB の CHECK card_exchange_rules_mosaic_input_card_only でも false を強制する)。
   * CardExchangeRuleTerms には含めない(交換の compare-and-set の対象ではない可変項目)。
   */
  mosaicInput?: boolean;
};

/** DB に保存済みのルール。 */
export type CardExchangeStoredRule = CardExchangeRuleTerms & {
  id: string;
  enabled: boolean;
  /** 既定は false。有効/無効と同じく保存 API で変更できる。 */
  mosaicOutput: boolean;
  /** 既定は false。カード個別ルールだけ true にできる(レアリティ別ルールは常に false)。 */
  mosaicInput: boolean;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseUuid(value: unknown): string | null {
  return typeof value === "string" ? normalizeCanonicalUuid(value) : null;
}

/**
 * レアリティ名を正規化する。カスタムレアリティの保存(/api/streamer/settings)と同じ規則:
 * trim + NFC の後で、長さ 1〜40、制御文字と Bidi 制御文字を禁止。規則がずれると、
 * 一覧にある名前と一致しないルールができてしまう。
 */
export function normalizeCardExchangeRarity(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const rarity = value.trim().normalize("NFC");
  if (
    rarity.length < 1
    || rarity.length > MAX_RARITY_KEY_LENGTH
    || RARITY_CONTROL_CHAR_REGEX.test(rarity)
    || RARITY_BIDI_OVERRIDE_REGEX.test(rarity)
  ) {
    return null;
  }
  return rarity;
}

/** N・M。整数の 1〜100 だけを受ける("5" のような文字列は変換しない)。 */
function parseRuleQuantity(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < MIN_CARD_EXCHANGE_QUANTITY || value > MAX_CARD_EXCHANGE_QUANTITY) return null;
  return value;
}

/** 保存 body の1行と、交換 body の `expected` で共通の部分を読む。不正なら null。 */
function parseRuleTerms(record: Record<string, unknown>): CardExchangeRuleTerms | null {
  const inputQuantity = parseRuleQuantity(record.inputQuantity);
  const outputQuantity = parseRuleQuantity(record.outputQuantity);
  const outputCardId = parseUuid(record.outputCardId);
  if (inputQuantity === null || outputQuantity === null || outputCardId === null) return null;
  const common = { inputQuantity, outputCardId, outputQuantity };

  // 使わない側の列は、省略か null だけを許す。値が入っていたら、どちらの意味なのかが
  // 決められないので拒否する。
  if (record.ruleType === "rarity") {
    const inputRarity = normalizeCardExchangeRarity(record.inputRarity);
    if (inputRarity === null || record.inputCardId != null) return null;
    return { ruleType: "rarity", inputRarity, inputCardId: null, ...common };
  }
  if (record.ruleType === "card") {
    const inputCardId = parseUuid(record.inputCardId);
    if (inputCardId === null || record.inputRarity != null) return null;
    return { ruleType: "card", inputRarity: null, inputCardId, ...common };
  }
  return null;
}

// ---------------------------------------------------------------------------
// PUT /api/streamer/card-exchange-rules
// ---------------------------------------------------------------------------

export type CardExchangeRulesParseResult =
  | { ok: true; rules: CardExchangeRuleDraft[]; deleteRuleIds: string[] }
  | {
      ok: false;
      code: Extract<
        CardExchangeSaveErrorCode,
        | "INVALID_REQUEST"
        | "EXCHANGE_RULE_LIMIT"
        | "EXCHANGE_RULE_SELF_LOOP"
        | "EXCHANGE_RULE_DUPLICATE"
      >;
      /** 問題のある行(body の rules 内の位置)。body 全体の問題では無い。 */
      ruleIndex?: number;
    };

/**
 * 保存 body `{ rules: [...], deleteRuleIds: [...] }` を解析する。
 *
 * 削除は推論しない。かつて「rules は保存後の全体で、送られなかった行は削除」という
 * 全置換だったが、古いタブで保存すると、別のタブで追加した(= そのタブが知らない)
 * ルールまで黙って消えた。削除は `deleteRuleIds`(利用者が削除操作をした行の id)
 * だけに行い、body に無い保存済みルールには触れない。`deleteRuleIds` を必須に
 * しているのは、送り忘れたクライアントで削除だけが黙って効かない状態を防ぐため
 * (削除できないことに気付けない利用者被害より、保存エラーで表面化する方がよい)。
 * body に streamerId があっても読まない(配信者はセッションから決める)。
 */
export function parseCardExchangeRulesBody(body: unknown): CardExchangeRulesParseResult {
  const rawBody = asRecord(body);
  const rawRules = rawBody?.rules;
  if (!Array.isArray(rawRules)) return { ok: false, code: "INVALID_REQUEST" };
  if (rawRules.length > MAX_CARD_EXCHANGE_RULES) {
    return { ok: false, code: "EXCHANGE_RULE_LIMIT" };
  }

  // 配信者が同時に持てるルールは MAX_CARD_EXCHANGE_RULES までなので、1回の保存で
  // 削除しうる id の数もそれを超えない。
  const rawDeleteIds = rawBody?.deleteRuleIds;
  if (!Array.isArray(rawDeleteIds) || rawDeleteIds.length > MAX_CARD_EXCHANGE_RULES) {
    return { ok: false, code: "INVALID_REQUEST" };
  }
  const deleteRuleIds: string[] = [];
  const rules: CardExchangeRuleDraft[] = [];
  const seenIds = new Set<string>();
  const seenPairs = new Set<string>();

  for (const [ruleIndex, raw] of rawRules.entries()) {
    const invalid = { ok: false, code: "INVALID_REQUEST", ruleIndex } as const;
    const record = asRecord(raw);
    if (!record || typeof record.enabled !== "boolean") return invalid;
    // mosaicOutput は省略を許すが、指定されたら boolean だけを受ける(null や "true" は
    // 拒否する)。省略時はプロパティ自体を付けず、差分の組み立てで「維持/既定 false」を
    // 判定できるようにする。
    if (record.mosaicOutput !== undefined && typeof record.mosaicOutput !== "boolean") return invalid;
    // mosaicInput も省略可・boolean のみ。加えて、レアリティ別ルールには入力カードが
    // 存在しないので true を拒否する(false や省略は受け付ける)。DB の CHECK と
    // 同じ規則を、書き込む前に分かるエラーとして返すための層。
    if (record.mosaicInput !== undefined) {
      if (typeof record.mosaicInput !== "boolean") return invalid;
      if (record.ruleType === "rarity" && record.mosaicInput) return invalid;
    }
    const terms = parseRuleTerms(record);
    if (!terms) return invalid;

    let id: string | null = null;
    if (record.id != null) {
      id = parseUuid(record.id);
      // 同じ id が2行あると、どちらの内容で UPDATE するかが決まらない。
      if (id === null || seenIds.has(id)) return invalid;
      seenIds.add(id);
    }

    // 以下の比較はどれも正規化の後で行う(大文字の UUID や前後の空白で素通りさせない)。
    if (terms.inputCardId === terms.outputCardId) {
      return { ok: false, code: "EXCHANGE_RULE_SELF_LOOP", ruleIndex };
    }
    // (入力, 受け取り) の組は種類ごとに1本(DB の partial UNIQUE 2本と同じ)。
    const pair = rulePairKey(terms);
    if (seenPairs.has(pair)) {
      return { ok: false, code: "EXCHANGE_RULE_DUPLICATE", ruleIndex };
    }
    seenPairs.add(pair);

    rules.push({
      ...terms,
      id,
      enabled: record.enabled,
      ...(record.mosaicOutput === undefined ? {} : { mosaicOutput: record.mosaicOutput }),
      ...(record.mosaicInput === undefined ? {} : { mosaicInput: record.mosaicInput }),
    });
  }

  // deleteRuleIds は UUID の配列。重複は削除対象を一意に決められないわけではないが、
  // 送り側の状態管理の誤りを表面化させるため拒否する。rules に残した id と同じ id を
  // 消すのは矛盾した指示なので、こちらも拒否する(どちらが勝つかを決めない)。
  const seenDeleteIds = new Set<string>();
  for (const raw of rawDeleteIds) {
    const id = parseUuid(raw);
    if (id === null || seenDeleteIds.has(id) || seenIds.has(id)) {
      return { ok: false, code: "INVALID_REQUEST" };
    }
    seenDeleteIds.add(id);
    deleteRuleIds.push(id);
  }

  return { ok: true, rules, deleteRuleIds };
}

/**
 * ルールの一意性のキー: 種類・入力・受け取り(DB の partial UNIQUE 2本と同じ列)。
 * 区切り文字の衝突を避けるため JSON で作る。
 */
function rulePairKey(
  rule: Pick<CardExchangeStoredRule, "ruleType" | "inputRarity" | "inputCardId" | "outputCardId">,
): string {
  return JSON.stringify([
    rule.ruleType,
    rule.ruleType === "rarity" ? rule.inputRarity : rule.inputCardId,
    rule.outputCardId,
  ]);
}

/** 保存の検証に使う、DB の現状。呼び出し側が保存トランザクションの中で読んで渡す。 */
export type CardExchangeSaveSnapshot = {
  /** この配信者の保存済みルール(全件)。 */
  existingRules: readonly CardExchangeStoredRule[];
  /** この配信者のレアリティ一覧(既定 4 種 + custom_rarities)。 */
  rarities: ReadonlySet<string>;
  /**
   * この配信者のカード(キーは小文字の UUID)。ルールが指すカードがここに無ければ、
   * 他配信者のカードか存在しないカード。
   */
  cards: ReadonlyMap<string, { isCompletionReward: boolean }>;
};

/** 差分。DELETE → UPDATE → INSERT の順に実行する(設計書 §5.1)。 */
export type CardExchangeSavePlan = {
  deleteIds: string[];
  /** 変えられる列は N・M・有効/無効・モザイク表示(受け取り/入力)だけ。内容が変わった行だけが入る。 */
  updates: {
    id: string;
    inputQuantity: number;
    outputQuantity: number;
    enabled: boolean;
    mosaicOutput: boolean;
    mosaicInput: boolean;
  }[];
  inserts: CardExchangeRuleDraft[];
};

export type CardExchangeSavePlanResult =
  | { ok: true; plan: CardExchangeSavePlan }
  | {
      ok: false;
      code: Exclude<CardExchangeSaveErrorCode, "EXCHANGE_RULE_CYCLE">;
      ruleIndex: number;
    }
  | {
      ok: false;
      code: "EXCHANGE_RULE_CYCLE";
      /**
       * 循環をなすルール(辿る順)。新しい行には id が無いので、画面が行に印を
       * 付けられるように body 内の位置も返す。
       */
      cycle: { ruleIndex: number; id: string | null }[];
    };

/**
 * 解析済みの body(parseCardExchangeRulesBody の結果)を DB の現状と突き合わせ、
 * 問題が無ければ差分を返す。
 *
 * 削除は `deleteRuleIds` にある id だけ。他のタブ・端末で追加されたルールは
 * この保存では触らない(全置換で黙って消える事故の防止。設計書 §5.1 の改訂)。
 * deleteRuleIds にあっても DB に無い id(先に他のタブが消した・カード削除の
 * CASCADE で消えた)は、冪等な再送と同じく無視する。
 */
export function planCardExchangeRulesSave(
  rules: readonly CardExchangeRuleDraft[],
  snapshot: CardExchangeSaveSnapshot,
  deleteRuleIds: readonly string[],
): CardExchangeSavePlanResult {
  const existingById = new Map(snapshot.existingRules.map((rule) => [rule.id, rule]));
  // この保存の後も残る保存済みルールの組。body に無い行(他のタブで追加された行)も残るので、
  // 新規行はこれとも比べる。比べないと INSERT が DB の partial UNIQUE(23505)で失敗し、
  // 何度保存しても直らない原因不明の 500 になる。削除する行の組は、追加し直せるように外す。
  const deleteIdSet = new Set(deleteRuleIds);
  const remainingPairs = new Set(
    snapshot.existingRules.filter((rule) => !deleteIdSet.has(rule.id)).map(rulePairKey),
  );
  const updates: CardExchangeSavePlan["updates"] = [];
  const inserts: CardExchangeRuleDraft[] = [];

  for (const [ruleIndex, rule] of rules.entries()) {
    let unchanged = false;
    // 省略時のモザイク表示: 既存行は保存済みの現在値を維持し、新規行は false にする。
    // 旧アプリ(古いタブ)の保存 body には mosaicOutput が無いので、ここで現在値へ倒す
    // ことで、オンにした設定が知らないうちに公開へ戻るのを防ぐ。
    const mosaicOutput = rule.mosaicOutput ?? false;
    const mosaicInput = rule.mosaicInput ?? false;
    // レアリティ別ルールの mosaicInput=true は parse で拒否するが、plan を直接呼ぶ
    // 呼び出し側や将来の経路でも入力カードの無いルールを対象にしないよう、ここでも拒否する。
    if (rule.ruleType === "rarity" && rule.mosaicInput === true) {
      return { ok: false, code: "INVALID_REQUEST", ruleIndex };
    }
    if (rule.id !== null) {
      const stored = existingById.get(rule.id);
      // 他の画面で削除された(カード削除の CASCADE を含む)か、他配信者のルール。
      if (!stored) return { ok: false, code: "EXCHANGE_RULE_NOT_FOUND", ruleIndex };
      // 種類・入力・受け取りは id ごとに不変。変えるときは id を外して送る(削除して追加)。
      if (
        stored.ruleType !== rule.ruleType
        || stored.inputRarity !== rule.inputRarity
        || stored.inputCardId !== rule.inputCardId
        || stored.outputCardId !== rule.outputCardId
      ) {
        return { ok: false, code: "EXCHANGE_RULE_IMMUTABLE", ruleIndex };
      }
      const nextMosaicOutput = rule.mosaicOutput ?? (stored.mosaicOutput === true);
      // mosaicInput も受け取り側とは独立に、省略なら保存済みの現在値を維持する。
      // レアリティ別ルールは常に false(DB CHECK と同じ。壊れた保存値があれば false へ直す)。
      const nextMosaicInput = rule.ruleType === "card"
        ? (rule.mosaicInput ?? (stored.mosaicInput === true))
        : false;
      unchanged =
        stored.inputQuantity === rule.inputQuantity
        && stored.outputQuantity === rule.outputQuantity
        && stored.enabled === rule.enabled
        && (stored.mosaicOutput === true) === nextMosaicOutput
        && (stored.mosaicInput === true) === nextMosaicInput;
      if (!unchanged) {
        updates.push({
          id: rule.id,
          inputQuantity: rule.inputQuantity,
          outputQuantity: rule.outputQuantity,
          enabled: rule.enabled,
          mosaicOutput: nextMosaicOutput,
          mosaicInput: nextMosaicInput,
        });
      }
    } else {
      if (remainingPairs.has(rulePairKey(rule))) {
        return { ok: false, code: "EXCHANGE_RULE_DUPLICATE", ruleIndex };
      }
      // 新規行で省略された場合は DB の DEFAULT と同じ false を明示して入れる。
      // レアリティ別ルールの mosaicInput は常に false にする。
      inserts.push({
        ...rule,
        mosaicOutput,
        mosaicInput: rule.ruleType === "card" ? mosaicInput : false,
      });
    }

    const outputCard = snapshot.cards.get(rule.outputCardId);
    const inputCard = rule.ruleType === "card" ? snapshot.cards.get(rule.inputCardId) : null;
    // inputCard の null はレアリティ別(入力カードが無い)、undefined は見つからない。
    if (!outputCard || inputCard === undefined) {
      return { ok: false, code: "EXCHANGE_RULE_FOREIGN_CARD", ruleIndex };
    }

    // ここから下は、保存した後でも変わりうる状態の検査。内容を変えずに再送された
    // 保存済みルールには適用しない。適用すると、レアリティが一覧から消えた・
    // 受け取りカードが報酬になった行が1つあるだけで、他の行の編集も保存できなくなる
    // (設計書 §3.1。報酬も同じ考え方を当てはめた)。
    // 使えないルールで交換が成立しないことは、実行時に RPC が保証する。
    if (unchanged) continue;
    if (rule.ruleType === "rarity" && !snapshot.rarities.has(rule.inputRarity)) {
      return { ok: false, code: "EXCHANGE_RULE_UNKNOWN_RARITY", ruleIndex };
    }
    if (outputCard.isCompletionReward) {
      return { ok: false, code: "EXCHANGE_RULE_REWARD_OUTPUT", ruleIndex };
    }
  }

  // body のカード個別ルールが非循環であること。無効のルールも辺に数える。
  // body に無い保存済みルールとの循環は画面に印を付ける行が無いため、ここでは調べず
  // COMMIT 時の遅延トリガー(P0753 → 409 EXCHANGE_RULE_CYCLE)に任せる。総数の上限も同じ(P0752)。
  const cycle = findCardExchangeCycle(
    rules.flatMap((rule, ruleIndex) =>
      rule.ruleType === "card"
        ? [{
            key: { ruleIndex, id: rule.id },
            inputCardId: rule.inputCardId,
            outputCardId: rule.outputCardId,
          }]
        : [],
    ),
  );
  if (cycle) return { ok: false, code: "EXCHANGE_RULE_CYCLE", cycle };

  return {
    ok: true,
    plan: {
      deleteIds: deleteRuleIds.filter((id) => existingById.has(id)),
      updates,
      inserts,
    },
  };
}

// ---------------------------------------------------------------------------
// POST /api/card-exchange/[streamerId]/exchanges
// ---------------------------------------------------------------------------

export type CardExchangeRequest = {
  ruleId: string;
  /** 画面に表示していたルールの内容。RPC が現在のルールと比べる(compare-and-set)。 */
  expected: CardExchangeRuleTerms;
  items: { cardId: string; quantity: number }[];
  requestId: string;
};

export type CardExchangeRequestParseResult =
  | { ok: true; request: CardExchangeRequest }
  | { ok: false; code: "INVALID_REQUEST" | "INVALID_QUANTITY" | "LIMIT_EXCEEDED" };

/**
 * 交換 body を解析し、RPC を呼ぶ前に形・N の倍数・1回の上限を確かめる(設計書 §5.3)。
 *
 * ここで使う N と M はクライアントが送った `expected` の値。実際のルールと違えば、
 * RPC が RULE_CHANGED を返すので、この値を信用して交換が進むことは無い。
 * 所有・拘束・レアリティの一致などは RPC だけが判定する。
 */
export function parseCardExchangeRequestBody(body: unknown): CardExchangeRequestParseResult {
  const invalid = { ok: false, code: "INVALID_REQUEST" } as const;
  const record = asRecord(body);
  const expectedRecord = asRecord(record?.expected);
  if (!record || !expectedRecord) return invalid;

  const ruleId = parseUuid(record.ruleId);
  const requestId = parseUuid(record.requestId);
  const expected = parseRuleTerms(expectedRecord);
  if (ruleId === null || requestId === null || expected === null) return invalid;

  const rawItems = record.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0) return invalid;
  // どの行も1枚以上なので、行数が上限を超えれば合計も超える。要素を読む前に打ち切る。
  if (rawItems.length > MAX_CARD_EXCHANGE_ITEMS) return { ok: false, code: "LIMIT_EXCEEDED" };

  const items: CardExchangeRequest["items"] = [];
  const seenCardIds = new Set<string>();
  let total = 0;
  for (const raw of rawItems) {
    const item = asRecord(raw);
    const cardId = parseUuid(item?.cardId);
    const quantity = item?.quantity;
    if (
      cardId === null
      || seenCardIds.has(cardId)
      || typeof quantity !== "number"
      || !Number.isInteger(quantity)
      || quantity < 1
    ) {
      return invalid;
    }
    seenCardIds.add(cardId);
    items.push({ cardId, quantity });
    total += quantity;
  }

  // カード個別ルールで出せるのは、指定の1種類だけ。
  if (
    expected.ruleType === "card"
    && (items.length !== 1 || items[0].cardId !== expected.inputCardId)
  ) {
    return invalid;
  }

  // 判定の順は RPC と同じ(倍数 → 上限)。
  if (total % expected.inputQuantity !== 0) return { ok: false, code: "INVALID_QUANTITY" };
  const sets = total / expected.inputQuantity;
  if (total > MAX_CARD_EXCHANGE_ITEMS || sets * expected.outputQuantity > MAX_CARD_EXCHANGE_OUTPUTS) {
    return { ok: false, code: "LIMIT_EXCEEDED" };
  }

  return { ok: true, request: { ruleId, expected, items, requestId } };
}
