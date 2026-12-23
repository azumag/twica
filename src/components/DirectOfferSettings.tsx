"use client";

import { useId, useState } from "react";
import { useTranslations } from "next-intl";

import type { DirectOfferStreamerSettings, OfferCardDisplay } from "@/lib/trade-direct-offers";
import { postTradeJson } from "@/lib/trade-client";
import { useMaintenanceStatus } from "./MaintenanceStatusProvider";

// サーバー側の OFFER_CARD_DISPLAYS と同じ値。DB を読むモジュールをクライアントへ
// 含めないため、型だけを共有して値はここに書く（型の不一致はコンパイルエラーになる）。
const DISPLAYS: readonly OfferCardDisplay[] = ["image", "text", "number"];

/** 変更をすぐ保存し、失敗したら画面の値を元に戻す。 */
function useInstantSave<T extends Record<string, unknown>>(url: string, initial: T) {
  const t = useTranslations("directOffers");
  const [value, setValue] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const save = async (next: T) => {
    const previous = value;
    setValue(next);
    setSaving(true);
    setMessage(null);
    const result = await postTradeJson<{ success: true }>(url, next);
    setSaving(false);
    if (result.ok) {
      setMessage({ text: t("settings.saved"), error: false });
      return;
    }
    setValue(previous);
    setMessage({ text: result.maintenanceMessage ?? t("settings.saveError"), error: true });
  };
  return { value, saving, message, save };
}

function Message({ message }: { message: { text: string; error: boolean } | null }) {
  return message ? (
    <p
      role={message.error ? "alert" : "status"}
      className={`mt-3 text-sm ${message.error ? "text-red-400" : "text-green-400"}`}
    >
      {message.text}
    </p>
  ) : null;
}

function Toggle({
  checked,
  disabled,
  label,
  help,
  onChange,
}: {
  checked: boolean;
  disabled: boolean;
  label: string;
  help: string;
  onChange: (checked: boolean) => void;
}) {
  const helpId = useId();
  return (
    <div>
      <label className="inline-flex cursor-pointer items-center gap-3 text-sm text-gray-300">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          aria-describedby={helpId}
          onChange={(event) => onChange(event.target.checked)}
          className="peer sr-only"
        />
        {/* TradeSettings のトグルと同じ見た目 */}
        <span
          aria-hidden="true"
          className="relative h-6 w-11 shrink-0 rounded-full bg-gray-600 after:absolute after:left-[2px] after:top-[2px] after:h-5 after:w-5 after:rounded-full after:border after:border-gray-300 after:bg-white after:transition-all after:content-[''] peer-checked:bg-purple-600 peer-checked:after:translate-x-full peer-checked:after:border-white peer-focus-visible:ring-2 peer-focus-visible:ring-purple-400 peer-disabled:opacity-50"
        />
        {label}
      </label>
      <p id={helpId} className="mt-1 ml-14 text-xs text-gray-500">
        {help}
      </p>
    </div>
  );
}

/** 個人設定: 自分の名前とアイコンをオファーの相手に見せるか（既定は匿名）。 */
export function DirectOfferNameSetting({ initialShowName }: { initialShowName: boolean }) {
  const t = useTranslations("directOffers");
  const { mode } = useMaintenanceStatus();
  const { value, saving, message, save } = useInstantSave("/api/trades/direct-offers/settings", {
    showName: initialShowName,
  });
  return (
    <div className="rounded-xl bg-gray-800 p-6">
      <h2 className="mb-2 text-xl font-semibold text-white">{t("nameSetting.title")}</h2>
      <p className="mb-4 text-sm text-gray-400">{t("nameSetting.description")}</p>
      <Toggle
        checked={value.showName}
        disabled={saving || mode !== "off"}
        label={t("nameSetting.label")}
        help={t("nameSetting.help")}
        onChange={(showName) => save({ showName })}
      />
      <Message message={message} />
    </div>
  );
}

/** 配信者設定: オファーの許可・カードの見せ方・名前表示を許すか。 */
export function DirectOfferStreamerSettingsPanel({
  initialSettings,
}: {
  initialSettings: DirectOfferStreamerSettings;
}) {
  const t = useTranslations("directOffers");
  const groupId = useId();
  const { mode } = useMaintenanceStatus();
  const { value, saving, message, save } = useInstantSave(
    "/api/trades/direct-offers/streamer-settings",
    initialSettings,
  );
  const disabled = saving || mode !== "off";
  return (
    <div className="rounded-xl bg-gray-800 p-6">
      <h2 className="mb-2 text-xl font-semibold text-white">{t("settings.title")}</h2>
      <p className="mb-4 text-sm text-gray-400">{t("settings.description")}</p>
      <div className="space-y-5">
        <Toggle
          checked={value.enabled}
          disabled={disabled}
          label={t("settings.enabled")}
          help={t("settings.enabledHelp")}
          onChange={(enabled) => save({ ...value, enabled })}
        />
        {/* 詳細はオフのままでも選べる（先に範囲を決めてから公開できるようにする）。 */}
        <fieldset disabled={disabled}>
          <legend className="mb-1 text-sm text-gray-300">{t("settings.cardDisplay")}</legend>
          <p className="mb-2 text-xs text-gray-500">{t("settings.cardDisplayHelp")}</p>
          <div className="grid gap-2">
            {DISPLAYS.map((display) => (
              <label key={display} className="flex cursor-pointer items-start gap-2 text-sm text-gray-300">
                <input
                  type="radio"
                  name={groupId}
                  value={display}
                  checked={value.cardDisplay === display}
                  onChange={() => save({ ...value, cardDisplay: display })}
                  className="mt-0.5 h-4 w-4 accent-purple-500"
                />
                {t(`settings.displays.${display}`)}
              </label>
            ))}
          </div>
        </fieldset>
        <Toggle
          checked={value.namesAllowed}
          disabled={disabled}
          label={t("settings.namesAllowed")}
          help={t("settings.namesAllowedHelp")}
          onChange={(namesAllowed) => save({ ...value, namesAllowed })}
        />
      </div>
      <Message message={message} />
    </div>
  );
}
