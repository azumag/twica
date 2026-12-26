import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  canUseStreamerFeatures: vi.fn(),
  validateCSRFToken: vi.fn(),
  checkRateLimit: vi.fn(),
  recordApiError: vi.fn(),
  createDirectOffer: vi.fn(),
  acceptDirectOffer: vi.fn(),
  declineDirectOffer: vi.fn(),
  cancelDirectOffer: vi.fn(),
  saveDirectOfferShowName: vi.fn(),
  saveDirectOfferStreamerSettings: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ getDb: vi.fn() }));
vi.mock("@/lib/session", () => ({
  getSession: mocks.getSession,
  canUseStreamerFeatures: mocks.canUseStreamerFeatures,
}));
vi.mock("@/lib/csrf", () => ({ validateCSRFToken: mocks.validateCSRFToken }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: mocks.checkRateLimit,
  getRateLimitIdentifier: vi.fn().mockResolvedValue("user:viewer-1"),
  rateLimits: { tradeWrite: {}, tradeRead: {} },
}));
vi.mock("@/lib/request-validation", () => ({ validateContentType: () => null }));
vi.mock("@/lib/error-handler", () => ({ recordApiError: mocks.recordApiError }));
vi.mock("@/lib/trade-direct-offers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/trade-direct-offers")>()),
  createDirectOffer: mocks.createDirectOffer,
  acceptDirectOffer: mocks.acceptDirectOffer,
  declineDirectOffer: mocks.declineDirectOffer,
  cancelDirectOffer: mocks.cancelDirectOffer,
  saveDirectOfferShowName: mocks.saveDirectOfferShowName,
  saveDirectOfferStreamerSettings: mocks.saveDirectOfferStreamerSettings,
}));

import { POST as create } from "@/app/api/trades/direct-offers/route";
import { POST as accept } from "@/app/api/trades/direct-offers/[id]/accept/route";
import { POST as cancel } from "@/app/api/trades/direct-offers/[id]/cancel/route";
import { POST as decline } from "@/app/api/trades/direct-offers/[id]/decline/route";
import { POST as saveName } from "@/app/api/trades/direct-offers/settings/route";
import { POST as saveStreamer } from "@/app/api/trades/direct-offers/streamer-settings/route";

const id = (n: number) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const post = (body: unknown) =>
  new NextRequest("http://localhost/api/trades/direct-offers", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const withId = (value: string) => ({ params: Promise.resolve({ id: value }) });
const CREATE_BODY = {
  holderRef: "sealed",
  wantedCardId: id(1),
  choiceCardIds: [id(2), id(3)],
  requestId: id(4),
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ twitchUserId: "viewer-1" });
  mocks.canUseStreamerFeatures.mockReturnValue(true);
  mocks.validateCSRFToken.mockResolvedValue({ valid: true });
  mocks.checkRateLimit.mockResolvedValue({ success: true, limit: 10, remaining: 9, reset: 0 });
  for (const fn of [
    mocks.createDirectOffer,
    mocks.acceptDirectOffer,
    mocks.declineDirectOffer,
    mocks.cancelDirectOffer,
  ]) {
    fn.mockResolvedValue({ ok: true, offerId: id(9) });
  }
  mocks.saveDirectOfferShowName.mockResolvedValue(true);
  mocks.saveDirectOfferStreamerSettings.mockResolvedValue(true);
});

