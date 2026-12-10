"use client";

import { useTranslations } from "next-intl";
import { RARITIES } from "@/lib/constants";
import { MAX_GUARANTEED_COUNT } from "@/lib/validation/gacha-guarantee";
import {
  GUARANTEE_PRESETS,
  getGuaranteePoolHint,
  isGuaranteeIncomplete,
  type GuaranteeHintInput,
} from "@/lib/gacha-guarantee-hints";

/**
 * 追加報酬（複数連ガチャ）の「レアリティ確定枠」入力。追加フォームとインライン編集フォームの
 * 両方で同じ見た目・同じ規則で使うため、状態は持たず親（ChannelPointSettings）が保持する。
 *
 * - drawCount < 2 のときは何も描画しない（単発に確定枠は無い。DB の CHECK も禁止）。
 *   親は drawCount を 1 へ下げたとき count を 0 / rarities を [] へリセットすること。
 * - 保存自体は妨げず、注意書きだけ出す（プールが空・自動配分で重み 0 は抽選側が通常
 *   プールへフォールバックするだけで、ガチャは失敗しない）。ただし count>0 で対象が
 *   未選択の組み合わせは API が 400 を返すため、親が isGuaranteeIncomplete で送信を止める。
 */
interface GachaGuaranteeFieldsProps {
  /**
   * 追加フォームか編集フォームか。両方が同時に画面にあるため、アクセシブルネームと
   * data-testid の重複防止に使う（drawCount と drawCountEditLabel を分けているのと同じ理由）。
   */
  variant: "add" | "edit";
  drawCount: number;
  count: number;
  rarities: string[];
  onChange: (next: { count: number; rarities: string[] }) => void;
  /** 配信者定義のカスタムレアリティ。 */
  customRarities: readonly string[];
  /** パック割り当てと配信者のカード・重み設定。未指定なら注意書きの判定を行わない。 */
  poolContext?: Omit<GuaranteeHintInput, "rarities">;
  disabled?: boolean;
}

