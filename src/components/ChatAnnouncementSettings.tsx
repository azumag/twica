"use client";

import { useState, useCallback, useEffect, useMemo } from "react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { logger } from "@/lib/logger";
import { CARD_DESCRIPTION_MAX_CHARACTERS, TWITCH_CHAT_MESSAGE_MAX_CHARACTERS } from "@/lib/constants";
import { countCharacters } from "@/lib/text-utils";
import { MAX_COLLECTION_NAME_LENGTH } from "@/lib/validation/collection-name";
import { parseMaintenanceError } from "@/lib/maintenance/client";
import { useMaintenanceStatus } from "./MaintenanceStatusProvider";
import BotLinkPanel from "./BotLinkPanel";
import { useChatReauthorization } from "@/lib/twitch/use-chat-reauthorization";
import { parseTwitchAuthorizationResponse } from "@/lib/twitch/authorization-response";
import {
  getChatAnnouncementDemoMessages,
  getDefaultChatTemplate,
  getDefaultMultiDrawChatTemplate,
} from "@/lib/chat-announcement-i18n";

interface ChatAnnouncementSettingsProps {
  streamerId: string;
  // チャット通知の有効/無効状態
  // Whether chat announcement is enabled
  currentEnabled: boolean;
  // カスタムテンプレート（nullの場合はデフォルト）
  // Custom template (null for default)
  currentTemplate: string | null;
  currentMultiTemplate: string | null;
  botAccount?: {
    username: string | null;
    displayName: string | null;
  } | null;
}

// N連は追加報酬・Raidとも最大15回にクランプされる（gacha.ts）。カード名は入力検証で
// 最大100文字（validations.ts）であり、15枚を「、」14個で連結すると 100 * 15 + 14 =
// 1514文字になる。{cards}/{newCards}/{newCardsOrNone} はいずれも同じカード名一覧を
// 展開し得るため、片方だけを短く見積もるとTwitch送信時の500文字truncate警告を見落とす。
// 単発の{card}は一枚だけという別契約なので、このN連専用上限を共有しない。
const MAX_MULTI_DRAW_COUNT = 15;
const MAX_CARD_NAME_CHARACTERS = 100;
const MAX_MULTI_DRAW_CARD_LIST_CHARACTERS =
  MAX_CARD_NAME_CHARACTERS * MAX_MULTI_DRAW_COUNT + (MAX_MULTI_DRAW_COUNT - 1);

const MAX_TEMPLATE_PLACEHOLDER_LENGTHS = {
  user: 25,
  card: MAX_CARD_NAME_CHARACTERS,
  cards: MAX_MULTI_DRAW_CARD_LIST_CHARACTERS,
  rarity: 12,
  num: 10,
  // コンプ進捗のユニーク/全種類数は現実的に4桁で十分
  // Collection progress counts realistically fit in 4 digits
  unique: 4,
  all: 4,
  // パック単位の進捗（Issue #2045）は全パック合算の {unique}/{all} 以下なので同じ4桁で足りる
  // Pack-scoped progress never exceeds the streamer-wide counts, so 4 digits suffice
  packUnique: 4,
  packAll: 4,
  detail: CARD_DESCRIPTION_MAX_CHARACTERS,
  // 3つとも最大15枚のカード名一覧を展開できる。正常0件の{newCardsOrNone}だけは
  // 「なし」になるが、警告は取り得る最大本文長で判定する。
  newCards: MAX_MULTI_DRAW_CARD_LIST_CHARACTERS,
  // 初入手ありでは最大15枚のカード名一覧、正常0件では短い固定値「なし」になる
  // It can contain all 15 card names (1514 chars), or the short fixed value "なし" for zero matches
  newCardsOrNone: MAX_MULTI_DRAW_CARD_LIST_CHARACTERS,
  newCardCount: 4,
  // パック名の上限はDBのCHECK制約（MAX_COLLECTION_NAME_LENGTH）に合わせる
  // Pack name limit mirrors the DB CHECK constraint (MAX_COLLECTION_NAME_LENGTH)
  packName: MAX_COLLECTION_NAME_LENGTH,
} as const;

