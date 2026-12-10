import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

/**
 * トレードハブの「交換所」タブの配信者一覧 (listViewerExchangeShopStreamers)。
 * DB は差し替え、1クエリであること・条件の中身・テーブル未作成時の縮退を確かめる。
 */
const mocks = vi.hoisted(() => ({
  where: vi.fn(),
  orderBy: vi.fn(),
}));

vi.mock("@/lib/db/retry", () => ({ withDbRetry: async (fn: () => Promise<unknown>) => fn() }));
vi.mock("@/lib/db/client", () => ({
  getDb: async () => ({
    db: {
      select: () => ({
        from: () => ({
          where: (condition: unknown) => {
            mocks.where(condition);
            return { orderBy: mocks.orderBy };
          },
        }),
      }),
    },
  }),
}));
vi.mock("@/lib/logger.server", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { listViewerExchangeShopStreamers } from "@/lib/card-exchange/entry";

const ROW = { id: "s-1", twitchDisplayName: "Chan", twitchProfileImageUrl: null };

function pgError(code: string) {
  return Object.assign(new Error(code), { code });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("listViewerExchangeShopStreamers", () => {
  it("reads owned streamers with an enabled rule in one statement", async () => {
    mocks.orderBy.mockResolvedValue([ROW]);

    await expect(listViewerExchangeShopStreamers("viewer-1")).resolves.toEqual([ROW]);

    expect(mocks.where).toHaveBeenCalledTimes(1);
    const query = new PgDialect().sqlToQuery(mocks.where.mock.calls[0][0] as SQL);
    // 所持の条件は閲覧者で絞り、ルールの条件はその配信者の有効なルールに相関させる。
    expect(query.params).toContain("viewer-1");
    expect(query.sql).toContain("collected_user.twitch_user_id");
    expect(query.sql).toContain("EXISTS");
    expect(query.sql).toContain('"card_exchange_rules"."streamer_id" = "streamers"."id"');
    expect(query.sql).toContain('"card_exchange_rules"."enabled" = TRUE');
  });

  it("returns an empty list while the rules table does not exist yet", async () => {
    mocks.orderBy.mockRejectedValue(pgError("42P01"));
    await expect(listViewerExchangeShopStreamers("viewer-1")).resolves.toEqual([]);
  });

  it("does not disguise other failures as having no exchange shop", async () => {
    mocks.orderBy.mockRejectedValue(pgError("08006"));
    await expect(listViewerExchangeShopStreamers("viewer-1")).rejects.toThrow("08006");
  });
});
