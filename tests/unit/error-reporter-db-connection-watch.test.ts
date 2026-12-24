import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  processDbConnectionWatch,
  summarizeDbConnectionCounts,
  classifyDbConnectionError,
} from '../../workers/error-reporter/src/index';

// DB接続数監視（processDbConnectionWatch）は、pg_stat_activity の件数集計と
// GitHub Issue の重複抑止（専用ラベル + Issues List API + fail-closed）を検証する。
// postgres.js のモック方式は error-reporter-worker.test.ts と同じ（vi.hoisted +
// vi.mock('postgres') で、postgres() ファクトリが差し替え可能な sql モックを返す）。

const { postgresFactoryMock, setMockSql } = vi.hoisted(() => {
  let currentSql: unknown = null;
  const factory = vi.fn<(...args: unknown[]) => unknown>(() => currentSql);
  return {
    postgresFactoryMock: factory,
    setMockSql: (sql: unknown) => {
      currentSql = sql;
    },
  };
});

vi.mock('postgres', () => ({
  default: postgresFactoryMock,
}));

const mockEnv = {
  HYPERDRIVE_PLANETSCALE: { connectionString: 'postgres://mock:mock@localhost:5432/mock' },
  GITHUB_TOKEN: 'gh-token',
  GITHUB_REPO_OWNER: 'testowner',
  GITHUB_REPO_NAME: 'testrepo',
};

/** fetch モック: Issues List（重複検索）と Issue 作成（POST）をURLで振り分ける。 */
function makeFetchMock(listResponse: { ok: boolean; status?: number; issues?: unknown[] }) {
  const fetchMock = vi.fn(async (url: unknown, init?: { method?: string; body?: string }) => {
    const urlStr = String(url);
    if (init?.method === 'POST') {
      return {
        ok: true,
        status: 201,
        json: async () => ({
          number: 77,
          html_url: 'https://github.com/testowner/testrepo/issues/77',
        }),
        text: async (): Promise<string> => '',
      };
    }
    if (urlStr.includes('issues?labels=')) {
      return {
        ok: listResponse.ok,
        status: listResponse.status ?? 200,
        json: async () => listResponse.issues ?? [],
        text: async (): Promise<string> => 'list api error',
      };
    }
    throw new Error(`unexpected fetch: ${urlStr}`);
  });
  return fetchMock;
}

describe('summarizeDbConnectionCounts', () => {
  it('prod/preview/otherへ正規化し、文字列件数も数える', () => {
    const summary = summarizeDbConnectionCounts([
      { datname: 'prod', backends: 10 },
      { datname: 'preview', backends: '5' },
      { datname: 'pscale_exporter', backends: 1 },
      { datname: null, backends: 2 },
      { datname: 'prod', backends: 'not-a-number' },
    ]);
    expect(summary).toEqual({ total: 18, prod: 10, preview: 5, other: 3 });
  });

  it('空配列は全て0', () => {
    expect(summarizeDbConnectionCounts([])).toEqual({ total: 0, prod: 0, preview: 0, other: 0 });
  });
});

describe('classifyDbConnectionError', () => {
  it('SQLSTATE 53300をtoo_many_connectionsに分類する（Errorオブジェクトでなくても）', () => {
    expect(classifyDbConnectionError({ code: '53300' })).toBe('too_many_connections');
  });

  it('remaining connection slots のメッセージをtoo_many_connectionsに分類する', () => {
    expect(
      classifyDbConnectionError(
        new Error('FATAL: remaining connection slots are reserved for roles with the SUPERUSER attribute')
      )
    ).toBe('too_many_connections');
  });

  it('Hyperdriveのプール取得失敗をpool_acquire_failedに分類する', () => {
    expect(classifyDbConnectionError(new Error('Failed to acquire a connection from the pool'))).toBe(
      'pool_acquire_failed'
    );
  });

  it('接続クローズ系をconnection_closedに分類する', () => {
    expect(classifyDbConnectionError(new Error('write CONNECTION_CLOSED'))).toBe('connection_closed');
    expect(classifyDbConnectionError(new Error('Connection closed by peer'))).toBe('connection_closed');
  });

  it('接続タイムアウト系をconnection_timeoutに分類する', () => {
    expect(classifyDbConnectionError(new Error('connect ETIMEDOUT 10.0.0.1:5432'))).toBe(
      'connection_timeout'
    );
  });

  it('無関係なエラーはnull（起票しない）', () => {
    expect(classifyDbConnectionError(new Error('relation "foo" does not exist'))).toBeNull();
    expect(classifyDbConnectionError({ code: '42P01' })).toBeNull();
    expect(classifyDbConnectionError(undefined)).toBeNull();
  });
});

