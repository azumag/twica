"use client";

import { useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";

import {
  MAX_CARD_EXCHANGE_QUANTITY,
  MAX_CARD_EXCHANGE_RULES,
  MIN_CARD_EXCHANGE_QUANTITY,
} from "@/lib/card-exchange/constants";
import { ensureCardExchangeMosaic } from "@/lib/card-exchange/mosaic-client";
// 型だけを借りる。streamer-rules.ts は DB を読むサーバー専用モジュール。
import type {
  CardExchangeRuleSettings,
  CardExchangeSettingsCard,
} from "@/lib/card-exchange/streamer-rules";
import type { CardExchangeStoredRule } from "@/lib/card-exchange/validation";
import { logger } from "@/lib/logger";
import { parseMaintenanceError } from "@/lib/maintenance/client";
import { formatRarityLabel } from "@/lib/rarity";
import { useMaintenanceStatus } from "./MaintenanceStatusProvider";

/**
 * 公式交換所の交換ルール設定(配信者向け)。/dashboard/account の TradeSettings の下に置く。
 * 設計: tasks/plans/card-exchange-shop.md §3.1 / §5.1 / §6.1。
 *
 *   - 保存は1ボタンで、画面のルール全体を PUT /api/streamer/card-exchange-rules へ送る
 *     (サーバーが差分更新する)。失敗しても入力は戻さず、エラーを出す。
 *   - ルールの種類・入力・受け取りカードは id ごとに不変。保存済みの行でこれらを
 *     変えたら id を外して送る(= 削除して追加)。元の値に戻せば id も戻る。
 *   - 行は1本の配列で持ち、その順のまま送る。サーバーが返す ruleIndex / cycle は
 *     この配列の位置なので、表示を2つの小見出しに分けるのは描画のときだけにする。
 *   - 選択肢から外す条件(コンプ報酬など)に、いま選んでいる値が後から
 *     当てはまった場合も、選択肢には残して警告を出す(消すと空欄に見えるため)。
 */

type RuleType = CardExchangeStoredRule["ruleType"];

type Row = {
  /** React の key と、エラーの印を付ける対象の特定に使う。 */
  key: string;
  /** 保存済みの内容。null = まだ保存していない行。 */
  saved: CardExchangeStoredRule | null;
  ruleType: RuleType;
  /** "" = 未選択。ruleType に対応する側だけを使う。 */
  inputRarity: string;
  inputCardId: string;
  outputCardId: string;
  /** 入力途中の空欄を許すため、数値ではなく文字列で持つ。 */
  inputQuantity: string;
  outputQuantity: string;
  enabled: boolean;
  /** 受け取りカードを未所持の視聴者にだけモザイク表示するか(既定 OFF)。 */
  mosaicOutput: boolean;
  /** 交換に出すカード(カード個別ルールのみ)を未所持の視聴者にだけモザイク表示するか(既定 OFF)。 */
  mosaicInput: boolean;
};

function rowFromRule(rule: CardExchangeStoredRule): Row {
  return {
    key: rule.id,
    saved: rule,
    ruleType: rule.ruleType,
    inputRarity: rule.inputRarity ?? "",
    inputCardId: rule.inputCardId ?? "",
    outputCardId: rule.outputCardId,
    inputQuantity: String(rule.inputQuantity),
    outputQuantity: String(rule.outputQuantity),
    enabled: rule.enabled,
    mosaicOutput: rule.mosaicOutput === true,
    // レアリティ別ルールには入力カードが無い。DB の CHECK でも false だが、
    // 壊れた保存値が来ても UI から true を送り返さないよう card ルールだけ写す。
    mosaicInput: rule.ruleType === "card" && rule.mosaicInput === true,
  };
}

/** 保存済みの行の、不変項目(入力・受け取り)が変わっているか。 */
function isReplaced(row: Row): boolean {
  if (!row.saved) return false;
  const inputChanged = row.ruleType === "rarity"
    ? row.inputRarity !== row.saved.inputRarity
    : row.inputCardId !== row.saved.inputCardId;
  return inputChanged || row.outputCardId !== row.saved.outputCardId;
}

function isValidQuantity(value: string): boolean {
  const quantity = Number(value);
  return (
    Number.isInteger(quantity)
    && quantity >= MIN_CARD_EXCHANGE_QUANTITY
    && quantity <= MAX_CARD_EXCHANGE_QUANTITY
  );
}

function isComplete(row: Row): boolean {
  return (
    (row.ruleType === "rarity" ? row.inputRarity : row.inputCardId) !== ""
    && row.outputCardId !== ""
    && isValidQuantity(row.inputQuantity)
    && isValidQuantity(row.outputQuantity)
  );
}

function toPayload(row: Row) {
  return {
    ...(row.saved && !isReplaced(row) ? { id: row.saved.id } : {}),
    ruleType: row.ruleType,
    ...(row.ruleType === "rarity"
      ? { inputRarity: row.inputRarity }
      : { inputCardId: row.inputCardId }),
    inputQuantity: Number(row.inputQuantity),
    outputCardId: row.outputCardId,
    outputQuantity: Number(row.outputQuantity),
    enabled: row.enabled,
    mosaicOutput: row.mosaicOutput,
    // レアリティ別ルールは常に false。サーバーも rarity の true は拒否する。
    mosaicInput: row.ruleType === "card" ? row.mosaicInput : false,
  };
}

type SaveErrorBody = {
  code?: string;
  ruleIndex?: number;
  cycle?: { ruleIndex: number }[];
};

type Status = { text: string; isError: boolean } | null;

export default function CardExchangeSettings({
  settings,
}: {
  /** null = 取得できなかった(migration 前・DB 障害)。「準備中」だけを出す。 */
  settings: CardExchangeRuleSettings | null;
}) {
  const t = useTranslations("cardExchange.settings");

  return (
    <div
      id="card-exchange-settings"
      className="rounded-xl bg-gray-800 p-6"
      data-testid="card-exchange-settings"
    >
      <h2 className="text-xl font-semibold text-white">{t("title")}</h2>
      <p className="mt-2 text-sm text-gray-400">{t("description")}</p>
      {settings ? (
        <RuleEditor settings={settings} />
      ) : (
        <p className="mt-4 text-sm text-gray-500">{t("unavailable")}</p>
      )}
    </div>
  );
}

function RuleEditor({ settings }: { settings: CardExchangeRuleSettings }) {
  const t = useTranslations("cardExchange.settings");
  const tRarity = useTranslations("rarity");
  const tMaintenance = useTranslations("maintenance");
  const { mode: maintenanceMode } = useMaintenanceStatus();
  const isMaintenanceBlocked = maintenanceMode !== "off";

  const { cards, rarities } = settings;
  const [rows, setRows] = useState<Row[]>(() => settings.rules.map(rowFromRule));
  // 利用者が削除した保存済みルールの id。サーバーは「body に無い行」を削除しない
  // (古いタブの保存で他のタブの追加分が黙って消えないようにするため)ので、削除は
  // この一覧で明示する。保存に成功したときだけ空に戻す(失敗時は削除も未適用なので)。
  const [deletedRuleIds, setDeletedRuleIds] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  // state の反映前に2回目のクリックが来ても送らないように、ref でも二重送信を止める。
  const savingRef = useRef(false);
  const newRowSequence = useRef(0);
  const [status, setStatus] = useState<Status>(null);
  const [invalidRowKeys, setInvalidRowKeys] = useState<ReadonlySet<string>>(new Set());
  /**
   * 保存前のモザイク画像作成の進み具合。null = 作成中ではない。
   * モザイク ON の行の対象カード(受け取りカード、およびカード個別ルールの入力カード)を
   * 重複なく数え、作成を待つ間に n/m を出す。
   */
  const [mosaicProgress, setMosaicProgress] = useState<{ done: number; total: number } | null>(
    null,
  );

  const cardById = useMemo(() => new Map(cards.map((card) => [card.id, card])), [cards]);
  const rarityLabel = (rarity: string) => formatRarityLabel(rarity, tRarity);
  const cardName = (cardId: string) => cardById.get(cardId)?.name ?? t("deletedCard");
  const cardLabel = (card: CardExchangeSettingsCard) => {
    const values = { name: card.name, rarity: rarityLabel(card.rarity) };
    return card.isActive ? t("cardOption", values) : t("cardOptionInactive", values);
  };

  const atRuleLimit = rows.length >= MAX_CARD_EXCHANGE_RULES;
  const hasIncompleteRow = rows.some((row) => !isComplete(row));
  const disabled = saving || isMaintenanceBlocked;

  const updateRow = (key: string, patch: Partial<Row>) => {
    // モザイクを ON にした時点、および ON の行の対象カード(受け取りカード、カード個別
    // ルールでは交換に出す入力カード)を選び直した時点で、そのカードのモザイク画像作成を
    // バックグラウンドで始める(結果は待たない)。受け取り側と入力側は独立した設定なので、
    // それぞれのチェックとカード選択の変化を別々に判定する。
    // 失敗しても保存時に再確認するので、ここでは表示も状態も変えない。
    // StrictMode の二重呼び出しを避けるため state updater の外で判定する。
    const currentRow = rows.find((row) => row.key === key);
    if (currentRow) {
      const nextRow = { ...currentRow, ...patch };
      const shouldPrepareOutputMosaic =
        nextRow.mosaicOutput
        && nextRow.outputCardId !== ""
        && (patch.mosaicOutput === true || patch.outputCardId !== undefined);
      if (shouldPrepareOutputMosaic) {
        void ensureCardExchangeMosaic(nextRow.outputCardId);
      }
      const shouldPrepareInputMosaic =
        nextRow.ruleType === "card"
        && nextRow.mosaicInput
        && nextRow.inputCardId !== ""
        && (patch.mosaicInput === true || patch.inputCardId !== undefined);
      if (shouldPrepareInputMosaic) {
        void ensureCardExchangeMosaic(nextRow.inputCardId);
      }
    }
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));
    setStatus(null);
  };

  const removeRow = (key: string) => {
    // rows はレンダー時点の値で十分(クリックのたびにレンダーされる)。
    // updater の中で別の state を更新すると StrictMode の二重呼び出しに乗るため外に出す。
    const target = rows.find((row) => row.key === key);
    if (target?.saved && !deletedRuleIds.includes(target.saved.id)) {
      setDeletedRuleIds((ids) => [...ids, target.saved!.id]);
    }
    setRows((current) => current.filter((row) => row.key !== key));
    setStatus(null);
  };

  const addRow = (ruleType: RuleType) => {
    newRowSequence.current += 1;
    const key = `new-${newRowSequence.current}`;
    setRows((current) => [
      ...current,
      {
        key,
        saved: null,
        ruleType,
        inputRarity: "",
        inputCardId: "",
        outputCardId: "",
        inputQuantity: "1",
        outputQuantity: "1",
        enabled: true,
        mosaicOutput: false,
        mosaicInput: false,
      },
    ]);
    setStatus(null);
  };

  const errorMessage = (code: string | undefined): string => {
    switch (code) {
      case "EXCHANGE_RULE_CYCLE":
        return t("errors.cycle");
      case "EXCHANGE_RULE_DUPLICATE":
        return t("errors.duplicate");
      case "EXCHANGE_RULE_LIMIT":
        return t("limitReached", { max: MAX_CARD_EXCHANGE_RULES });
      case "EXCHANGE_RULE_SELF_LOOP":
        return t("errors.selfLoop");
      case "EXCHANGE_RULE_UNKNOWN_RARITY":
        return t("errors.unknownRarity");
      case "EXCHANGE_RULE_REWARD_OUTPUT":
        return t("errors.rewardOutput");
      // いずれも、画面を開いた後で別の操作がルールやカードを変えたときに起こる。
      case "EXCHANGE_RULE_NOT_FOUND":
      case "EXCHANGE_RULE_FOREIGN_CARD":
      case "EXCHANGE_RULE_IMMUTABLE":
        return t("errors.stale");
      case "EXCHANGE_RULE_SAVE_CONFLICT":
        return t("errors.conflict");
      default:
        return t("errors.saveFailed");
    }
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setStatus(null);
    setInvalidRowKeys(new Set());
    // 応答の ruleIndex は送った順の位置なので、送信時点の行を覚えておく。
    const sentRows = rows;
    try {
      // モザイク ON の全行の対象カード(受け取りカード、およびカード個別ルールの入力カード)
      // について、保存済みか確認し、未保存ならブラウザで作って保存する。作成済みのカードは
      // GET が 204 で即終了する。同じカードが複数行の受け取り・入力に現れることがあるので、
      // 保存時の対象はカード id 単位で重複を除く(受け取りと入力で同じカードでも1回)。
      const mosaicCardIds = [
        ...new Set(
          sentRows.flatMap((row) => [
            ...(row.mosaicOutput && row.outputCardId !== "" ? [row.outputCardId] : []),
            ...(row.ruleType === "card" && row.mosaicInput && row.inputCardId !== ""
              ? [row.inputCardId]
              : []),
          ]),
        ),
      ];
      const failedMosaicCardIds: string[] = [];
      if (mosaicCardIds.length > 0) {
        let done = 0;
        setMosaicProgress({ done: 0, total: mosaicCardIds.length });
        await Promise.all(
          mosaicCardIds.map(async (cardId) => {
            const ready = await ensureCardExchangeMosaic(cardId);
            if (!ready) failedMosaicCardIds.push(cardId);
            done += 1;
            setMosaicProgress({ done, total: mosaicCardIds.length });
          }),
        );
        setMosaicProgress(null);
      }

      // 不変項目(入力・受け取り)を変えた保存済みの行は、id を外して送る
      // (= 削除して追加)決まりなので、外した id も削除の対象に入れる。
      const replacedIds = sentRows.flatMap((row) =>
        row.saved && isReplaced(row) ? [row.saved.id] : [],
      );
      const deleteRuleIds = [...new Set([...deletedRuleIds, ...replacedIds])];
      const response = await fetch("/api/streamer/card-exchange-rules", {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rules: sentRows.map(toPayload), deleteRuleIds }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const maintenanceError = parseMaintenanceError(response, data);
        const { code, ruleIndex, cycle } = data as SaveErrorBody;
        const indexes = cycle
          ? cycle.map((step) => step.ruleIndex)
          : typeof ruleIndex === "number" ? [ruleIndex] : [];
        setInvalidRowKeys(new Set(indexes.flatMap((index) => sentRows[index]?.key ?? [])));
        setStatus({
          text: maintenanceError?.message
            || (response.status === 503 ? t("errors.unavailable") : errorMessage(code)),
          isError: true,
        });
        return;
      }
      // 新しい行に付いた id を取り込む(次の保存で作り直さないため)。
      // 応答には他のタブで追加されたルールも残っている(この保存では触らないため)。
      setRows((data as { rules: CardExchangeStoredRule[] }).rules.map(rowFromRule));
      setDeletedRuleIds([]);
      // 作れなかったカードがあってもルールの保存自体は成功として通す。そのカードは
      // 交換所で「非表示」になるため、保存成功の後に再保存で作り直せる旨を伝える。
      setStatus({
        // どのカードの画像を直せばよいか分かるように、失敗したカード名を並べる。
        text: failedMosaicCardIds.length > 0
          ? t("messages.savedWithMosaicFailure", { names: failedMosaicCardIds.map(cardName).join(" / ") })
          : t("messages.saved"),
        isError: false,
      });
    } catch (error) {
      logger.error("CardExchangeSettings save failed:", error);
      setStatus({ text: t("errors.saveFailed"), isError: true });
    } finally {
      setMosaicProgress(null);
      savingRef.current = false;
      setSaving(false);
    }
  };

  /** 行の下に出す警告と注記(設計書 §6.1)。 */
  const rowNotes = (row: Row): { key: string; text: string }[] => {
    const notes: { key: string; text: string }[] = [];
    if (row.ruleType === "rarity" && row.inputRarity && !rarities.includes(row.inputRarity)) {
      notes.push({ key: "unknown-rarity", text: t("warnings.unknownRarity") });
    }
    const output = cardById.get(row.outputCardId);
    if (!output) return notes;
    if (output.isCompletionReward) {
      notes.push({ key: "reward-output", text: t("warnings.rewardOutput") });
    }
    if (!output.isActive) {
      notes.push({ key: "inactive-output", text: t("warnings.inactiveOutput") });
    }
    if (output.remainingStock !== null) {
      notes.push({
        key: "limited-output",
        text: t("warnings.limitedOutput", { count: output.remainingStock }),
      });
    }
    // 受け取りカードはレアリティ別の入力から外れる(循環を防ぐ規則 (I1)。無効の行も数える)。
    if (rows.some((other) => other.ruleType === "rarity" && other.inputRarity === output.rarity)) {
      notes.push({ key: "excluded-output", text: t("warnings.rarityExcludedOutput") });
    }
    // 2段階交換の確認用: この受け取りカードを入力に使える、有効なカード個別ルール。
    for (const next of rows) {
      if (next.ruleType !== "card" || next.inputCardId !== output.id) continue;
      if (!next.enabled || !isComplete(next)) continue;
      notes.push({
        key: `usable-${next.key}`,
        text: t("warnings.usableInRule", {
          input: output.name,
          count: Number(next.inputQuantity),
          output: cardName(next.outputCardId),
        }),
      });
    }
    return notes;
  };

  const selectClass =
    "min-w-0 flex-1 rounded-lg border border-gray-600 bg-gray-800 px-3 py-2 text-sm text-white disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400";
  const quantityClass =
    "w-20 rounded-lg border border-gray-600 bg-gray-800 px-3 py-2 text-sm text-white disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400";

  const quantityInput = (value: string, label: string, onChange: (next: string) => void) => (
    <span className="flex items-center gap-1 text-sm text-gray-300">
      <span aria-hidden="true">×</span>
      <input
        type="number"
        inputMode="numeric"
        min={MIN_CARD_EXCHANGE_QUANTITY}
        max={MAX_CARD_EXCHANGE_QUANTITY}
        step={1}
        value={value}
        aria-label={label}
        aria-invalid={!isValidQuantity(value)}
        onChange={(event) => onChange(event.target.value)}
        className={quantityClass}
      />
    </span>
  );

  const renderRow = (row: Row) => {
    const invalid = invalidRowKeys.has(row.key);
    const notes = rowNotes(row);
    // 受け取りと同じカードは入力にできない(自己ループ)。
    const inputChoices = cards.filter(
      (card) => card.id === row.inputCardId || card.id !== row.outputCardId,
    );
    // コンプ報酬カードは受け取りにできない。
    const outputChoices = cards.filter(
      (card) =>
        card.id === row.outputCardId
        || (!card.isCompletionReward && !(row.ruleType === "card" && card.id === row.inputCardId)),
    );
    const rarityChoices = row.inputRarity && !rarities.includes(row.inputRarity)
      ? [...rarities, row.inputRarity]
      : rarities;

    return (
      <li
        key={row.key}
        data-testid="card-exchange-rule-row"
        data-invalid={invalid || undefined}
        className={`rounded-lg border p-3 ${
          invalid ? "border-red-500 bg-red-500/10" : "border-gray-600 bg-gray-700/40"
        }`}
      >
        {isReplaced(row) && <p className="mb-2 text-xs text-blue-300">{t("replacedNotice")}</p>}
        {invalid && <p className="mb-2 text-xs text-red-300">{t("invalidRow")}</p>}
        <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
          <label className="flex shrink-0 items-center gap-2 text-sm text-gray-300">
            <input
              type="checkbox"
              checked={row.enabled}
              onChange={(event) => updateRow(row.key, { enabled: event.target.checked })}
              className="h-4 w-4 rounded accent-purple-500"
            />
            {t("enabled")}
          </label>

          <div className="flex min-w-0 flex-1 items-center gap-2">
            {row.ruleType === "rarity" ? (
              <select
                aria-label={t("inputRarity")}
                value={row.inputRarity}
                onChange={(event) => updateRow(row.key, { inputRarity: event.target.value })}
                className={selectClass}
              >
                <option value="">{t("selectRarity")}</option>
                {rarityChoices.map((rarity) => (
                  <option key={rarity} value={rarity}>
                    {rarityLabel(rarity)}
                  </option>
                ))}
              </select>
            ) : (
              <select
                aria-label={t("inputCard")}
                value={row.inputCardId}
                onChange={(event) => updateRow(row.key, { inputCardId: event.target.value })}
                className={selectClass}
              >
                <option value="">{t("selectCard")}</option>
                {inputChoices.map((card) => (
                  <option key={card.id} value={card.id}>
                    {cardLabel(card)}
                  </option>
                ))}
              </select>
            )}
            {quantityInput(row.inputQuantity, t("inputQuantity"), (inputQuantity) =>
              updateRow(row.key, { inputQuantity }),
            )}
          </div>

          <span aria-hidden="true" className="hidden text-gray-400 lg:inline">→</span>
          <span aria-hidden="true" className="text-center text-gray-400 lg:hidden">↓</span>

          <div className="flex min-w-0 flex-1 items-center gap-2">
            <select
              aria-label={t("outputCard")}
              value={row.outputCardId}
              onChange={(event) => updateRow(row.key, { outputCardId: event.target.value })}
              className={selectClass}
            >
              <option value="">{t("selectCard")}</option>
              {outputChoices.map((card) => (
                <option key={card.id} value={card.id}>
                  {cardLabel(card)}
                </option>
              ))}
            </select>
            {quantityInput(row.outputQuantity, t("outputQuantity"), (outputQuantity) =>
              updateRow(row.key, { outputQuantity }),
            )}
          </div>

          <button
            type="button"
            onClick={() => removeRow(row.key)}
            className="shrink-0 self-end rounded-md bg-gray-600 px-3 py-1 text-xs text-white hover:bg-gray-500 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400 lg:self-auto"
          >
            {t("remove")}
          </button>
        </div>
        {/* モザイク表示は「有効/無効」と同じくルールの可変項目。行の見た目を増やしすぎない
            よう、主な入力欄の下に説明つきのチェックボックスを置く。受け取りカードは
            全ルールに、交換に出すカードは入力カードを持つカード個別ルールだけに出す
            (レアリティ別ルールには入力カードが無く、サーバーも mosaicInput=true を拒否する)。 */}
        <div className="mt-2 space-y-2 text-xs text-gray-300">
          <div>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={row.mosaicOutput}
                aria-describedby={`card-exchange-mosaic-help-${row.key}`}
                onChange={(event) => updateRow(row.key, { mosaicOutput: event.target.checked })}
                className="h-4 w-4 shrink-0 rounded accent-purple-500"
              />
              <span>{t("mosaicOutput")}</span>
            </label>
            <p id={`card-exchange-mosaic-help-${row.key}`} className="ml-6 text-gray-500">
              {t("mosaicOutputHelp")}
            </p>
          </div>
          {row.ruleType === "card" && (
            <div>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={row.mosaicInput}
                  aria-describedby={`card-exchange-mosaic-input-help-${row.key}`}
                  onChange={(event) => updateRow(row.key, { mosaicInput: event.target.checked })}
                  className="h-4 w-4 shrink-0 rounded accent-purple-500"
                />
                <span>{t("mosaicInput")}</span>
              </label>
              <p id={`card-exchange-mosaic-input-help-${row.key}`} className="ml-6 text-gray-500">
                {t("mosaicInputHelp")}
              </p>
            </div>
          )}
        </div>
        {notes.length > 0 && (
          <ul className="mt-2 space-y-1">
            {notes.map((note) => (
              <li key={note.key} className="text-xs text-yellow-300">
                {note.text}
              </li>
            ))}
          </ul>
        )}
      </li>
    );
  };

  const renderSection = (ruleType: RuleType, heading: string, help: string, addLabel: string): ReactNode => {
    const sectionRows = rows.filter((row) => row.ruleType === ruleType);
    return (
      <section className="mt-6">
        <h3 className="text-lg font-semibold text-white">{heading}</h3>
        <p className="mt-1 text-xs text-gray-500">{help}</p>
        {sectionRows.length > 0 ? (
          <ul className="mt-3 space-y-3" aria-label={heading}>
            {sectionRows.map(renderRow)}
          </ul>
        ) : (
          <p className="mt-3 text-sm text-gray-500">{t("empty")}</p>
        )}
        <button
          type="button"
          disabled={atRuleLimit || cards.length === 0}
          onClick={() => addRow(ruleType)}
          className="mt-3 rounded-lg bg-gray-600 px-4 py-2 text-sm text-white hover:bg-gray-500 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400"
        >
          {addLabel}
        </button>
      </section>
    );
  };

  return (
    <>
      <p className="mt-3 rounded-lg bg-yellow-500/10 p-3 text-xs text-yellow-300">{t("notice")}</p>
      {isMaintenanceBlocked && (
        <p className="mt-3 text-sm text-yellow-400">{tMaintenance("writeDisabled")}</p>
      )}
      {cards.length === 0 && <p className="mt-3 text-sm text-gray-400">{t("noCards")}</p>}

      {/* 保存中とメンテナンス中は、fieldset で中の操作をまとめて止める。 */}
      <fieldset disabled={disabled} className="min-w-0">
        {renderSection("rarity", t("rarityHeading"), t("rarityHelp"), t("addRarityRule"))}
        {renderSection("card", t("cardHeading"), t("cardHelp"), t("addCardRule"))}

        {atRuleLimit && (
          <p className="mt-3 text-xs text-yellow-300">
            {t("limitReached", { max: MAX_CARD_EXCHANGE_RULES })}
          </p>
        )}
        {hasIncompleteRow && (
          <p className="mt-3 text-xs text-gray-400">
            {t("incomplete", { max: MAX_CARD_EXCHANGE_QUANTITY })}
          </p>
        )}
        <button
          type="button"
          disabled={hasIncompleteRow}
          onClick={() => void handleSave()}
          className="mt-4 rounded-lg bg-purple-600 px-4 py-2 text-sm text-white hover:bg-purple-500 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400"
        >
          {saving ? t("saving") : t("save")}
        </button>
      </fieldset>

      {mosaicProgress && (
        <p role="status" className="mt-3 text-sm text-gray-300">
          {t("mosaicProgress", { done: mosaicProgress.done, total: mosaicProgress.total })}
        </p>
      )}

      {status && (
        <p
          role={status.isError ? "alert" : "status"}
          className={`mt-3 text-sm ${status.isError ? "text-red-400" : "text-green-400"}`}
        >
          {status.text}
        </p>
      )}
    </>
  );
}
