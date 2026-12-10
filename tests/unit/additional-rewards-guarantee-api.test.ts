/**
 * 追加報酬 API のレアリティ確定枠（guaranteed_rarities / guaranteed_count）の契約テスト。
 *
 * 検証対象:
 *  - POST/PUT: 形・範囲・対象レアリティ（既定4種 + custom_rarities）の検証、保存値、応答
 *  - PUT: 連数だけの更新でも保証が整合する（同じ UPDATE 内の SQL 式）、現在値と同じ孤立レアリティは免除
 *  - デプロイ窓（確定列が未作成 = 42703）: 読み取りは [] / 0 へ縮退、確定ありの保存は 503、確定なしの保存は継続
 *  - CHECK 違反（23514）のうち guarantee_consistent 制約だけ 500 ではなく 409（#2130）
 *
 * DB はキュー式のモック（additional-rewards-api.test.ts と同じ方式）。実DBの CHECK / 列定義は
 * CI の planetscale-migration-postgres と migration の静的テストが担う。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { SQL } from "drizzle-orm";
import { NextRequest } from "next/server";
import { GET, POST, PUT } from "@/app/api/streamer/additional-rewards/route";
import { getSession, canUseStreamerFeatures } from "@/lib/session";
import { checkRateLimit } from "@/lib/rate-limit";
import { validateCSRFToken } from "@/lib/csrf";
import { validateContentType } from "@/lib/request-validation";
import { getDb } from "@/lib/db/client";

vi.mock("@/lib/session");
vi.mock("@/lib/rate-limit");
vi.mock("@/lib/csrf");
vi.mock("@/lib/request-validation");

const REWARD_ID = "44444444-4444-4444-4444-444444444444";

interface DbResponse {
  rows?: Array<Record<string, unknown>>;
  error?: unknown;
}

function primeDb(config: { selects?: DbResponse[]; inserts?: DbResponse[]; updates?: DbResponse[] }) {
  let selectIndex = 0;
  let insertIndex = 0;
  let updateIndex = 0;
  const selectFields: string[][] = [];
  const insertCalls: Array<Record<string, unknown>> = [];
  const updateCalls: Array<Record<string, unknown>> = [];
  const db = {
    select: vi.fn((fields: Record<string, unknown>) => {
      selectFields.push(Object.keys(fields));
      const responses = config.selects ?? [{ rows: [] }];
      const response = responses[Math.min(selectIndex++, responses.length - 1)];
      const resolve = () =>
        response.error
          ? Promise.reject(response.error)
          : Promise.resolve(
              (response.rows ?? []).map((row) =>
                Object.fromEntries(Object.keys(fields).map((key) => [key, row[key] ?? null])),
              ),
            );
      const builder: any = {
        from: vi.fn(() => builder),
        where: vi.fn(() => builder),
        limit: vi.fn(() => builder),
        orderBy: vi.fn(() => builder),
        groupBy: vi.fn(() => builder),
        then: (onFulfilled: any, onRejected: any) => resolve().then(onFulfilled, onRejected),
      };
      return builder;
    }),
    insert: vi.fn(() => {
      const responses = config.inserts ?? [{ rows: [{}] }];
      const response = responses[Math.min(insertIndex++, responses.length - 1)];
      const resolve = () =>
        response.error ? Promise.reject(response.error) : Promise.resolve(response.rows ?? [{}]);
      const builder: any = {
        values: vi.fn((values: Record<string, unknown>) => {
          insertCalls.push({ ...values });
          return builder;
        }),
        returning: vi.fn(() => builder),
        then: (onFulfilled: any, onRejected: any) => resolve().then(onFulfilled, onRejected),
      };
      return builder;
    }),
    update: vi.fn(() => {
      const responses = config.updates ?? [{ rows: [{}] }];
      const response = responses[Math.min(updateIndex++, responses.length - 1)];
      const resolve = () =>
        response.error ? Promise.reject(response.error) : Promise.resolve(response.rows ?? [{}]);
      const builder: any = {
        set: vi.fn((values: Record<string, unknown>) => {
          updateCalls.push({ ...values });
          return builder;
        }),
        where: vi.fn(() => builder),
        returning: vi.fn(() => builder),
        then: (onFulfilled: any, onRejected: any) => resolve().then(onFulfilled, onRejected),
      };
      return builder;
    }),
  };
  vi.mocked(getDb).mockResolvedValue({ db, sql: vi.fn() } as any);
  return { db, selectFields, insertCalls, updateCalls };
}

function request(body: Record<string, unknown>, method: "POST" | "PUT" = "POST") {
  return new NextRequest("http://localhost/api/streamer/additional-rewards", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function streamer(customRarities: string[] = []) {
  return {
    id: "streamer-1",
    channel_point_reward_id: "main-reward",
    card_pack_names: [],
    custom_rarities: customRarities,
  };
}

const currentReward = { id: "additional-1", collection_name: null };

/** PUT が確定枠の現在状態を読む SELECT の応答（draw_count / guaranteed_*）。 */
function guaranteeState(drawCount: number, rarities: string[] = [], count = 0) {
  return { rows: [{ draw_count: drawCount, guaranteed_rarities: rarities, guaranteed_count: count }] };
}