function buildChatPreviewMessage(
  template: string,
  placeholders: {
    user: string;
    card: string;
    cards: string;
    draws: string;
    rarityCounts: string;
    rarity: string;
    num: string;
    unique: string;
    all: string;
    packUnique: string;
    packAll: string;
    detail: string;
    url: string;
    newCards: string;
    newCardsOrNone: string;
    newCardCount: string;
    packName: string;
  }
): string {
  return template
    .replace(/\{user\}/g, placeholders.user)
    .replace(/\{card\}/g, placeholders.card)
    .replace(/\{cards\}/g, placeholders.cards)
    .replace(/\{draws\}/g, placeholders.draws)
    .replace(/\{rarityCounts\}/g, placeholders.rarityCounts)
    .replace(/\{rarity\}/g, placeholders.rarity)
    .replace(/\{num\}/g, placeholders.num)
    .replace(/\{unique\}/g, placeholders.unique)
    .replace(/\{all\}/g, placeholders.all)
    .replace(/\{detail\}/g, placeholders.detail)
    .replace(/\{url\}/g, placeholders.url)
    .replace(/\{newCards\}/g, placeholders.newCards)
    .replace(/\{newCardsOrNone\}/g, placeholders.newCardsOrNone)
    .replace(/\{newCardCount\}/g, placeholders.newCardCount)
    // 実送信（chat-service.ts の buildMessage）と同じく {packName} より前に置換する
    .replace(/\{packUnique\}/g, placeholders.packUnique)
    .replace(/\{packAll\}/g, placeholders.packAll)
    .replace(/\{packName\}/g, placeholders.packName)
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * チャット通知設定コンポーネント
 * ガチャ結果をTwitchチャットに通知する機能の設定UI
 * Settings component for Twitch chat announcements of gacha results
 */
export default function ChatAnnouncementSettings({
  streamerId,
  currentEnabled,
  currentTemplate,
  currentMultiTemplate,
  botAccount,
}: ChatAnnouncementSettingsProps) {
  const t = useTranslations("chatAnnouncementSettings");
  const tMaintenance = useTranslations("maintenance");
  const locale = useLocale();
  const router = useRouter();
  // #694 Stage 6c: ダッシュボード共有Context経由のmaintenance状態。
  // 各書き込みボタンのたびに個別fetchしない設計（MaintenanceStatusProvider参照）。
  const { mode: maintenanceMode } = useMaintenanceStatus();
  const isMaintenanceBlocked = maintenanceMode !== "off";
  const { reauthorizing, reauthorize } = useChatReauthorization();

  // State管理
  const [enabled, setEnabled] = useState(currentEnabled);
  const [template, setTemplate] = useState(currentTemplate || "");
  const [multiTemplate, setMultiTemplate] = useState(currentMultiTemplate || "");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [isError, setIsError] = useState(false);

  // チャットデモ用のstate
  // State for chat demo
  const [showDemoModal, setShowDemoModal] = useState(false);

  // スコープ確認用のstate
  // State for scope check
  const [hasScope, setHasScope] = useState<boolean | null>(null);
  const [checkingScope, setCheckingScope] = useState(true);
  const [botConnected, setBotConnected] = useState(Boolean(botAccount));
  const [botDisplayName, setBotDisplayName] = useState(botAccount?.displayName || botAccount?.username || "");
  const [botConnecting, setBotConnecting] = useState(false);
  const [botDisconnecting, setBotDisconnecting] = useState(false);
  const activeTemplate = template || getDefaultChatTemplate(locale);
  const activeMultiTemplate = multiTemplate || getDefaultMultiDrawChatTemplate(locale);
  const canSendChat = hasScope || botConnected;
  const demoMessages = useMemo(() => getChatAnnouncementDemoMessages(locale), [locale]);

  const demoMessage = useMemo(() => {
    return buildChatPreviewMessage(activeTemplate, {
      user: "SampleUser",
      card: demoMessages.card,
      cards: demoMessages.cards,
      draws: "3",
      rarityCounts: demoMessages.rarityCounts,
      rarity: demoMessages.rarity,
      num: "3",
      unique: "5",
      all: "10",
      // パック単位の値は全パック合算より小さくなるので、デモでもそれらしく小さくする
      packUnique: "2",
      packAll: "4",
      detail: demoMessages.detail,
      url: `https://twica.live/collection/${streamerId}`,
      newCards: demoMessages.newCards,
      newCardsOrNone: demoMessages.newCards,
      newCardCount: "2",
      packName: demoMessages.packName,
    });
  }, [activeTemplate, demoMessages, streamerId]);

  const multiDemoMessage = useMemo(() => {
    // Issue #1548: N連通知は placeholder 駆動。テンプレートに書いた項目だけが
    // 表示されるため、デモでは全項目にサンプル値を入れる（書かなければそもそも
    // 出力されないので、フラグ相当の条件分岐は持たない）。
    return buildChatPreviewMessage(activeMultiTemplate, {
      user: "SampleUser",
      card: demoMessages.card,
      cards: demoMessages.multiCards,
      draws: "3",
      rarityCounts: demoMessages.rarityCounts,
      rarity: demoMessages.rarity,
      num: "3",
      unique: "5",
      all: "10",
      // パック単位の値は全パック合算より小さくなるので、デモでもそれらしく小さくする
      packUnique: "2",
      packAll: "4",
      detail: demoMessages.detail,
      url: `https://twica.live/collection/${streamerId}`,
      newCards: demoMessages.newCards,
      newCardsOrNone: demoMessages.newCards,
      newCardCount: "2",
      packName: demoMessages.packName,
    });
  }, [activeMultiTemplate, demoMessages, streamerId]);

  const demoMessageCharacterCount = useMemo(
    () => countCharacters(demoMessage),
    [demoMessage]
  );

  const singleTemplateEstimatedMaxMessageCharacterCount = useMemo(() => {
    const singleDrawPlaceholders = {
      user: "U".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.user),
      card: "カ".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.card),
      // These N連-only placeholders are always empty for a single draw at runtime.
      cards: "",
      draws: "",
      rarityCounts: "",
      rarity: "レ".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.rarity),
      num: "9".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.num),
      unique: "9".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.unique),
      all: "9".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.all),
      packUnique: "9".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.packUnique),
      packAll: "9".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.packAll),
      detail: "説".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.detail),
      url: `https://twica.live/collection/${streamerId}`,
      newCards: "",
      newCardsOrNone: "",
      newCardCount: "",
      packName: "パ".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.packName),
    };

    return countCharacters(buildChatPreviewMessage(activeTemplate, singleDrawPlaceholders));
  }, [activeTemplate, streamerId]);

  const multiTemplateEstimatedMaxMessageCharacterCount = useMemo(() => {
    // Issue #1548: placeholder 駆動化に伴い、カード名系はテンプレートに書かれた
    // ものが常に実値へ置き換わる前提で最大見積もりを取る（書かれなければ
    // buildChatPreviewMessage 上も空のままなので、警告精度は変わらない）。
    const multiDrawPlaceholders = {
      user: "U".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.user),
      card: "カ".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.card),
      cards: "カ".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.cards),
      draws: String(MAX_MULTI_DRAW_COUNT),
      rarityCounts: "レジェンダリーx15",
      rarity: "レ".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.rarity),
      num: "9".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.num),
      unique: "9".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.unique),
      all: "9".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.all),
      packUnique: "9".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.packUnique),
      packAll: "9".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.packAll),
      detail: "説".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.detail),
      url: `https://twica.live/collection/${streamerId}`,
      newCards: "カ".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.newCards),
      newCardsOrNone: "カ".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.newCardsOrNone),
      newCardCount: "9".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.newCardCount),
      packName: "パ".repeat(MAX_TEMPLATE_PLACEHOLDER_LENGTHS.packName),
    };

    return countCharacters(buildChatPreviewMessage(activeMultiTemplate, multiDrawPlaceholders));
  }, [activeMultiTemplate, streamerId]);

  const singleTemplateMayExceedChatLimit =
    singleTemplateEstimatedMaxMessageCharacterCount > TWITCH_CHAT_MESSAGE_MAX_CHARACTERS;
  const multiTemplateMayExceedChatLimit =
    multiTemplateEstimatedMaxMessageCharacterCount > TWITCH_CHAT_MESSAGE_MAX_CHARACTERS;

  // コンポーネントマウント時にスコープをチェック
  // Check scope on component mount
  // checkingScope の初期値は true のため、effect 本文で同期 setState する必要は
  // ない。すべての setState は fetch 応答後（非同期）に行うことで
  // react-hooks/set-state-in-effect の規約（effect 本文での同期 setState 禁止）
  // を満たす。
  useEffect(() => {
    const checkScope = async () => {
      try {
        const response = await fetch("/api/auth/check-scope?scope=user:write:chat", {
          credentials: "include",
        });

        if (response.ok) {
          const data = await response.json();
          setHasScope(data.hasScope);
        } else {
          setHasScope(false);
        }
      } catch (error) {
        logger.error("Scope check error:", error);
        setHasScope(false);
      } finally {
        setCheckingScope(false);
      }
    };

    void checkScope();
  }, []);

  /**
   * 追加スコープを取得するために再認証を開始
   * Start re-authentication to get additional scope
   */
  const handleReauthorize = useCallback(async () => {
    setMessage("");
    setIsError(false);

    const failure = await reauthorize();
    if (failure) {
      // shared hookはAPI由来文言をUIへ渡さず、maintenanceか未知失敗かだけ返す。
      // ここでは既存の設定画面用翻訳へ写し、bannerとの挙動差を作らない。
      setMessage(
        failure === "maintenance"
          ? tMaintenance("writeDisabled")
          : t("errors.reauthorizeFailed")
      );
      setIsError(true);
    }
  }, [reauthorize, t, tMaintenance]);

  const handleConnectBot = useCallback(async () => {
    setBotConnecting(true);
    setMessage("");
    setIsError(false);

    try {
      const response = await fetch("/api/auth/bot/connect", {
        method: "POST",
        credentials: "include",
      });

      if (response.ok) {
        // reauthフローと同じOAuth/CSRF境界の検証: origin/path/state一致を確認してから
        // 遷移する。壊れたAPI応答や侵害時の外部URLをそのままwindow.locationへ渡さない
        // ため（Issue #865）。
        const data: unknown = await response.json();
        const authorization = parseTwitchAuthorizationResponse(data);
        if (!authorization) {
          setMessage(t("errors.botConnectFailed"));
          setIsError(true);
          return;
        }
        window.location.href = authorization.loginUrl;
        return;
      }

      const errorData = await response.json();
      const maintenanceError = parseMaintenanceError(response, errorData);
      setMessage(maintenanceError?.message || errorData.error || t("errors.botConnectFailed"));
      setIsError(true);
    } catch (error) {
      logger.error("Alternate account connect error:", error);
      setMessage(t("errors.botConnectFailed"));
      setIsError(true);
    } finally {
      setBotConnecting(false);
    }
  }, [t]);

  const handleBotLinked = useCallback((name: string) => {
    setBotConnected(true);
    setBotDisplayName(name);
    // 解除時と同じく、dashboard 側の送信可否表示も更新する
    router.refresh();
  }, [router]);

  const handleDisconnectBot = useCallback(async () => {
    setBotDisconnecting(true);
    setMessage("");
    setIsError(false);

    try {
      const response = await fetch("/api/streamer/settings", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          streamerId,
          disconnectBot: true,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        const maintenanceError = parseMaintenanceError(response, errorData);
        setMessage(maintenanceError?.message || errorData.error || t("errors.botDisconnectFailed"));
        setIsError(true);
        return;
      }

      setBotConnected(false);
      setBotDisplayName("");
      setMessage(t("messages.botDisconnected"));
      setIsError(false);
      // Bot接続状態はdashboardのServer Component（layout/sidebar）でも表示可否判定に
      // 利用される。POST成功後だけ現在ルートを再取得し、失敗時にサーバー表示まで
      // 未接続扱いへ進めてしまう不整合を防ぐ。
      router.refresh();
    } catch (error) {
      logger.error("Alternate account disconnect error:", error);
      setMessage(t("errors.botDisconnectFailed"));
      setIsError(true);
    } finally {
      setBotDisconnecting(false);
    }
  }, [router, streamerId, t]);

  /**
   * 設定を保存
   * Save settings
   */
  const saveSettings = useCallback(async (
    newEnabled: boolean,
    newTemplate: string,
    newMultiTemplate: string
  ) => {
    setSaving(true);
    setMessage("");
    setIsError(false);

    try {
      const response = await fetch("/api/streamer/settings", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          streamerId,
          chatAnnouncementEnabled: newEnabled,
          chatAnnouncementTemplate: newTemplate || null,
          chatAnnouncementMultiTemplate: newMultiTemplate || null,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        const maintenanceError = parseMaintenanceError(response, errorData);
        setMessage(maintenanceError?.message || errorData.error || t("errors.saveFailed"));
        setIsError(true);
        return false;
      }

      setMessage(t("messages.saved"));
      setIsError(false);
      return true;
    } catch (error) {
      logger.error("Save settings error:", error);
      setMessage(t("errors.saveFailed"));
      setIsError(true);
      return false;
    } finally {
      setSaving(false);
    }
  }, [streamerId, t]);

  /**
   * 有効/無効を切り替え
   * Toggle enabled state
   */
  const handleToggleEnabled = useCallback(async () => {
    const newEnabled = !enabled;
    setEnabled(newEnabled);

    const success = await saveSettings(newEnabled, template, multiTemplate);
    if (!success) {
      // 失敗した場合は元に戻す
      // Revert on failure
      setEnabled(!newEnabled);
    } else if (!newEnabled) {
      // 通知ON/OFFはdashboardのServer Component（layout/sidebar）側の表示可否判定にも
      // 影響する。保存成功が確定したOFF遷移だけ再取得し、失敗時は従来どおり
      // ローカルstateを戻してサーバー表示を更新しない。
      router.refresh();
    }
  }, [enabled, multiTemplate, router, saveSettings, template]);

  /**
   * テンプレートを保存
   * Save template
   */
  const handleSaveTemplate = useCallback(async () => {
    await saveSettings(enabled, template, multiTemplate);
  }, [enabled, multiTemplate, saveSettings, template]);

  /**
   * デモ用のサンプルメッセージを生成
   * Generate sample message for demo preview
   */
  // スコープ確認中のローディング表示
  // Loading display while checking scope
  if (checkingScope) {
    return (
      <div className="rounded-xl bg-gray-800 p-6">
        <h2 className="text-xl font-semibold text-white mb-4">
          {t("title")}
        </h2>
        <p className="text-sm text-gray-400">{t("messages.checkingScope")}</p>
      </div>
    );
  }

  return (
    <div className="rounded-xl bg-gray-800 p-6">
      <div className="mb-4 flex items-center justify-between">
        <h2 className="text-xl font-semibold text-white">
          {t("title")}
        </h2>
        {/* 有効/無効ステータス表示 */}
        <span
          className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs ${
            enabled && canSendChat
              ? "bg-green-500/20 text-green-400"
              : "bg-gray-500/20 text-gray-400"
          }`}
        >
          <span
            className={`h-2 w-2 rounded-full ${
              enabled && canSendChat ? "bg-green-500" : "bg-gray-500"
            }`}
          />
          {enabled && canSendChat ? t("status.enabled") : t("status.disabled")}
        </span>
      </div>

      <p className="mb-2 text-sm text-gray-400">
        {t("description")}
      </p>
      <p className="mb-2 text-xs text-gray-500">
        {t("demoNote")}
      </p>
      <p className="mb-4 text-xs text-gray-500">
        {t("noLineBreakNote")}
      </p>

      {/* スコープ未取得時の警告と再認証ボタン */}
      {/* Warning and reauthorize button when scope is not granted */}
      {!canSendChat && (
        <div className="mb-4 rounded-lg bg-yellow-500/10 border border-yellow-500/30 p-4">
          <p className="text-sm text-yellow-400 mb-3">
            {t("scopeWarning")}
          </p>
          <button
            onClick={handleReauthorize}
            disabled={reauthorizing || isMaintenanceBlocked}
            title={isMaintenanceBlocked ? tMaintenance("writeDisabled") : undefined}
            className="rounded-lg bg-purple-600 px-4 py-2 text-sm text-white hover:bg-purple-700 disabled:opacity-50"
          >
            {reauthorizing ? t("buttons.reauthorizing") : t("buttons.reauthorize")}
          </button>
        </div>
      )}

      {isMaintenanceBlocked && (
        <p className="mb-4 text-sm text-yellow-400">{tMaintenance("writeDisabled")}</p>
      )}

      <div className="mb-4 rounded-lg border border-gray-700 bg-gray-900/40 p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="text-sm font-medium text-white">
              {t("bot.title")}
            </p>
            <p className="mt-1 text-xs text-gray-400">
              {botConnected
                ? t("bot.connectedAs", { name: botDisplayName })
                : t("bot.description")}
            </p>
          </div>
          {botConnected ? (
            <button
              onClick={handleDisconnectBot}
              disabled={botDisconnecting || isMaintenanceBlocked}
              title={isMaintenanceBlocked ? tMaintenance("writeDisabled") : undefined}
              className="shrink-0 whitespace-nowrap rounded-lg bg-gray-600 px-4 py-2 text-sm text-white hover:bg-gray-500 disabled:opacity-50"
            >
              {botDisconnecting ? t("buttons.disconnectingBot") : t("buttons.disconnectBot")}
            </button>
          ) : (
            <button
              onClick={handleConnectBot}
              disabled={botConnecting || isMaintenanceBlocked}
              title={isMaintenanceBlocked ? tMaintenance("writeDisabled") : undefined}
              className="shrink-0 whitespace-nowrap rounded-lg bg-purple-600 px-4 py-2 text-sm text-white hover:bg-purple-700 disabled:opacity-50"
            >
              {botConnecting ? t("buttons.connectingBot") : t("buttons.connectBot")}
            </button>
          )}
        </div>
        {!botConnected && (
          <BotLinkPanel disabled={isMaintenanceBlocked} onConnected={handleBotLinked} />
        )}
      </div>

      <div className={`space-y-4 ${!canSendChat ? "opacity-50 pointer-events-none" : ""}`}>
        {/* 有効/無効切り替え */}
        <div className="flex items-center gap-3">
          <label className="relative inline-flex cursor-pointer items-center">
            <input
              type="checkbox"
              checked={enabled}
              onChange={handleToggleEnabled}
              aria-label={t("form.enableAnnouncement")}
              title={isMaintenanceBlocked ? tMaintenance("writeDisabled") : undefined}
              disabled={saving || !canSendChat || isMaintenanceBlocked}
              className="peer sr-only"
            />
            <div
              className="h-6 w-11 rounded-full bg-gray-600 after:absolute after:left-[2px] after:top-[2px] after:h-5 after:w-5 after:rounded-full after:border after:border-gray-300 after:bg-white after:transition-all after:content-[''] peer-checked:bg-purple-600 peer-checked:after:translate-x-full peer-checked:after:border-white peer-disabled:opacity-50"
            />
          </label>
          <span className="text-sm text-gray-300">
            {t("form.enableAnnouncement")}
          </span>
        </div>

        {/* カスタムテンプレート入力 */}
        <div>
          <label className="mb-1 block text-sm text-gray-300">
            {t("form.customTemplate")}
          </label>
          <textarea
            value={template}
            onChange={(e) => setTemplate(e.target.value)}
            placeholder={t("form.templatePlaceholder")}
            disabled={!canSendChat}
            rows={3}
            className="w-full rounded-lg border border-gray-600 bg-gray-700 px-3 py-2 text-sm text-white placeholder-gray-500 focus:border-purple-500 focus:outline-none disabled:opacity-50"
          />
          <p className="mt-1 text-xs text-gray-500">
            {t("form.placeholderHelp")}
          </p>
          <p className={`mt-1 text-xs ${demoMessageCharacterCount > TWITCH_CHAT_MESSAGE_MAX_CHARACTERS ? "text-yellow-400" : "text-gray-500"}`}>
            {t("form.previewLength", {
              current: demoMessageCharacterCount,
              max: TWITCH_CHAT_MESSAGE_MAX_CHARACTERS,
            })}
          </p>
          {singleTemplateMayExceedChatLimit && (
            <div data-testid="single-template-length-warning" className="mt-2 rounded-lg border border-yellow-500/30 bg-yellow-500/10 p-3 text-xs text-yellow-300">
              {t("messages.lengthWarning", {
                estimated: singleTemplateEstimatedMaxMessageCharacterCount,
                max: TWITCH_CHAT_MESSAGE_MAX_CHARACTERS,
              })}
            </div>
          )}
        </div>

        <div data-testid="multi-template-settings" className="rounded-lg border border-gray-700 bg-gray-900/40 p-4">
          <label className="mb-1 block text-sm text-gray-300">
            {t("form.multiTemplate")}
          </label>
          <textarea
            value={multiTemplate}
            onChange={(e) => setMultiTemplate(e.target.value)}
            placeholder={t("form.multiTemplatePlaceholder")}
            disabled={!canSendChat}
            rows={3}
            className="w-full rounded-lg border border-gray-600 bg-gray-700 px-3 py-2 text-sm text-white placeholder-gray-500 focus:border-purple-500 focus:outline-none disabled:opacity-50"
          />
          <p className="mt-1 text-xs text-gray-500">
            {t("form.multiPlaceholderHelp")}
          </p>
          {multiTemplateMayExceedChatLimit && (
            <div data-testid="multi-template-length-warning" className="mt-2 rounded-lg border border-yellow-500/30 bg-yellow-500/10 p-3 text-xs text-yellow-300">
              {t("messages.lengthWarning", {
                estimated: multiTemplateEstimatedMaxMessageCharacterCount,
                max: TWITCH_CHAT_MESSAGE_MAX_CHARACTERS,
              })}
            </div>
          )}
        </div>

        {/* ボタン群 */}
        <div className="flex gap-2">
          {/* テンプレート保存ボタン */}
          <button
            onClick={handleSaveTemplate}
            disabled={saving || !canSendChat || isMaintenanceBlocked}
            title={isMaintenanceBlocked ? tMaintenance("writeDisabled") : undefined}
            className="rounded-lg bg-purple-600 px-4 py-2 text-sm text-white hover:bg-purple-700 disabled:opacity-50"
          >
            {saving ? t("buttons.saving") : t("buttons.saveTemplate")}
          </button>

          {/* チャットデモボタン */}
          <button
            onClick={() => setShowDemoModal(true)}
            disabled={!canSendChat}
            className="rounded-lg bg-gray-600 px-4 py-2 text-sm text-white hover:bg-gray-500 disabled:opacity-50"
          >
            {t("buttons.chatDemo")}
          </button>
        </div>

        {/* ステータスメッセージ */}
        {message && (
          <p className={`text-sm ${isError ? "text-red-400" : "text-green-400"}`}>
            {message}
          </p>
        )}
      </div>

      {/* チャットデモモーダル */}
      {/* Chat demo modal */}
      {showDemoModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="mx-4 w-full max-w-md rounded-lg bg-gray-800 p-6 shadow-xl">
            <h3 className="mb-2 text-lg font-semibold text-white">
              {t("demo.title")}
            </h3>
            <p className="mb-4 text-xs text-gray-400">
              {t("demo.description")}
            </p>
            {/* プレビューメッセージ */}
            <div className="mb-4 rounded-lg bg-gray-700 p-4">
              <p className="mb-2 text-xs text-gray-400">{t("demo.singleTitle")}</p>
              <p className="break-words text-sm text-white">
                {demoMessage}
              </p>
            </div>
            <div className="mb-4 rounded-lg bg-gray-700 p-4">
              <p className="mb-2 text-xs text-gray-400">{t("demo.multiTitle")}</p>
              <p className="break-words text-sm text-white">
                {multiDemoMessage}
              </p>
            </div>
            <button
              onClick={() => setShowDemoModal(false)}
              className="w-full rounded-lg bg-purple-600 px-4 py-2 text-sm text-white hover:bg-purple-700"
            >
              {t("demo.close")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
