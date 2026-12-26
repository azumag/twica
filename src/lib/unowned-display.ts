/**
 * 未所持カードの見せ方の段階。設定画面（クライアント）とサーバーで共有する。
 *
 * 保存先は画面ごとに違う。コレクションは streamers.show_unowned_* の boolean 列、
 * トレードは streamers.trade_unowned_display、オファーは
 * trade_offer_streamer_settings.card_display（number / text / image だけ）。
 * どこでも同じ段階で選べるよう、画面ではこの値に揃える。
 */
export const UNOWNED_DISPLAYS = ["hidden", "number", "text", "image_only", "image"] as const;
export type UnownedDisplay = (typeof UNOWNED_DISPLAYS)[number];

/** 未知の値と NULL は null（呼び出し側が、未設定か不正な入力かに応じて扱う）。 */
export function parseUnownedDisplay(value: unknown): UnownedDisplay | null {
  return UNOWNED_DISPLAYS.find((display) => display === value) ?? null;
}

export function revealedByDisplay(display: UnownedDisplay): { name: boolean; image: boolean } {
  return {
    name: display === "text" || display === "image",
    image: display === "image_only" || display === "image",
  };
}