export default function GachaGuaranteeFields({
  variant,
  drawCount,
  count,
  rarities,
  onChange,
  customRarities,
  poolContext,
  disabled = false,
}: GachaGuaranteeFieldsProps) {
  const t = useTranslations("channelPointSettings.additionalRewards.guarantee");

  if (drawCount < 2) return null;

  const defaultValues: string[] = RARITIES.map((r) => r.value);
  // 保存済みだが既定4種にも custom_rarities にも無い名前（配信者がカスタムレアリティを削除した
  // 後も残った孤立データ）。選択肢から消すと「選択中なのに見えない」状態で保存し続けて
  // しまうため、警告つきで残す（パックの「登録解除済み」と同じ方針）。
  const removed = rarities.filter(
    (name) => !defaultValues.includes(name) && !customRarities.includes(name),
  );
  const options = [...defaultValues, ...customRarities];

  const toggle = (name: string) =>
    onChange({
      count,
      rarities: rarities.includes(name) ? rarities.filter((r) => r !== name) : [...rarities, name],
    });

  // プリセットは「その集合へ置き換える」。count が 0 のままでは何も起きないので 1 に上げる
  // （プリセットを押した = 確定枠を使いたい、という意図の表れ）。
  const applyPreset = (presetRarities: readonly string[]) =>
    onChange({ count: Math.max(count, 1), rarities: [...presetRarities] });

  const hint =
    count > 0 && poolContext ? getGuaranteePoolHint({ ...poolContext, rarities }) : null;

  const rarityLabel = (name: string) =>
    defaultValues.includes(name) ? t(`rarity.${name}`) : name;

  const chip = (checked: boolean) =>
    `flex min-w-0 items-center gap-2 rounded-md border px-2.5 py-1.5 text-sm transition-colors focus-within:ring-1 focus-within:ring-purple-500/40 ${
      checked ? "border-purple-500 bg-purple-500/10 text-gray-100" : "border-gray-600 bg-gray-800 text-gray-100"
    } ${disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:border-gray-500"}`;

  return (
    <div className="mt-2 rounded border border-gray-600/60 p-2 text-xs text-gray-300" data-testid={`${variant}-guarantee`}>
      <span className="block font-medium">{t("title")}</span>
      <p className="mt-0.5 text-gray-400">{t("description")}</p>

      {/* ラベル枠とヒントを同じ flex 行に置く。以前は label(ブロック) の後ろに inline の
          span を置いていたため、ヒントが枠の下の行に落ちて位置がずれていた。 */}
      <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
        <label className="flex h-9 w-fit items-center gap-2 rounded-md border border-gray-600 bg-gray-700 pl-3 pr-1.5 text-sm text-gray-200 focus-within:border-purple-500 focus-within:ring-1 focus-within:ring-purple-500/40">
          <span className="whitespace-nowrap text-xs text-gray-300">{t("countLabel")}</span>
          <input
            type="number"
            min={0}
            max={Math.min(drawCount, MAX_GUARANTEED_COUNT)}
            aria-label={t("countAria", { variant: t(`variant.${variant}`) })}
            value={count}
            disabled={disabled}
            // 範囲外の入力は黙って丸める（max 属性は手入力を止めないため）。0 に落とすときは
            // 対象レアリティも空へ戻し、「枚数 0 なのに選択だけ残る」状態を作らない。
            onChange={(e) => {
              const next = Math.min(drawCount, Math.max(0, Math.trunc(Number(e.target.value) || 0)));
              onChange({ count: next, rarities: next === 0 ? [] : rarities });
            }}
            className="h-7 w-12 rounded bg-gray-800 px-2 text-sm text-gray-100 focus:outline-none"
          />
        </label>
        <span className="text-gray-500">{t("countHint")}</span>
      </div>

      {count > 0 && (
        <>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="text-gray-400">{t("presetsLabel")}</span>
            {GUARANTEE_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                disabled={disabled}
                onClick={() => applyPreset(preset.rarities)}
                className="rounded border border-gray-500 px-2 py-1 text-xs text-gray-200 transition-colors hover:border-purple-400 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {t(`preset.${preset.id}`)}
              </button>
            ))}
          </div>

          <div
            role="group"
            aria-label={t("raritiesAria", { variant: t(`variant.${variant}`) })}
            className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(min(10rem,100%),1fr))] gap-2"
          >
            {options.map((name) => (
              <label key={name} className={chip(rarities.includes(name))}>
                <input
                  type="checkbox"
                  checked={rarities.includes(name)}
                  disabled={disabled}
                  onChange={() => toggle(name)}
                  className="h-3.5 w-3.5 shrink-0 accent-purple-500 disabled:cursor-not-allowed"
                />
                <span className="min-w-0 break-words leading-tight">{rarityLabel(name)}</span>
              </label>
            ))}
            {removed.map((name) => (
              <label
                key={name}
                className="flex min-w-0 cursor-pointer items-center gap-2 rounded-md border border-amber-500/60 bg-amber-500/10 px-2.5 py-1.5 text-sm text-amber-300"
              >
                <input
                  type="checkbox"
                  checked
                  disabled={disabled}
                  onChange={() => toggle(name)}
                  className="h-3.5 w-3.5 shrink-0 accent-amber-500"
                />
                <span className="min-w-0 break-words leading-tight">{t("removedRarity", { name })}</span>
              </label>
            ))}
          </div>

          {isGuaranteeIncomplete(count, rarities) && (
            <p role="alert" className="mt-2 text-amber-300">{t("needRarity")}</p>
          )}
          {hint === "no_cards" && <p className="mt-2 text-amber-300">{t("noCardsWarning")}</p>}
          {hint === "zero_weight" && <p className="mt-2 text-amber-300">{t("zeroWeightWarning")}</p>}
        </>
      )}
    </div>
  );
}