describe('processDbConnectionWatch', () => {
  let fetchMock: ReturnType<typeof makeFetchMock>;
  let mockSql: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSql = vi.fn();
    setMockSql(mockSql);
    postgresFactoryMock.mockClear();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function stubFetch(listResponse: { ok: boolean; status?: number; issues?: unknown[] }) {
    fetchMock = makeFetchMock(listResponse);
    global.fetch = fetchMock as unknown as typeof global.fetch;
  }

  it('閾値未満ならIssue検索も起票もしない', async () => {
    mockSql.mockResolvedValue([
      { datname: 'prod', backends: 6 },
      { datname: 'preview', backends: 5 },
    ]);
    stubFetch({ ok: true, issues: [] });

    await processDbConnectionWatch(mockEnv);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('閾値以上なら許可リスト形式の本文でIssueを作成する（生のdatname名・ロール名・IPを含めない）', async () => {
    mockSql.mockResolvedValue([
      { datname: 'prod', backends: 10 },
      { datname: 'preview', backends: 5 },
      { datname: 'pscale_exporter', backends: 3 },
    ]);
    stubFetch({ ok: true, issues: [] });

    await processDbConnectionWatch(mockEnv);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const createInit = fetchMock.mock.calls[1]?.[1] as { body?: string } | undefined;
    const payload = JSON.parse(createInit?.body ?? '{}') as {
      title: string;
      body: string;
      labels: string[];
    };
    expect(payload.labels).toContain('db-connection-exhaustion');
    expect(payload.body).toContain('prod 10 本');
    expect(payload.body).toContain('preview 5 本');
    expect(payload.body).toContain('その他 3 本');
    expect(payload.body).not.toContain('pscale_exporter');
    expect(payload.body).not.toContain('pscale_api');
  });

  it('Open Issueが既にある場合は再起票しない', async () => {
    mockSql.mockResolvedValue([{ datname: 'prod', backends: 19 }]);
    stubFetch({
      ok: true,
      issues: [{ number: 9, html_url: 'https://github.com/testowner/testrepo/issues/9' }],
    });

    await processDbConnectionWatch(mockEnv);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('Issue検索APIが失敗したらfail-closedで起票せず例外を伝播させる（重複量産の防止）', async () => {
    mockSql.mockResolvedValue([{ datname: 'prod', backends: 19 }]);
    stubFetch({ ok: false, status: 500 });

    await expect(processDbConnectionWatch(mockEnv)).rejects.toThrow('GitHub Issues List API error');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('クエリが53300で失敗したら件数不明でも種別つきで起票する', async () => {
    mockSql.mockRejectedValue(Object.assign(new Error('too many connections'), { code: '53300' }));
    stubFetch({ ok: true, issues: [] });

    await processDbConnectionWatch(mockEnv);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const createInit = fetchMock.mock.calls[1]?.[1] as { body?: string } | undefined;
    const payload = JSON.parse(createInit?.body ?? '{}') as { title: string; body: string };
    expect(payload.body).toContain('too_many_connections');
    expect(payload.body).not.toContain('too many connections');
  });

  it('接続枯渇系でないクエリ失敗では起票しない', async () => {
    mockSql.mockRejectedValue(new Error('relation "pg_stat_activity" does not exist'));
    stubFetch({ ok: true, issues: [] });

    await processDbConnectionWatch(mockEnv);

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
