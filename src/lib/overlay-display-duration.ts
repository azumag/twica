/**
 * オーバーレイのカード表示時間（ミリ秒）を決める純粋関数。
 *
 * #1025: GIF カードはアニメーション 1 ループ分を見せ切れるよう、表示時間を
 * max(固定秒数, GIF総時間) へ延長する。延長のみで短縮はしない。
 * 上限は URL パラメータの既存上限と同じ 15 秒: 長すぎる GIF で後続カードの
 * キューが無制限に詰まることを防ぐ。15 秒を超える GIF は途中で切れるが、
 * 従来の固定秒数よりは長く見せられる、というトレードオフ。
 *
 * animationDurationMs が null / 非数 / 非有限 / 0 以下の場合は延長情報なしとして
 * 固定秒数をそのまま返す（静止画・非 GIF・migration 前の既存カード・デプロイ窓）。
 */
export const MAX_GIF_EXTENDED_DISPLAY_MS = 15_000;

export function effectiveDisplayDurationMs(
  baseDurationSeconds: number,
  animationDurationMs: number | null | undefined,
): number {
  const baseMs = baseDurationSeconds * 1000;
  if (
    typeof animationDurationMs === "number"
    && Number.isFinite(animationDurationMs)
    && animationDurationMs > 0
  ) {
    return Math.min(MAX_GIF_EXTENDED_DISPLAY_MS, Math.max(baseMs, animationDurationMs));
  }
  return baseMs;
}
