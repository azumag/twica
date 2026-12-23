import { describe, expect, it } from "vitest";
import { createTranslator } from "next-intl";
import enMessages from "../../../messages/en.json";

const trEn = createTranslator({ locale: "en", messages: enMessages, namespace: "trade" });

describe("trade ICU plural wording in English (#1799 item 3)", () => {
  it("autoSelectNotice uses the one/other branches", () => {
    expect(trEn("autoSelectNotice", { count: 1 })).toBe(
      "* If you own several copies, your oldest copy is used automatically.",
    );
    expect(trEn("autoSelectNotice", { count: 3 })).toBe(
      "* Your 3 oldest copies are used automatically.",
    );
  });

  it("ownedCountBadge uses the plural branches", () => {
    expect(trEn("ownedCountBadge", { count: 0 })).toBe("Owned: 0 copies");
    expect(trEn("ownedCountBadge", { count: 1 })).toBe("Owned: 1 copy");
    expect(trEn("ownedCountBadge", { count: 3 })).toBe("Owned: 3 copies");
  });

  it("confirmModalWarning uses the one/other branches", () => {
    expect(trEn("confirmModalWarning", { count: 1, receiveCount: 1 })).toBe(
      "Your oldest copy of the card will be given. Trades cannot be undone.",
    );
    expect(trEn("confirmModalWarning", { count: 3, receiveCount: 1 })).toBe(
      "Your 3 oldest copies of the card will be given. Trades cannot be undone.",
    );
    expect(trEn("confirmModalWarning", { count: 1, receiveCount: 4 })).toBe(
      "Your oldest copy of the card will be given. You will receive 4 copies. Trades cannot be undone.",
    );
  });

  it("auction confirm warnings stay unchanged for one copy and name the count for more", () => {
    expect(trEn("auctionCancelConfirmWarning", { count: 1 })).toBe(
      "Your card is returned to you and the auction is removed from the list.",
    );
    expect(trEn("auctionCancelConfirmWarning", { count: 5 })).toBe(
      "Your 5 copies are returned to you and the auction is removed from the list.",
    );
    expect(trEn("auctionSettleConfirmWarning", { count: 1 })).toBe(
      "Your auctioned card is exchanged for the cards of this bid. All other bids are released. This trade cannot be undone.",
    );
    expect(trEn("auctionSettleConfirmWarning", { count: 5 })).toBe(
      "Your 5 auctioned copies are exchanged for the cards of this bid. All other bids are released. This trade cannot be undone.",
    );
  });

  it("createStep2QuantityOption uses the one/other branches", () => {
    expect(trEn("createStep2QuantityOption", { count: 1 })).toBe("1 copy");
    expect(trEn("createStep2QuantityOption", { count: 3 })).toBe("3 copies");
  });

  it("errorTradeQuantityMismatch renders both quantities without English plural slips", () => {
    expect(trEn("errorTradeQuantityMismatch", { requested: 3, stored: 1 })).toBe(
      "The offer was listed for 1 copy instead of the 3 copies you chose. Please cancel it in My Trades.",
    );
    expect(trEn("errorTradeQuantityMismatch", { requested: 1, stored: 2 })).toBe(
      "The offer was listed for 2 copies instead of the 1 copy you chose. Please cancel it in My Trades.",
    );
  });
});