const missingGuaranteeColumn = {
  code: "42703",
  message: 'column "guaranteed_count" of relation "streamer_additional_gacha_rewards" does not exist',
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSession).mockResolvedValue({
    twitchUserId: "streamer-twitch-1",
    twitchUsername: "streamer",
    twitchDisplayName: "Streamer",
    twitchProfileImageUrl: "https://example.com/avatar.png",
    broadcasterType: "affiliate",
    expiresAt: Date.now() + 60_000,
    version: 1,
  });
  vi.mocked(canUseStreamerFeatures).mockReturnValue(true);
  vi.mocked(checkRateLimit).mockResolvedValue({
    success: true,
    limit: 10,
    remaining: 9,
    reset: Date.now() + 60_000,
  });
  vi.mocked(validateCSRFToken).mockResolvedValue({ valid: true });
  vi.mocked(validateContentType).mockReturnValue(null);
});

describe("POST /api/streamer/additional-rewards: レアリティ確定枠", () => {
  const base = { rewardId: REWARD_ID, rewardName: "10連", drawCount: 10 };

  it("確定枠（件数と対象レアリティ）を保存し、応答に guaranteed_* を含める", async () => {
    const { insertCalls } = primeDb({
      selects: [{ rows: [streamer()] }],
      inserts: [{
        rows: [{
          id: "additional-1",
          reward_id: REWARD_ID,
          draw_count: 10,
          guaranteed_rarities: ["epic", "legendary"],
          guaranteed_count: 1,
        }],
      }],
    });

    const response = await POST(request({ ...base, guaranteedCount: 1, guaranteedRarities: [" epic ", "legendary", "epic"] }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(insertCalls[0]).toEqual(
      expect.objectContaining({ guaranteed_count: 1, guaranteed_rarities: ["epic", "legendary"] }),
    );
    expect(body.reward.guaranteed_count).toBe(1);
    expect(body.reward.guaranteed_rarities).toEqual(["epic", "legendary"]);
  });

  it("確定なし（count 0 / 未指定）は確定列を INSERT に含めない（DB 既定値 [] / 0 に任せる）", async () => {
    for (const extra of [{}, { guaranteedCount: 0 }, { guaranteedCount: 0, guaranteedRarities: ["epic"] }]) {
      const { insertCalls } = primeDb({
        selects: [{ rows: [streamer()] }],
        inserts: [{ rows: [{ id: "additional-1", reward_id: REWARD_ID }] }],
      });

      const response = await POST(request({ ...base, ...extra }));
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(insertCalls[0]).not.toHaveProperty("guaranteed_count");
      expect(insertCalls[0]).not.toHaveProperty("guaranteed_rarities");
      // 応答は常に guaranteed_* を持つ（未設定は [] / 0）。
      expect(body.reward.guaranteed_count).toBe(0);
      expect(body.reward.guaranteed_rarities).toEqual([]);
    }
  });

  it.each([
    ["連数を超える件数", { drawCount: 3, guaranteedCount: 4, guaranteedRarities: ["epic"] }],
    ["単発の確定", { drawCount: 1, guaranteedCount: 1, guaranteedRarities: ["epic"] }],
    ["件数なしの対象レアリティ", { guaranteedRarities: ["epic"] }],
    ["対象レアリティなしの確定", { guaranteedCount: 1, guaranteedRarities: [] }],
    ["配列でない対象", { guaranteedCount: 1, guaranteedRarities: "epic" }],
    ["小数の件数", { guaranteedCount: 1.5, guaranteedRarities: ["epic"] }],
  ])("%s は400で、DBへ到達しない", async (_label, extra) => {
    const { db } = primeDb({ selects: [{ rows: [streamer()] }] });

    const response = await POST(request({ ...base, ...extra }));

    expect(response.status).toBe(400);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("既定4種にも custom_rarities にも無いレアリティは400", async () => {
    const { db } = primeDb({ selects: [{ rows: [streamer(["mythic"])] }] });

    const response = await POST(request({ ...base, guaranteedCount: 1, guaranteedRarities: ["epic", "ghost"] }));

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("guaranteedRarities contains an unknown rarity");
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("配信者の custom_rarities にあるレアリティは保存できる", async () => {
    const { insertCalls } = primeDb({
      selects: [{ rows: [streamer(["mythic"])] }],
      inserts: [{ rows: [{ id: "additional-1", reward_id: REWARD_ID }] }],
    });

    const response = await POST(request({ ...base, guaranteedCount: 1, guaranteedRarities: ["mythic"] }));

    expect(response.status).toBe(200);
    expect(insertCalls[0]).toEqual(expect.objectContaining({ guaranteed_rarities: ["mythic"] }));
  });

  it("確定列が未デプロイ（42703）のとき、確定ありの作成は黙って確定を落とさず503を返す", async () => {
    primeDb({
      selects: [{ rows: [streamer()] }],
      inserts: [{ error: missingGuaranteeColumn }],
    });

    const response = await POST(request({ ...base, guaranteedCount: 1, guaranteedRarities: ["epic"] }));

    expect(response.status).toBe(503);
  });
});

describe("PUT /api/streamer/additional-rewards: レアリティ確定枠", () => {
  it("確定枠だけの更新は現在の連数で検証し、件数と対象を保存する", async () => {
    const { updateCalls } = primeDb({
      selects: [{ rows: [streamer()] }, { rows: [currentReward] }, guaranteeState(10)],
      updates: [{
        rows: [{ id: "additional-1", reward_id: REWARD_ID, draw_count: 10, guaranteed_rarities: ["epic"], guaranteed_count: 2 }],
      }],
    });

    const response = await PUT(request({ rewardId: REWARD_ID, guaranteedCount: 2, guaranteedRarities: ["epic"] }, "PUT"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(updateCalls[0]).toEqual(
      expect.objectContaining({ guaranteed_count: 2, guaranteed_rarities: ["epic"] }),
    );
    expect(updateCalls[0]).not.toHaveProperty("draw_count");
    expect(body.reward.guaranteed_count).toBe(2);
    expect(body.reward.guaranteed_rarities).toEqual(["epic"]);
  });

  it("現在の連数（3連）を超える件数は、drawCount を送らなくても400", async () => {
    const { db } = primeDb({
      selects: [{ rows: [streamer()] }, { rows: [currentReward] }, guaranteeState(3)],
    });

    const response = await PUT(request({ rewardId: REWARD_ID, guaranteedCount: 4, guaranteedRarities: ["epic"] }, "PUT"));

    expect(response.status).toBe(400);
    expect(db.update).not.toHaveBeenCalled();
  });

  it("同じリクエストで連数を減らすときは、新しい連数に対して検証する", async () => {
    const { db } = primeDb({
      selects: [{ rows: [streamer()] }, { rows: [currentReward] }, guaranteeState(10)],
    });

    const response = await PUT(
      request({ rewardId: REWARD_ID, drawCount: 2, guaranteedCount: 3, guaranteedRarities: ["epic"] }, "PUT"),
    );

    expect(response.status).toBe(400);
    expect(db.update).not.toHaveBeenCalled();
  });

  it("count 0 を送ると確定を解除（[] / 0）する。対象レアリティは送られても保存しない", async () => {
    const { updateCalls } = primeDb({
      selects: [{ rows: [streamer()] }, { rows: [currentReward] }, guaranteeState(10, ["epic"], 1)],
      updates: [{ rows: [{ id: "additional-1", reward_id: REWARD_ID, guaranteed_rarities: [], guaranteed_count: 0 }] }],
    });

    const response = await PUT(request({ rewardId: REWARD_ID, guaranteedCount: 0, guaranteedRarities: ["epic"] }, "PUT"));

    expect(response.status).toBe(200);
    expect(updateCalls[0]).toEqual(expect.objectContaining({ guaranteed_count: 0, guaranteed_rarities: [] }));
  });

  it("連数だけが変わる更新は、保証を同じ UPDATE 内の SQL 式で整合させる（アプリ側で値を計算して書かない）", async () => {
    const { updateCalls } = primeDb({
      selects: [{ rows: [streamer()] }, { rows: [currentReward] }, guaranteeState(10, ["epic"], 3)],
      updates: [{ rows: [{ id: "additional-1", reward_id: REWARD_ID, draw_count: 2, guaranteed_rarities: ["epic"], guaranteed_count: 2 }] }],
    });

    const response = await PUT(request({ rewardId: REWARD_ID, drawCount: 2 }, "PUT"));

    expect(response.status).toBe(200);
    expect(updateCalls[0]).toEqual(expect.objectContaining({ draw_count: 2 }));
    // lookup と UPDATE の間に別リクエストが保証を変えても CHECK 違反にならないよう、
    // DB が UPDATE 時点の行で評価する SQL 式を渡している。
    expect(updateCalls[0].guaranteed_count).toBeInstanceOf(SQL);
    expect(updateCalls[0].guaranteed_rarities).toBeInstanceOf(SQL);
  });

  it("連数が変わらない更新（現在値と同じ drawCount）は保証の式を付けない", async () => {
    const { updateCalls } = primeDb({
      selects: [{ rows: [streamer()] }, { rows: [currentReward] }, guaranteeState(10, ["epic"], 1)],
      updates: [{ rows: [{ id: "additional-1", reward_id: REWARD_ID, draw_count: 10 }] }],
    });

    await PUT(request({ rewardId: REWARD_ID, drawCount: 10 }, "PUT"));

    // draw_count は現在値と同じなので、保証を切り詰める必要がなく SQL 式を付けない。
    expect(updateCalls[0]).toEqual(expect.objectContaining({ draw_count: 10 }));
    expect(updateCalls[0]).not.toHaveProperty("guaranteed_count");
    expect(updateCalls[0]).not.toHaveProperty("guaranteed_rarities");
  });

  it("パックだけの更新でも、応答には保存済みの確定枠を返す（確定列つき RETURNING）", async () => {
    const { updateCalls } = primeDb({
      selects: [{ rows: [streamer()] }, { rows: [{ id: "additional-1", collection_name: "weapons" }] }, guaranteeState(10, ["epic"], 1)],
      updates: [{
        rows: [{ id: "additional-1", reward_id: REWARD_ID, collection_name: null, guaranteed_rarities: ["epic"], guaranteed_count: 1 }],
      }],
    });

    const response = await PUT(request({ rewardId: REWARD_ID, collectionNames: null }, "PUT"));
    const body = await response.json();

    expect(response.status).toBe(200);
    // 確定枠は書き換えない（SET に含めない）が、応答は DB の現在値を返す。
    expect(updateCalls[0]).not.toHaveProperty("guaranteed_count");
    expect(body.reward.guaranteed_count).toBe(1);
    expect(body.reward.guaranteed_rarities).toEqual(["epic"]);
  });

  it("既定4種にも custom_rarities にも無い新規の対象は400", async () => {
    const { db } = primeDb({
      selects: [{ rows: [streamer(["mythic"])] }, { rows: [currentReward] }, guaranteeState(10)],
    });

    const response = await PUT(request({ rewardId: REWARD_ID, guaranteedCount: 1, guaranteedRarities: ["ghost"] }, "PUT"));

    expect(response.status).toBe(400);
    expect(db.update).not.toHaveBeenCalled();
  });

  it("DB に既にある孤立レアリティ（削除済みカスタム）の再送は免除され、他の編集と一緒に保存できる", async () => {
    const { updateCalls } = primeDb({
      selects: [{ rows: [streamer([])] }, { rows: [currentReward] }, guaranteeState(10, ["ghost"], 1)],
      updates: [{ rows: [{ id: "additional-1", reward_id: REWARD_ID, guaranteed_rarities: ["ghost", "epic"], guaranteed_count: 2 }] }],
    });

    const response = await PUT(
      request({ rewardId: REWARD_ID, guaranteedCount: 2, guaranteedRarities: ["ghost", "epic"] }, "PUT"),
    );

    expect(response.status).toBe(200);
    expect(updateCalls[0]).toEqual(expect.objectContaining({ guaranteed_rarities: ["ghost", "epic"] }));
  });

  it("CHECK 違反（23514: 並行更新で連数と件数が食い違った）は500ではなく409", async () => {
    primeDb({
      selects: [{ rows: [streamer()] }, { rows: [currentReward] }, guaranteeState(10)],
      updates: [{ error: { code: "23514", message: 'new row violates check constraint "streamer_additional_gacha_rewards_guarantee_consistent"' } }],
    });

    const response = await PUT(request({ rewardId: REWARD_ID, guaranteedCount: 2, guaranteedRarities: ["epic"] }, "PUT"));

    expect(response.status).toBe(409);
  });

  it("23514 でも guarantee_consistent 以外の制約違反は409にせず500（#2130）", async () => {
    primeDb({
      selects: [{ rows: [streamer()] }, { rows: [currentReward] }, guaranteeState(10)],
      updates: [{ error: { code: "23514", constraint_name: "streamer_additional_gacha_rewards_rarities_valid", message: "new row violates check constraint" } }],
    });

    const response = await PUT(request({ rewardId: REWARD_ID, guaranteedCount: 2, guaranteedRarities: ["epic"] }, "PUT"));

    expect(response.status).toBe(500);
  });

  it("確定枠の明示更新が CAS 不一致（0行更新）なら409（#2130）", async () => {
    // lookup 後に別リクエストが確定枠を変えた競合。孤立レアリティ免除の
    // すり抜け（古いタブが削除済み名を書き戻す）を CAS で検出する。
    primeDb({
      selects: [{ rows: [streamer()] }, { rows: [currentReward] }, guaranteeState(10, ["epic"], 1)],
      updates: [{ rows: [] }],
    });

    const response = await PUT(request({ rewardId: REWARD_ID, guaranteedCount: 2, guaranteedRarities: ["epic"] }, "PUT"));

    expect(response.status).toBe(409);
  });

  describe("デプロイ窓（確定列が未作成 = 42703）", () => {
    // 確定列つきの読み取りが失敗し、連数だけを読む縮退 SELECT が成功する並び。
    const windowSelects = [
      { rows: [streamer()] },
      { rows: [currentReward] },
      { error: missingGuaranteeColumn },
      { rows: [{ draw_count: 10 }] },
    ];

    it("確定ありの保存は黙って確定を落とさず503", async () => {
      const { db } = primeDb({ selects: windowSelects });

      const response = await PUT(request({ rewardId: REWARD_ID, guaranteedCount: 1, guaranteedRarities: ["epic"] }, "PUT"));

      expect(response.status).toBe(503);
      expect(db.update).not.toHaveBeenCalled();
    });

    it("確定を外す（count 0）保存と、連数だけの更新は確定列を触らずに継続する", async () => {
      for (const body of [{ guaranteedCount: 0 }, { drawCount: 5 }]) {
        const { updateCalls } = primeDb({
          selects: windowSelects,
          updates: [{ rows: [{ id: "additional-1", reward_id: REWARD_ID, draw_count: 5 }] }],
        });

        const response = await PUT(request({ rewardId: REWARD_ID, ...body }, "PUT"));

        expect(response.status).toBe(200);
        for (const call of updateCalls) {
          expect(call).not.toHaveProperty("guaranteed_count");
          expect(call).not.toHaveProperty("guaranteed_rarities");
        }
      }
    });
  });
});

describe("GET /api/streamer/additional-rewards: レアリティ確定枠", () => {
  const rewardRow = {
    id: "additional-1",
    reward_id: REWARD_ID,
    reward_name: "10連",
    draw_count: 10,
    is_raid_limited: false,
    collection_name: null,
    created_at: "2026-11-30T00:00:00.000Z",
  };

  it("保存済みの確定枠を guaranteed_rarities / guaranteed_count として返す（読み取りでは存在検証しない）", async () => {
    primeDb({
      selects: [
        { rows: [{ id: "streamer-1" }] },
        { rows: [{ ...rewardRow, guaranteed_rarities: ["ghost", "epic", "epic", 3], guaranteed_count: 2 }] },
      ],
    });

    const response = await GET(new NextRequest("http://localhost/api/streamer/additional-rewards"));
    const body = await response.json();

    expect(response.status).toBe(200);
    // 孤立した（削除済みカスタムの）名前もそのまま返す。UI が警告表示し、抽選側が通常プールへ縮退する。
    expect(body[0].guaranteed_rarities).toEqual(["ghost", "epic"]);
    expect(body[0].guaranteed_count).toBe(2);
  });

  it("確定列が未デプロイ（42703）なら従来の列で読み直し、guaranteed_* を [] / 0 で補完する", async () => {
    const { selectFields } = primeDb({
      selects: [
        { rows: [{ id: "streamer-1" }] },
        { error: missingGuaranteeColumn },
        { rows: [rewardRow] },
      ],
    });

    const response = await GET(new NextRequest("http://localhost/api/streamer/additional-rewards"));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body[0].guaranteed_rarities).toEqual([]);
    expect(body[0].guaranteed_count).toBe(0);
    expect(selectFields[1]).toContain("guaranteed_count");
    expect(selectFields[2]).not.toContain("guaranteed_count");
  });

  it("確定列 SELECT が列欠落以外（権限エラー等）で失敗したら縮退せず500（#2130）", async () => {
    // 接続断系コードだと withDbRetry がリトライして遅くなるため、
    // リトライ対象外の 42501（権限エラー）で即座に失敗させる。
    primeDb({
      selects: [
        { rows: [{ id: "streamer-1" }] },
        { error: { code: "42501", message: "permission denied for table streamer_additional_gacha_rewards" } },
      ],
    });

    const response = await GET(new NextRequest("http://localhost/api/streamer/additional-rewards"));

    expect(response.status).toBe(500);
  });
});
