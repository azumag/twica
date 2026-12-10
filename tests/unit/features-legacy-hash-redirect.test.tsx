import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";

/**
 * ページを分ける前の /guide/features#<section>-<item> 形式のリンクを、カテゴリ別の URL へ転送する。
 * フラグメントはサーバーへ届かないため、ブラウザーで読み込んだ後に location.hash から判断する。
 */
const replace = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace }) }));

import FeaturesLegacyHashRedirect from "@/components/FeaturesLegacyHashRedirect";

const keys = ["cards", "packs", "gacha"];

function visit(hash: string) {
  window.location.hash = hash;
  render(<FeaturesLegacyHashRedirect sectionKeys={keys} />);
}

beforeEach(() => {
  cleanup();
  replace.mockClear();
  window.location.hash = "";
});

describe("FeaturesLegacyHashRedirect", () => {
  it("sends #<section>-<item> to the category page, keeping the item anchor", () => {
    visit("#cards-register");
    expect(replace).toHaveBeenCalledWith("/guide/features/cards#cards-register");
  });

  it("sends #<section> to the category page", () => {
    visit("#gacha");
    expect(replace).toHaveBeenCalledWith("/guide/features/gacha#gacha");
  });

  it("leaves other fragments and an empty hash alone", () => {
    visit("#unknown-thing");
    visit("");
    expect(replace).not.toHaveBeenCalled();
  });

  it("renders nothing", () => {
    window.location.hash = "#packs";
    const { container } = render(<FeaturesLegacyHashRedirect sectionKeys={keys} />);
    expect(container).toBeEmptyDOMElement();
  });
});
