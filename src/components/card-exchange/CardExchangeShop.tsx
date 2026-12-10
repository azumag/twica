"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { useMaintenanceStatus } from "@/components/MaintenanceStatusProvider";
import { isCardExchangeRpcError, type CardExchangeRpcError } from "@/lib/card-exchange/errors";
import type { CardExchangeRuleTerms } from "@/lib/card-exchange/validation";
import type {
  CardExchangeRequestPayload,
  CardExchangeRuleView,
  CardExchangeShopView,
  CardExchangeSuccess,
} from "@/lib/card-exchange/viewer-types";
import { logger } from "@/lib/logger";
import { parseMaintenanceError } from "@/lib/maintenance/client";
import { formatRarityLabel } from "@/lib/rarity";

import CardExchangeCardTile, { CardExchangeRarityBadge } from "./CardExchangeCardTile";
import CardExchangeConfirmDialog from "./CardExchangeConfirmDialog";
import CardExchangeHistory from "./CardExchangeHistory";
import {
  CardExchangeCardSelector,
  CardExchangeRaritySelector,
  type CardExchangePick,
} from "./CardExchangeSelector";

/**
 * 公式交換所の画面(視聴者向け)。設計: tasks/plans/card-exchange-shop.md §6.2。
 *
 * データは GET /api/card-exchange/[streamerId] から読み、交換の後と、拒否されて
 * 画面の内容が古いと分かったときに読み直す。自動で交換し直すことはしない。
 *
 * requestId(冪等キー)は送信する内容ごとに作る。通信エラーなどで結果が分からない
 * 場合の再送は同じ値を使うので、二重に交換されない。内容(ルール・レート・選んだ
 * カード)が変われば新しい値になる。同じ値で違う内容を送ると、サーバーは前回の
 * 結果を返してしまうため。
 */

type Phase = "loading" | "ready" | "unavailable" | "error";

type Notice =
  | { kind: "success"; name: string; count: number; outputCardId: string }
  | { kind: "error"; text: string }
  | null;

const ruleDomId = (ruleId: string) => `exchange-rule-${ruleId}`;

/** 画面に表示しているルールの内容。サーバーは現在のルールと違えば交換しない(§3.6)。 */
function expectedTerms(rule: CardExchangeRuleView): CardExchangeRuleTerms {
  const common = {
    inputQuantity: rule.inputQuantity,
    outputCardId: rule.outputCard.id,
    outputQuantity: rule.outputQuantity,
  };
  return rule.ruleType === "rarity"
    ? { ruleType: "rarity", inputRarity: rule.inputRarity, inputCardId: null, ...common }
    : { ruleType: "card", inputRarity: null, inputCardId: rule.inputCard.id, ...common };
}

