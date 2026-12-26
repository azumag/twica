import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  authorizeTradeWrite: vi.fn(),
  canUseStreamerFeatures: vi.fn(),
  saveTradeUnownedDisplay: vi.fn(),
}));
vi.mock("@/lib/db/client", () => ({ getDb: vi.fn() }));
vi.mock("@/lib/session", () => ({
  getSession: vi.fn(),
  canUseStreamerFeatures: mocks.canUseStreamerFeatures,
}));
vi.mock("@/lib/trade-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/trade-api")>()),
  authorizeTradeWrite: mocks.authorizeTradeWrite,
}));
vi.mock("@/lib/trade-unowned-display", () => ({
  saveTradeUnownedDisplay: mocks.saveTradeUnownedDisplay,
}));

import { POST } from "@/app/api/trades/unowned-display/route";

const post = (body: unknown) =>
  POST(
    new NextRequest("http://localhost/api/trades/unowned-display", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

describe("POST /api/trades/unowned-display", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authorizeTradeWrite.mockResolvedValue({ ok: true, session: { twitchUserId: "me" } });
    mocks.canUseStreamerFeatures.mockReturnValue(true);
    mocks.saveTradeUnownedDisplay.mockResolvedValue(true);
  });

  it("saves for the session's own channel and ignores ids in the body", async () => {
    const response = await post({ display: "image_only", twitchUserId: "other", streamerId: "x" });
    expect(response.status).toBe(200);
    expect(mocks.saveTradeUnownedDisplay).toHaveBeenCalledWith("me", "image_only");
  });

  it("rejects unknown values and users without streamer features", async () => {
    expect((await post({ display: "all" })).status).toBe(400);
    expect((await post({})).status).toBe(400);
    mocks.canUseStreamerFeatures.mockReturnValue(false);
    expect((await post({ display: "image" })).status).toBe(401);
    expect(mocks.saveTradeUnownedDisplay).not.toHaveBeenCalled();
  });
});