describe("/api/trades/direct-offers", () => {
  it("すべてのルートが未ログインを拒否し、何も書かない", async () => {
    mocks.getSession.mockResolvedValue(null);
    const responses = await Promise.all([
      create(post(CREATE_BODY)),
      accept(post({ position: 1, requestId: id(4) }), withId(id(9))),
      decline(post({}), withId(id(9))),
      cancel(post({}), withId(id(9))),
      saveName(post({ showName: true })),
      saveStreamer(post({ enabled: true, cardDisplay: "image", namesAllowed: true })),
    ]);
    expect(responses.map((response) => response.status)).toEqual([401, 401, 401, 401, 401, 401]);
    expect(mocks.createDirectOffer).not.toHaveBeenCalled();
    expect(mocks.saveDirectOfferStreamerSettings).not.toHaveBeenCalled();
  });

  it("作成: 送り手はセッションから決め、body の値は使わない", async () => {
    const response = await create(post({ ...CREATE_BODY, twitchUserId: "someone-else" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, id: id(9) });
    expect(mocks.createDirectOffer).toHaveBeenCalledWith({ twitchUserId: "viewer-1", ...CREATE_BODY });
  });

  it.each([
    ["候補なし", { choiceCardIds: [] }],
    ["候補が6種", { choiceCardIds: [1, 2, 3, 4, 5, 6].map(id) }],
    ["候補が重複", { choiceCardIds: [id(2), id(2)] }],
    ["候補が UUID でない", { choiceCardIds: ["x"] }],
    ["相手の参照なし", { holderRef: undefined }],
    ["冪等キーなし", { requestId: undefined }],
  ])("作成: %s は 400", async (_label, override) => {
    expect((await create(post({ ...CREATE_BODY, ...override }))).status).toBe(400);
    expect(mocks.createDirectOffer).not.toHaveBeenCalled();
  });

  it.each([
    ["DIRECT_OFFER_DISABLED", 403],
    ["DIRECT_OFFER_NOT_READY", 503],
    ["DIRECT_OFFER_ALREADY_SENT", 409],
  ])("業務エラー %s を %i で返す", async (code, status) => {
    mocks.createDirectOffer.mockResolvedValue({ ok: false, code });
    const response = await create(post(CREATE_BODY));
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ code });
  });

  it("応諾・辞退・取消は、セッションの本人と対象の id を渡す", async () => {
    expect((await accept(post({ position: 2, requestId: id(4) }), withId(id(9)))).status).toBe(200);
    expect(mocks.acceptDirectOffer).toHaveBeenCalledWith({
      twitchUserId: "viewer-1",
      offerId: id(9),
      position: 2,
      requestId: id(4),
    });
    await decline(post({}), withId(id(9)));
    await cancel(post({}), withId(id(9)));
    const target = { twitchUserId: "viewer-1", offerId: id(9) };
    expect(mocks.declineDirectOffer).toHaveBeenCalledWith(target);
    expect(mocks.cancelDirectOffer).toHaveBeenCalledWith(target);

    expect((await accept(post({ position: 6, requestId: id(4) }), withId(id(9)))).status).toBe(400);
    expect((await decline(post({}), withId("nope"))).status).toBe(400);
  });

  it("名前の表示: boolean だけを受け付ける", async () => {
    expect((await saveName(post({ showName: "true" }))).status).toBe(400);
    expect((await saveName(post({ showName: true }))).status).toBe(200);
    expect(mocks.saveDirectOfferShowName).toHaveBeenCalledWith("viewer-1", true);
  });

  it("配信者設定: 配信者機能を使えない人と、未知の見せ方を拒否する", async () => {
    const body = { enabled: true, cardDisplay: "text", namesAllowed: false };
    expect((await saveStreamer(post({ ...body, cardDisplay: "all" }))).status).toBe(400);
    mocks.canUseStreamerFeatures.mockReturnValueOnce(false);
    expect((await saveStreamer(post(body))).status).toBe(401);
    expect(mocks.saveDirectOfferStreamerSettings).not.toHaveBeenCalled();
    expect((await saveStreamer(post(body))).status).toBe(200);
    expect(mocks.saveDirectOfferStreamerSettings).toHaveBeenCalledWith("viewer-1", body);
    // 送った項目だけを渡す。何も無い body は拒否する。
    expect((await saveStreamer(post({ cardDisplay: "text" }))).status).toBe(200);
    expect(mocks.saveDirectOfferStreamerSettings).toHaveBeenLastCalledWith("viewer-1", {
      cardDisplay: "text",
    });
    expect((await saveStreamer(post({}))).status).toBe(400);
  });
});