export default function CardExchangeShop({ streamerId }: { streamerId: string }) {
  const t = useTranslations("cardExchange.shop");
  const tErrors = useTranslations("cardExchange.errors");
  const tRarity = useTranslations("rarity");
  const { mode: maintenanceMode } = useMaintenanceStatus();
  const isMaintenanceBlocked = maintenanceMode !== "off";

  const [tab, setTab] = useState<"exchange" | "history">("exchange");
  const [shop, setShop] = useState<CardExchangeShopView | null>(null);
  const [phase, setPhase] = useState<Phase>("loading");
  // 読み直すたびに増やし、選択中の枚数を作り直す(古い手持ちの選択を残さない)。
  const [generation, setGeneration] = useState(0);
  const [openRuleId, setOpenRuleId] = useState<string | null>(null);
  const [pending, setPending] = useState<{ rule: CardExchangeRuleView; pick: CardExchangePick } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  // state の反映前に2回目のクリックが来ても送らないように、ref でも止める。
  const submittingRef = useRef(false);
  const attemptRef = useRef<{ signature: string; requestId: string } | null>(null);
  // 後から出した読み込みだけを反映する。
  const loadSequence = useRef(0);

  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    setPhase("loading");
    try {
      const response = await fetch(`/api/card-exchange/${streamerId}`, {
        credentials: "include",
        cache: "no-store",
      });
      const data = (await response.json().catch(() => null)) as
        | (CardExchangeShopView & { code?: string })
        | null;
      if (sequence !== loadSequence.current) return;
      if (!response.ok || !data) {
        setPhase(data?.code === "EXCHANGE_UNAVAILABLE" ? "unavailable" : "error");
        return;
      }
      setShop(data);
      setGeneration((current) => current + 1);
      setPhase("ready");
    } catch (error) {
      if (sequence !== loadSequence.current) return;
      logger.error("CardExchangeShop load failed:", error);
      setPhase("error");
    }
  }, [streamerId]);

  useEffect(() => {
    // 初回の取得。load 内の setState は取得の進行に合わせた更新。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const rejectionMessage = (code: CardExchangeRpcError, remaining: number): string => {
    switch (code) {
      // 入力・受け取りカードの削除や、受け取りカードのコンプ報酬指定もここに入る。
      case "RULE_NOT_FOUND":
      case "RULE_DISABLED":
      case "OUTPUT_UNAVAILABLE":
        return tErrors("notAccepting");
      case "RULE_CHANGED":
        return tErrors("ruleChanged");
      case "INVALID_QUANTITY":
      case "LIMIT_EXCEEDED":
        return tErrors("invalidQuantity");
      case "INVALID_SELECTION":
        return tErrors("invalidSelection");
      case "INPUT_UNAVAILABLE":
        return tErrors("inputUnavailable");
      case "NOT_ENOUGH_COPIES":
        return tErrors("notEnoughCopies");
      case "OUTPUT_SOLD_OUT":
        return tErrors("soldOut", { count: remaining });
    }
  };

  const retryableMessage = (status: number, code: string | undefined): string => {
    if (status === 401) return tErrors("unauthorized");
    if (status === 429) return tErrors("rateLimited");
    if (code === "EXCHANGE_BUSY") return tErrors("busy");
    if (code === "EXCHANGE_UNAVAILABLE") return tErrors("unavailable");
    return tErrors("unknown");
  };

  const submit = async () => {
    if (!pending || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setDialogError(null);

    const content = {
      ruleId: pending.rule.id,
      expected: expectedTerms(pending.rule),
      items: pending.pick.items,
    };
    const signature = JSON.stringify(content);
    if (attemptRef.current?.signature !== signature) {
      attemptRef.current = { signature, requestId: crypto.randomUUID() };
    }
    const payload: CardExchangeRequestPayload = { ...content, requestId: attemptRef.current.requestId };

    // 結果が確定した(成立か、何も書かれていない拒否)ので、画面を作り直して読み直す。
    const settle = (next: Notice) => {
      attemptRef.current = null;
      setPending(null);
      setNotice(next);
      setGeneration((current) => current + 1);
      void load();
    };

    try {
      const response = await fetch(`/api/card-exchange/${streamerId}/exchanges`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await response.json().catch(() => ({}))) as Partial<CardExchangeSuccess> & {
        code?: string;
        remaining?: number;
      };
      if (response.ok && data.success === true && data.outputCard) {
        settle({
          kind: "success",
          name: data.outputCard.name,
          count: data.grantedCount ?? 0,
          outputCardId: data.outputCard.id,
        });
        return;
      }
      const maintenanceError = parseMaintenanceError(response, data);
      if (!maintenanceError && isCardExchangeRpcError(data.code)) {
        settle({ kind: "error", text: rejectionMessage(data.code, data.remaining ?? 0) });
        return;
      }
      // それ以外は結果が確定していないか、一時的な失敗。ダイアログを開いたままにして、
      // 同じ requestId で送り直せるようにする。
      setDialogError(maintenanceError?.message || retryableMessage(response.status, data.code));
    } catch (error) {
      logger.error("CardExchangeShop exchange failed:", error);
      setDialogError(tErrors("unknown"));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  /** 受け取ったカードを使えるルールを開いて、そこまで画面を送る(2段階交換の案内)。 */
  const showRule = (ruleId: string) => {
    setTab("exchange");
    setOpenRuleId(ruleId);
    document.getElementById(ruleDomId(ruleId))?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  };

  const nextRuleId = notice?.kind === "success" ? shop?.outputUsage[notice.outputCardId]?.[0] : undefined;
  const rarityRules = shop?.rules.filter((rule) => rule.ruleType === "rarity") ?? [];
  const cardRules = shop?.rules.filter((rule) => rule.ruleType === "card") ?? [];
  // 同じレアリティのルールは、交換に出せる枚数を共有するのでまとめて並べる。
  const rarityGroups = [...new Set(rarityRules.map((rule) => rule.inputRarity))].map((rarity) => ({
    rarity,
    rules: rarityRules.filter((rule) => rule.inputRarity === rarity),
    available: (shop?.eligibleByRarity[rarity] ?? []).reduce((sum, card) => sum + card.availableCount, 0),
  }));

  const renderRule = (rule: CardExchangeRuleView) => {
    const open = openRuleId === rule.id;
    const stock = rule.outputCard.remainingStock;
    const soldOut = stock !== null && stock < rule.outputQuantity;
    const counts = rule.ruleType === "card" ? shop?.eligibleByCard[rule.inputCard.id] : undefined;
    return (
      <li
        key={rule.id}
        id={ruleDomId(rule.id)}
        data-testid="card-exchange-rule"
        className="rounded-xl bg-gray-800 p-4"
      >
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
          {rule.ruleType === "rarity" ? (
            <p className="flex min-w-0 items-center gap-1">
              <CardExchangeRarityBadge rarity={rule.inputRarity} />
              <span className="whitespace-nowrap text-sm font-semibold text-purple-300">
                {t("quantity", { count: rule.inputQuantity })}
              </span>
            </p>
          ) : (
            <CardExchangeCardTile card={rule.inputCard} quantity={rule.inputQuantity}>
              <p className="mt-1 text-xs text-gray-400">
                {t("cardOwned", {
                  owned: counts?.ownedCount ?? 0,
                  available: counts?.availableCount ?? 0,
                })}
              </p>
            </CardExchangeCardTile>
          )}
          <span aria-hidden="true" className="text-gray-400 sm:text-xl">
            →
          </span>
          <CardExchangeCardTile card={rule.outputCard} quantity={rule.outputQuantity}>
            {stock !== null && (
              <p className="mt-1 text-xs text-yellow-300">
                {stock === 0 ? t("soldOut") : t("stockRemaining", { count: stock })}
              </p>
            )}
          </CardExchangeCardTile>
          {rule.available && !soldOut && (
            <button
              type="button"
              aria-expanded={open}
              className="rounded-lg bg-gray-700 px-4 py-2 text-sm font-semibold text-white hover:bg-gray-600 sm:ml-auto"
              onClick={() => setOpenRuleId(open ? null : rule.id)}
            >
              {open ? t("close") : t("choose")}
            </button>
          )}
        </div>
        {!rule.available && <p className="mt-2 text-sm text-gray-400">{t("notAccepting")}</p>}
        {open && rule.available && !soldOut && (
          <div className="mt-4 border-t border-gray-700 pt-4">
            {rule.ruleType === "rarity" ? (
              <CardExchangeRaritySelector
                key={generation}
                rule={rule}
                cards={shop?.eligibleByRarity[rule.inputRarity] ?? []}
                disabled={phase !== "ready" || isMaintenanceBlocked}
                onConfirm={(pick) => {
                  setDialogError(null);
                  setNotice(null);
                  setPending({ rule, pick });
                }}
              />
            ) : (
              <CardExchangeCardSelector
                key={generation}
                rule={rule}
                counts={counts ?? { cardId: rule.inputCard.id, ownedCount: 0, availableCount: 0 }}
                disabled={phase !== "ready" || isMaintenanceBlocked}
                onConfirm={(pick) => {
                  setDialogError(null);
                  setNotice(null);
                  setPending({ rule, pick });
                }}
              />
            )}
          </div>
        )}
      </li>
    );
  };

  const tabClass = (active: boolean) =>
    `border-b-2 px-4 py-2 text-sm font-semibold ${
      active ? "border-purple-500 text-white" : "border-transparent text-gray-400 hover:text-white"
    }`;

  return (
    <div>
      <div role="tablist" aria-label={t("tabs.label")} className="mb-4 flex gap-2 border-b border-gray-700">
        <button type="button" role="tab" aria-selected={tab === "exchange"} className={tabClass(tab === "exchange")} onClick={() => setTab("exchange")}>
          {t("tabs.exchange")}
        </button>
        <button type="button" role="tab" aria-selected={tab === "history"} className={tabClass(tab === "history")} onClick={() => setTab("history")}>
          {t("tabs.history")}
        </button>
      </div>

      {tab === "history" ? (
        <CardExchangeHistory streamerId={streamerId} />
      ) : (
        <div className="space-y-6">
          {notice?.kind === "success" && (
            <div role="status" className="rounded-lg border border-green-600 bg-green-950/40 p-3 text-sm text-green-200">
              <p className="break-words">{t("result", { name: notice.name, count: notice.count })}</p>
              {nextRuleId && (
                <button type="button" className="mt-1 break-words text-left text-purple-300 underline" onClick={() => showRule(nextRuleId)}>
                  {t("viewNext", { name: notice.name })}
                </button>
              )}
            </div>
          )}
          {notice?.kind === "error" && (
            <p role="alert" className="rounded-lg border border-yellow-600 bg-yellow-950/40 p-3 text-sm text-yellow-200">
              {notice.text}
            </p>
          )}

          {phase === "loading" && !shop && <p className="text-sm text-gray-400">{t("loading")}</p>}
          {phase === "unavailable" && <p className="text-sm text-gray-400">{t("preparing")}</p>}
          {phase === "error" && (
            <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-red-300">
              <span>{t("loadFailed")}</span>
              <button
                type="button"
                className="rounded-lg border border-gray-600 px-3 py-1 text-gray-200 hover:bg-gray-700"
                onClick={() => void load()}
              >
                {t("retry")}
              </button>
            </div>
          )}
          {phase === "ready" && shop?.rules.length === 0 && (
            <p className="text-sm text-gray-400">{t("preparing")}</p>
          )}

          {rarityGroups.length > 0 && (
            <section className="space-y-4">
              <h2 className="text-xl font-semibold text-white">{t("rarityHeading")}</h2>
              {rarityGroups.map((group) => (
                <div key={group.rarity} className="space-y-2">
                  <h3 className="break-words text-sm text-gray-300">
                    {t("rarityAvailable", {
                      rarity: formatRarityLabel(group.rarity, tRarity),
                      count: group.available,
                    })}
                  </h3>
                  <ul className="space-y-3">{group.rules.map(renderRule)}</ul>
                </div>
              ))}
            </section>
          )}
          {cardRules.length > 0 && (
            <section className="space-y-3">
              <h2 className="text-xl font-semibold text-white">{t("cardHeading")}</h2>
              <ul className="space-y-3">{cardRules.map(renderRule)}</ul>
            </section>
          )}
        </div>
      )}

      {pending && (
        <CardExchangeConfirmDialog
          rule={pending.rule}
          pick={pending.pick}
          submitting={submitting}
          error={dialogError}
          disabled={isMaintenanceBlocked}
          onCancel={() => setPending(null)}
          onSubmit={() => void submit()}
        />
      )}
    </div>
  );
}
