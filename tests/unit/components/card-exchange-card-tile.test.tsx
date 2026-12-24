import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ImgHTMLAttributes } from "react";

import CardExchangeCardTile from "@/components/card-exchange/CardExchangeCardTile";
import type { CardExchangeCardView } from "@/lib/card-exchange/viewer-types";
import jaMessages from "../../../messages/ja.json";

// 交換所のカード表示(設計 D6 の変更履歴):
// モザイクカードは pixelated で拡大し、alt にモザイク表示である旨を含める。
// 読み込みに失敗したら元画像へフォールバックせず伏せ絵のプレースホルダーにする。

vi.mock("next/image", () => ({
  default: ({
    fill,
    unoptimized,
    sizes,
    ...props
  }: ImgHTMLAttributes<HTMLImageElement> & {
    fill?: unknown;
    unoptimized?: unknown;
    sizes?: unknown;
  }) => {
    void fill;
    void unoptimized;
    void sizes;
    // eslint-disable-next-line @next/next/no-img-element
    return <img {...props} alt={props.alt ?? ""} />;
  },
}));

const ja = jaMessages.cardExchange.shop;

const RENDER_CARD: CardExchangeCardView = {
  id: "card-x",
  name: "X",
  rarity: "rare",
  imageUrl: "/api/card-exchange/s/mosaic/card-x?v=0123456789abcdef",
  imagePaddingColor: null,
  mosaic: true,
};

function renderTile(card: CardExchangeCardView) {
  return render(
    <NextIntlClientProvider locale="ja" messages={jaMessages}>
      <CardExchangeCardTile card={card} />
    </NextIntlClientProvider>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("CardExchangeCardTile のモザイク表示", () => {
  it("モザイクカードは pixelated で拡大し、alt にモザイク表示である旨を含める", () => {
    renderTile(RENDER_CARD);
    const image = screen.getByRole("img", { name: "X（モザイク表示）" });
    expect(image).toHaveAttribute("src", RENDER_CARD.imageUrl);
    expect(image.getAttribute("style")).toContain("image-rendering: pixelated");
  });

  it("読み込み失敗時は伏せ絵のプレースホルダーを出し、元画像 URL を出さない", () => {
    renderTile({ ...RENDER_CARD, imageUrl: "https://example.com/original-x.png" });
    const image = screen.getByRole("img", { name: "X（モザイク表示）" });
    fireEvent.error(image);
    expect(screen.queryByTestId("card-exchange-image-placeholder")).toBeInTheDocument();
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByRole("img", { name: "X（モザイク表示）" })).toHaveTextContent(ja.mosaicUnavailable);
    expect(document.body.innerHTML).not.toContain("original-x.png");
  });

  it("モザイクでないカードは従来どおりの alt と拡大設定", () => {
    renderTile({ ...RENDER_CARD, mosaic: undefined, imageUrl: "https://example.com/x.png" });
    const image = screen.getByRole("img", { name: "X" });
    expect(image.getAttribute("style") ?? "").not.toContain("pixelated");
    expect(screen.queryByTestId("card-exchange-image-placeholder")).toBeNull();
  });
});
