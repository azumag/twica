import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, expect, it, vi } from "vitest";
import BotLinkPanel from "@/components/BotLinkPanel";
import jaMessages from "../../../messages/ja.json";

afterEach(() => vi.unstubAllGlobals());

function renderPanel(responses: Record<string, () => Response>) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => responses[init?.method ?? "GET"]());
  vi.stubGlobal("fetch", fetchMock);
  const onConnected = vi.fn();
  render(
    <NextIntlClientProvider locale="ja" messages={jaMessages}>
      <BotLinkPanel disabled={false} onConnected={onConnected} />
    </NextIntlClientProvider>
  );
  return { fetchMock, onConnected };
}

it("コピーできないブラウザでも、発行したリンクを画面に表示する", async () => {
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
  renderPanel({
    GET: () => Response.json({ status: "none" }),
    POST: () => Response.json({ url: "https://app.example/bot-link?token=x" }),
  });
  fireEvent.click(screen.getByRole("button", { name: "連携リンクをコピー" }));
  expect(await screen.findByLabelText("連携リンク")).toHaveValue("https://app.example/bot-link?token=x");
  expect(await screen.findByText("下のリンクをコピーして、別のブラウザで開いてください。")).toBeInTheDocument();
});

it("許可済みのアカウント名を見せ、押したときだけ確定する", async () => {
  const { fetchMock, onConnected } = renderPanel({
    GET: () => Response.json({ status: "ready", account: { id: "bot", name: "Bot" } }),
    PUT: () => Response.json({ success: true }),
  });
  const button = await screen.findByRole("button", { name: "このアカウントにする" });
  expect(screen.getByText("Bot をチャットの送信アカウントにしますか？")).toBeInTheDocument();
  expect(onConnected).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(onConnected).toHaveBeenCalledWith("Bot"));
  expect(fetchMock.mock.calls.at(-1)?.[1]?.body).toBe(JSON.stringify({ accountId: "bot" }));
});
