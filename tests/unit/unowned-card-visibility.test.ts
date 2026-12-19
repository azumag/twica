import { describe, expect, it } from 'vitest';
import {
  HIDDEN_UNOWNED_CARD_ITEM_VISIBILITY,
  allUnownedCardItemsVisible,
  resolveUnownedCardVisibility,
  type UnownedCardVisibilityRow,
} from '@/lib/unowned-card-visibility';

/**
 * Issue #2070 フォローアップ: 未所持カードの項目別公開判定。
 * resolve の規則を分岐ごとに固定する。ここが崩れると、配信者が
 * 非公開にした名前・画像・説明がコレクション画面や RSC ペイロードへ漏れる。
 *
 * #2113: 旧 show_unowned_card_details からの導出（旧規則b）と OFF 取りこぼし
 * ガード（旧規則c）、ミラー書込みは撤去済み。新3列が唯一の正本で、欠落は
 * 項目ごとに `=== true` で fail-closed に倒れる。
 */

const ALL_VISIBLE = { name: true, image: true, description: true };
const ALL_HIDDEN = { name: false, image: false, description: false };

function row(
  overrides: Partial<UnownedCardVisibilityRow> = {},
): UnownedCardVisibilityRow {
  return {
    show_unowned_cards: true,
    show_unowned_card_name: false,
    show_unowned_card_image: false,
    show_unowned_card_description: false,
    ...overrides,
  };
}

describe('resolveUnownedCardVisibility 規則a: マスタースイッチ', () => {
  it.each([false, null, undefined])(
    'show_unowned_cards=%s なら新3列がすべて true でも全項目 false',
    (master) => {
      // 規則a: 未所持カードを表示しない配信者では、項目別フラグが過去の設定で
      // true のまま残っていても何も公開しない（最上位の設定が常に優先）。
      expect(
        resolveUnownedCardVisibility(
          row({
            show_unowned_cards: master,
            show_unowned_card_name: true,
            show_unowned_card_image: true,
            show_unowned_card_description: true,
          }),
        ),
      ).toEqual(ALL_HIDDEN);
    },
  );

  it('show_unowned_cards=true のときだけ項目別フラグを評価する', () => {
    expect(
      resolveUnownedCardVisibility(
        row({
          show_unowned_cards: true,
          show_unowned_card_name: true,
          show_unowned_card_image: true,
          show_unowned_card_description: true,
        }),
      ),
    ).toEqual(ALL_VISIBLE);
  });
});

describe('resolveUnownedCardVisibility 規則b: 新3列の採用と fail-closed', () => {
  it.each([
    { name: true, image: true, description: true },
    { name: true, image: false, description: false },
    { name: false, image: true, description: false },
    { name: false, image: false, description: true },
    { name: true, image: true, description: false },
    { name: false, image: true, description: true },
    { name: false, image: false, description: false },
  ])('新3列 $name/$image/$description をそのまま採用する', (items) => {
    expect(
      resolveUnownedCardVisibility(
        row({
          show_unowned_card_name: items.name,
          show_unowned_card_image: items.image,
          show_unowned_card_description: items.description,
        }),
      ),
    ).toEqual(items);
  });

  it.each([null, undefined])(
    '新3列が %s ならその項目は false に倒す（fail-closed）',
    (missing) => {
      // デプロイ窓や部分的な欠落で列が取れなかった場合、その項目は公開しない。
      // #2113: 旧列からの all-or-nothing 導出は無い。取れている項目の値は
      // そのまま採用する。
      expect(
        resolveUnownedCardVisibility(
          row({
            show_unowned_card_name: missing,
            show_unowned_card_image: true,
            show_unowned_card_description: missing,
          }),
        ),
      ).toEqual({ name: false, image: true, description: false });
    },
  );

  it('新3列がすべて undefined なら全項目 false（fail-closed）', () => {
    // STREAMERS_SAFE_COLUMNS へ縮退した再試行側の行を想定（新3列が存在しない）。
    // 旧列からの導出は撤去されたため、欠落時は何も公開しない。
    const missingRow = {
      show_unowned_cards: true,
    } as UnownedCardVisibilityRow;

    expect(resolveUnownedCardVisibility(missingRow)).toEqual(ALL_HIDDEN);
  });
});

describe('allUnownedCardItemsVisible', () => {
  it('3項目すべて true のときだけ true', () => {
    expect(allUnownedCardItemsVisible(ALL_VISIBLE)).toBe(true);
    expect(
      allUnownedCardItemsVisible({ name: true, image: true, description: false }),
    ).toBe(false);
    expect(
      allUnownedCardItemsVisible({ name: false, image: true, description: true }),
    ).toBe(false);
    expect(allUnownedCardItemsVisible(ALL_HIDDEN)).toBe(false);
  });
});

describe('HIDDEN_UNOWNED_CARD_ITEM_VISIBILITY', () => {
  it('全項目非公開の既定値で、書き換えできない', () => {
    expect(HIDDEN_UNOWNED_CARD_ITEM_VISIBILITY).toEqual(ALL_HIDDEN);
    expect(Object.isFrozen(HIDDEN_UNOWNED_CARD_ITEM_VISIBILITY)).toBe(true);
  });

  it('resolve の返り値を書き換えても共有定数に影響しない', () => {
    const resolved = resolveUnownedCardVisibility(row());
    resolved.name = true;
    expect(HIDDEN_UNOWNED_CARD_ITEM_VISIBILITY.name).toBe(false);
  });
});
