import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ComponentProps } from "react";

import { MaintenanceStatusContext } from "@/components/MaintenanceStatusProvider";
import UnownedDisplaySettings from "@/components/UnownedDisplaySettings";
import jaMessages from "../../../messages/ja.json";

const mocks = vi.hoisted(() => ({ postTradeJson: vi.fn() }));
vi.mock("@/lib/trade-client", () => ({ postTradeJson: mocks.postTradeJson }));

const m = jaMessages.cardVisibilitySettings;

function renderSettings(
  props: Partial<ComponentProps<typeof UnownedDisplaySettings>> = {},
  mode: "off" | "read-only" = "off",
) {
  return render(
    <NextIntlClientProvider locale="ja" messages={jaMessages}>
      <MaintenanceStatusContext.Provider value={{ mode }}>
        <UnownedDisplaySettings
          streamerId="streamer-1"
          initialCollection="number"
          initialDescription
          initialTrade="number"
          initialOffer="number"
          showExchange
          {...props}
        />
      </MaintenanceStatusContext.Provider>
    </NextIntlClientProvider>,
  );
}
const row = (screenName: keyof typeof m.screens) =>
  screen.getByRole("combobox", { name: m.screens[screenName] });
const choose = (screenName: keyof typeof m.screens, value: string) =>
  fireEvent.change(row(screenName), { target: { value } });
const saveButton = (screenName: keyof typeof m.screens) =>
  screen.getByRole("button", { name: `${m.screens[screenName]}の見せ方を保存` });

describe("UnownedDisplaySettings", () => {
  beforeEach(() => {
    mocks.postTradeJson.mockReset().mockResolvedValue({ ok: true, data: { success: true } });
  });

  it("saves each screen to its own endpoint, only after the save button is pressed", async () => {
    renderSettings();
    choose("trade", "image_only");
    expect(mocks.postTradeJson).not.toHaveBeenCalled();
    fireEvent.click(saveButton("trade"));
    await screen.findByText(m.saved);
    expect(mocks.postTradeJson).toHaveBeenLastCalledWith("/api/trades/unowned-display", {
      display: "image_only",
    });

    choose("offer", "text");
    fireEvent.click(saveButton("offer"));
    await vi.waitFor(() =>
      expect(mocks.postTradeJson).toHaveBeenLastCalledWith(
        "/api/trades/direct-offers/streamer-settings",
        { cardDisplay: "text" },
      ),
    );
  });

  it("hiding the collection also turns the description off", async () => {
    renderSettings();
    const description = screen.getByRole("checkbox", { name: m.showDescription });
    expect(description).toBeChecked();
    choose("collection", "hidden");
    fireEvent.click(saveButton("collection"));
    await screen.findByText(m.saved);
    expect(mocks.postTradeJson).toHaveBeenLastCalledWith("/api/streamer/settings", {
      streamerId: "streamer-1",
      showUnownedCards: false,
      showUnownedCardName: false,
      showUnownedCardImage: false,
      showUnownedCardDescription: false,
    });
    expect(description).not.toBeChecked();
    expect(description).toBeDisabled();
  });

  it("warns when another screen reveals what the collection hides", () => {
    renderSettings({ initialCollection: "text", initialTrade: "image", initialOffer: "text" });
    expect(screen.getAllByText(m.exposed.image)).toHaveLength(1);
    choose("trade", "text");
    expect(screen.queryByText(m.exposed.image)).toBeNull();
  });

  it("does not offer to hide cards entirely in direct offers", () => {
    renderSettings();
    expect([...row("offer").querySelectorAll("option")].map((o) => o.value)).toEqual([
      "number",
      "text",
      "image",
    ]);
  });

  it("keeps the unsaved choice and shows an error when saving fails", async () => {
    mocks.postTradeJson.mockResolvedValue({ ok: false });
    renderSettings();
    choose("trade", "image");
    fireEvent.click(saveButton("trade"));
    expect(await screen.findByRole("alert")).toHaveTextContent(m.errors.saveFailed);
    expect(saveButton("trade")).toBeInTheDocument();
  });

  it("omits rows whose settings could not be read, and disables everything in maintenance", () => {
    renderSettings({ initialTrade: null, initialOffer: null, showExchange: false }, "read-only");
    expect(screen.getAllByRole("combobox")).toEqual([row("collection")]);
    expect(row("collection")).toBeDisabled();
    expect(screen.queryByText(m.screens.exchange)).toBeNull();
    expect(screen.getByText(jaMessages.maintenance.writeDisabled)).toBeInTheDocument();
  });
});
