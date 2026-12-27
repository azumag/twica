"use client";

import { useId, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";

import { postTradeJson } from "@/lib/trade-client";
import { UNOWNED_DISPLAYS, revealedByDisplay, type UnownedDisplay } from "@/lib/unowned-display";
import { useMaintenanceStatus } from "./MaintenanceStatusProvider";

type OfferDisplay = Extract<UnownedDisplay, "number" | "text" | "image">;

// オファーは相手を探す機能なので、カードごと消す「表示しない」は選べない。
const OFFER_DISPLAYS: readonly OfferDisplay[] = ["number", "text", "image"];

interface UnownedDisplaySettingsProps {
  streamerId: string;
  initialCollection: UnownedDisplay;
  initialDescription: boolean;
  /** null = 読めなかった、または非公開の機能。誤った値で上書きしないよう行ごと出さない。 */
  initialTrade: UnownedDisplay | null;
  initialOffer: OfferDisplay | null;
  showExchange: boolean;
}

/**
 * 視聴者が持っていないカードの見せ方を、画面ごとに決める設定欄。
 *
 * 保存先は画面ごとに違うが、同じ選択肢で1か所に並べる。別々に決められるぶん
 * 「コレクションで隠したのに別の画面で見える」が起きやすいので、その場で知らせる。
 */
export default function UnownedDisplaySettings({
  streamerId,
  initialCollection,
  initialDescription,
  initialTrade,
  initialOffer,
  showExchange,
}: UnownedDisplaySettingsProps) {
  const t = useTranslations("cardVisibilitySettings");
  const tMaintenance = useTranslations("maintenance");
  const { mode } = useMaintenanceStatus();
  const blocked = mode !== "off";

  const [collection, setCollection] = useState(initialCollection);
  const [description, setDescription] = useState(initialDescription);

  const saveCollection = async (display: UnownedDisplay) => {
    const shown = display !== "hidden";
    const { name, image } = revealedByDisplay(display);
    const result = await postTradeJson("/api/streamer/settings", {
      streamerId,
      showUnownedCards: shown,
      showUnownedCardName: name,
      showUnownedCardImage: image,
      // 隠すときは説明も非公開に戻す。残すと、次に表示したとき意図せず公開される。
      ...(shown ? {} : { showUnownedCardDescription: false }),
    });
    if (result.ok) {
      setCollection(display);
      if (!shown) setDescription(false);
    }
    return result;
  };

  return (
    <div className="rounded-xl bg-gray-800 p-6">
      <h2 id="unowned-display-heading" className="mb-2 text-xl font-semibold text-white">
        {t("title")}
      </h2>
      <p className="mb-4 text-sm text-gray-400">{t("description")}</p>
      {blocked && <p className="mb-4 text-sm text-yellow-400">{tMaintenance("writeDisabled")}</p>}

      <div className="divide-y divide-gray-700">
        <DisplayRow
          label={t("screens.collection")}
          help={t("help.collection")}
          options={UNOWNED_DISPLAYS}
          initial={initialCollection}
          disabled={blocked}
          onSave={saveCollection}
        >
          {(rowSaving) => (
            <DescriptionToggle
              streamerId={streamerId}
              checked={description}
              disabled={blocked || rowSaving || collection === "hidden"}
              onSaved={setDescription}
            />
          )}
        </DisplayRow>
        {initialTrade !== null && (
          <DisplayRow
            label={t("screens.trade")}
            help={t("help.trade")}
            options={UNOWNED_DISPLAYS}
            initial={initialTrade}
            disabled={blocked}
            hiddenInCollection={collection}
            onSave={(display) => postTradeJson("/api/trades/unowned-display", { display })}
          />
        )}
        {initialOffer !== null && (
          <DisplayRow
            label={t("screens.offer")}
            help={t("help.offer")}
            options={OFFER_DISPLAYS}
            initial={initialOffer}
            disabled={blocked}
            hiddenInCollection={collection}
            onSave={(cardDisplay) =>
              postTradeJson("/api/trades/direct-offers/streamer-settings", { cardDisplay })
            }
          />
        )}
        {showExchange && (
          <div className="py-4">
            <p className="text-sm font-semibold text-gray-200">{t("screens.exchange")}</p>
            <p className="mt-1 text-xs text-gray-400">{t("help.exchange")}</p>
            <a
              href="#card-exchange-settings"
              className="mt-1 inline-block text-xs text-purple-300 underline-offset-2 hover:text-purple-200 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400"
            >
              {t("exchangeLink")}
            </a>
          </div>
        )}
      </div>
    </div>
  );
}

type SaveResult = { ok: true } | { ok: false; maintenanceMessage?: string | null };

function DisplayRow<T extends UnownedDisplay>({
  label,
  help,
  options,
  initial,
  disabled,
  hiddenInCollection,
  onSave,
  children,
}: {
  label: string;
  help: string;
  options: readonly T[];
  initial: T;
  disabled: boolean;
  /** コレクションの見せ方。渡すと、そこで隠している項目がここで見えるときに知らせる。 */
  hiddenInCollection?: UnownedDisplay;
  onSave: (display: T) => Promise<SaveResult>;
  // 保存中に行の内側の操作（説明チェック）を止めたいときは関数で渡す。
  // 「表示しない」の保存と説明の保存が競合すると、隠したはずの説明が
  // 裏で有効のまま残り得るため（twica#2209）。
  children?: ReactNode | ((rowSaving: boolean) => ReactNode);
}) {
  const t = useTranslations("cardVisibilitySettings");
  const id = useId();
  const [saved, setSaved] = useState(initial);
  // 選択欄は矢印キーで値が次々に変わる。途中の広い公開範囲を保存しないよう、
  // 選んだだけでは送らず、保存ボタンで確定する。
  const [selected, setSelected] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  const save = async () => {
    setSaving(true);
    setMessage(null);
    const result = await onSave(selected);
    setSaving(false);
    if (result.ok) {
      setSaved(selected);
      setMessage({ text: t("saved"), error: false });
    } else {
      setMessage({ text: result.maintenanceMessage ?? t("errors.saveFailed"), error: true });
    }
  };

  return (
    <div className="py-4 first:pt-0">
      <label htmlFor={id} className="text-sm font-semibold text-gray-200">
        {label}
      </label>
      <p id={`${id}-help`} className="mt-1 text-xs text-gray-400">
        {help}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <select
          id={id}
          value={selected}
          disabled={disabled || saving}
          aria-describedby={`${id}-help`}
          onChange={(event) => {
            const next = options.find((option) => option === event.target.value);
            if (next) setSelected(next);
            setMessage(null);
          }}
          className="min-w-0 max-w-full rounded-lg border border-gray-600 bg-gray-700 px-3 py-2 text-sm text-white focus:outline-none focus:ring-2 focus:ring-purple-500 disabled:opacity-50"
        >
          {options.map((option) => (
            <option key={option} value={option}>
              {t(`displays.${option as UnownedDisplay}`)}
            </option>
          ))}
        </select>
        {selected !== saved && (
          <button
            type="button"
            disabled={disabled || saving}
            onClick={save}
            className="rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-purple-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t("save", { screen: label })}
          </button>
        )}
      </div>
      {hiddenInCollection && <ExposureNotice here={selected} collection={hiddenInCollection} />}
      {message && (
        <p
          role={message.error ? "alert" : "status"}
          className={`mt-2 text-sm ${message.error ? "text-red-400" : "text-green-400"}`}
        >
          {message.text}
        </p>
      )}
      {typeof children === "function" ? children(saving) : children}
    </div>
  );
}

function ExposureNotice({
  here,
  collection,
}: {
  here: UnownedDisplay;
  collection: UnownedDisplay;
}) {
  const t = useTranslations("cardVisibilitySettings");
  const shown = revealedByDisplay(here);
  const inCollection = revealedByDisplay(collection);
  const name = shown.name && !inCollection.name;
  const image = shown.image && !inCollection.image;
  if (!name && !image) return null;
  return (
    <p className="mt-2 text-xs text-yellow-300">
      {t(name && image ? "exposed.both" : name ? "exposed.name" : "exposed.image")}
    </p>
  );
}

/** 説明はコレクション画面にしか出ないので、段階とは別のチェックにする。 */
function DescriptionToggle({
  streamerId,
  checked,
  disabled,
  onSaved,
}: {
  streamerId: string;
  checked: boolean;
  disabled: boolean;
  onSaved: (checked: boolean) => void;
}) {
  const t = useTranslations("cardVisibilitySettings");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // コレクションを「表示しない」で保存するとチェックは無効化され説明も
  // 非公開に戻る。残ったままの古いエラー文はもう関係ないので消す（twica#2209）。
  // レンダー中の state 調整は React 推奨のパターンで、effect 内 setState は
  // react-hooks/set-state-in-effect に抵触するため使わない。
  const [prevDisabled, setPrevDisabled] = useState(disabled);
  if (disabled !== prevDisabled) {
    setPrevDisabled(disabled);
    if (disabled) setError(null);
  }
  const save = async (next: boolean) => {
    setSaving(true);
    setError(null);
    const result = await postTradeJson("/api/streamer/settings", {
      streamerId,
      showUnownedCardDescription: next,
    });
    setSaving(false);
    if (result.ok) onSaved(next);
    else setError(result.maintenanceMessage ?? t("errors.saveFailed"));
  };
  return (
    <>
      <label className="mt-3 flex items-center gap-2 text-sm text-gray-300">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled || saving}
          onChange={(event) => save(event.target.checked)}
          className="h-4 w-4 rounded border-gray-500 bg-gray-700 text-purple-600 focus:ring-purple-500 disabled:opacity-50"
        />
        {t("showDescription")}
      </label>
      {error && (
        <p role="alert" className="mt-2 text-sm text-red-400">
          {error}
        </p>
      )}
    </>
  );
}
