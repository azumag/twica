import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
const workflow = readFileSync(
  join(repositoryRoot, ".github/workflows/notify-discord-on-push.yml"),
  "utf8"
);

// The notification text is rendered by an inline Python heredoc inside the
// workflow. These tests execute that exact snippet, so the shipped wording and
// fallbacks are covered instead of being re-implemented in the test.
function extractPythonSnippet(
  source: string,
  pattern: RegExp,
  contractName: string
): string {
  const match = source.match(pattern);
  if (!match) {
    throw new Error(
      `Failed to locate the ${contractName} snippet in notify-discord-on-push.yml`
    );
  }
  return match[1];
}

function notificationSnippet(source: string): string {
  return extractPythonSnippet(
    source,
    /content=\$\(python3 - <<'PY'\n([\s\S]*?)\n\s+PY\n\s+\)/,
    "Discord notification"
  );
}

// The push-job resolver is also embedded in the workflow. Execute the exact
// snippet below so metadata normalization and direct-push skipping are covered
// by behavior tests rather than only by source-string assertions.
function mergePrResolverSnippet(source: string): string {
  return extractPythonSnippet(
    source,
    /^          python3 - <<'PY'\n([\s\S]*?)\n\s+PY\n/m,
    "merged pull request resolver"
  );
}

const pythonRunner = [
  "import sys, textwrap, time",
  // The production snippet intentionally waits five seconds between GitHub API
  // retries. Tests patch only the sleep primitive to a no-op so the retry loop
  // itself can still be behaviorally tested without slowing CI.
  "time.sleep = lambda seconds: None",
  "source = sys.stdin.read()",
  // The snippet is indented inside the workflow YAML block scalar; dedenting
  // restores the exact source that GitHub Actions executes.
  'exec(compile(textwrap.dedent(source), "discord-notify", "exec"), {"__name__": "__main__"})',
].join("\n");

// `spawnSync` (instead of `execFileSync`) keeps the snippet's stderr out of the
// CI log unless the snippet fails. The step's `::warning::` output is a GitHub
// Actions workflow command, so echoing it from a passing test would add a
// misleading CI annotation.
function runPythonSnippet(
  snippet: string,
  env: Record<string, string>,
  contractName: string
): {
  stdout: string;
  stderr: string;
} {
  const result = spawnSync("python3", ["-c", pythonRunner], {
    cwd: repositoryRoot,
    encoding: "utf8",
    input: snippet,
    env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${contractName} snippet exited with status ${result.status}: ${result.stderr}`
    );
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

function runNotification(env: Record<string, string>): {
  stdout: string;
  stderr: string;
} {
  return runPythonSnippet(
    notificationSnippet(workflow),
    env,
    "Discord notification"
  );
}

function renderNotification(env: Record<string, string>): string {
  return runNotification(env).stdout;
}

// Discord measures message content in UTF-16 code units, mirroring
// release_summary.utf16_length.
function utf16Length(value: string): number {
  return Buffer.byteLength(value, "utf16le") / 2;
}

const notifyEnv = {
  REPOSITORY_NAME: "twica",
  PR_TITLE: "fix(trade): トレード一覧の更新失敗通知を改善する",
  PR_BODY: "## 概要\n\n実装の説明",
  PR_URL: "https://github.com/azumag/twica/pull/1801",
  PR_AUTHOR: "azumag",
  HEAD_REF: "agent/trade-refresh",
  HEAD_REPOSITORY: "azumag/twica",
  GITHUB_REPOSITORY: "azumag/twica",
};

describe("Discord merge notification target wording", () => {
  it("reads the target branch from the trusted push ref", () => {
    // Removing or re-pointing this env entry would silently disable the
    // promotion-only failure marker below, so pin the trusted source here.
    // In the post-merge `push` context github.ref_name is generated from the
    // branch that received the merge and cannot be influenced by PR head data.
    expect(workflow).toContain("BASE_REF: ${{ github.ref_name }}");
    expect(workflow).toContain("on:\n  push:\n    branches: [main, preview]");
    expect(workflow).not.toContain("pull_request:");
  });

  it("notifies a preview merge with the preview wording and the PR title", () => {
    const { stdout: content, stderr } = runNotification({
      ...notifyEnv,
      BASE_REF: "preview",
    });

    expect(content).toContain("🧪 **twica (preview) が更新されました**");
    expect(content).toContain(`\`${notifyEnv.HEAD_REF}\` → preview`);
    expect(content).toContain(notifyEnv.PR_TITLE);
    // A feature PR body without the release section must not leak into the
    // notification; the sanitized PR title is the agreed preview content source.
    expect(content).not.toContain("実装の説明");
    expect(content).toContain("🔗 [更新内容を見る]");
    expect(content).not.toContain("→ main");
    // A preview merge is not a promotion, so the promotion-only warning and the
    // post-delivery job failure must not trigger for it.
    expect(stderr).not.toContain("::warning::");
  });

  it("uses a preview PR body that carries the release summary section", () => {
    // The shared extraction path is deliberately kept for preview merges: a body
    // with the promotion heading is used verbatim instead of the title, and that
    // conditional behavior is pinned here so the docs and code stay aligned.
    const { stdout: content } = runNotification({
      ...notifyEnv,
      BASE_REF: "preview",
      PR_BODY: "## このリリースで変わること\n\n本文の要約\n",
    });

    expect(content).toContain("🧪 **twica (preview) が更新されました**");
    expect(content).toContain("本文の要約");
    expect(content).not.toContain(notifyEnv.PR_TITLE);
  });

  it("keeps the preview wording when the base ref is not main", () => {
    // Production wording requires an explicit `main` base, so a missing env entry
    // or a future extra trigger branch can never announce an unreleased deploy as
    // a shipped release.
    for (const baseRef of ["", "staging"]) {
      const content = renderNotification({ ...notifyEnv, BASE_REF: baseRef });

      expect(content).toContain("🧪 **twica (preview) が更新されました**");
      expect(content).toContain("→ preview");
      expect(content).not.toContain("→ main");
    }
  });

  it("keeps the production wording for a preview -> main promotion", () => {
    const content = renderNotification({
      ...notifyEnv,
      BASE_REF: "main",
      HEAD_REF: "preview",
      PR_BODY: "## このリリースで変わること\n\n利用者向けの説明\n",
    });

    expect(content).toContain("🚀 **twica が更新されました**");
    expect(content).toContain("利用者向けの説明");
    expect(content).toContain("`preview` → main");
    expect(content).toContain("🔗 [リリース内容を見る]");
    expect(content).not.toContain("(preview)");
  });

  it("falls back to the sanitized title for a direct main merge", () => {
    const { stdout: content, stderr } = runNotification({
      ...notifyEnv,
      BASE_REF: "main",
    });

    expect(content).toContain("🚀 **twica が更新されました**");
    expect(content).toContain(notifyEnv.PR_TITLE);
    expect(content).toContain("→ main");
    // Only the canonical preview -> main promotion may warn/fail on a missing
    // summary, so a direct main merge must stay a silent title fallback.
    expect(stderr).not.toContain("::warning::");
  });

  it("does not use a fork PR body for preview merges", () => {
    const content = renderNotification({
      ...notifyEnv,
      BASE_REF: "preview",
      HEAD_REPOSITORY: "someone/twica",
      PR_BODY: "## 概要\n\nfork からの本文",
    });

    expect(content).toContain(notifyEnv.PR_TITLE);
    expect(content).not.toContain("fork からの本文");
  });

  it("keeps the promotion-only failure marker for a promotion with no summary", () => {
    // The promotion contract must survive the preview-scope change: a
    // preview -> main promotion without a release summary still has to fall back
    // to the title and record PROMOTION_SUMMARY_MISSING for the post-delivery fail.
    const workDir = mkdtempSync(join(tmpdir(), "discord-notify-"));
    const envFile = join(workDir, "github_env");
    try {
      writeFileSync(envFile, "");
      const { stdout: content, stderr } = runNotification({
        ...notifyEnv,
        BASE_REF: "main",
        HEAD_REF: "preview",
        PR_BODY: "<!-- 要約なし -->",
        GITHUB_ENV: envFile,
      });

      expect(stderr).toContain("::warning::Promotion PR summary missing");
      expect(content).toContain(notifyEnv.PR_TITLE);
      expect(readFileSync(envFile, "utf8")).toContain(
        "PROMOTION_SUMMARY_MISSING=true"
      );
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("keeps preview notifications inside Discord's 2000 UTF-16 unit limit", () => {
    // GitHub caps PR titles far below the Discord limit, so this exercises the
    // shared trimming fail-safe rather than a reachable production input.
    const content = renderNotification({
      ...notifyEnv,
      BASE_REF: "preview",
      PR_TITLE: "あ".repeat(3000),
    });

    expect(utf16Length(content)).toBeLessThanOrEqual(2000);
    expect(content).toContain("🧪 **twica (preview) が更新されました**");
    expect(content).toContain("…");
  });
});

type MergedPrResolverResult = {
  stdout: string;
  stderr: string;
  output: string;
  env: Record<string, string>;
};

function parseGithubEnvFile(source: string): Record<string, string> {
  // The workflow writes untrusted multiline PR metadata in GitHub's heredoc
  // env-file format. Parse the delimiter framing here rather than assuming that
  // a single-line value is enough, because PR bodies are the primary input.
  const entries: Record<string, string> = {};
  const lines = source.split("\n");
  let index = 0;
  while (index < lines.length) {
    const match = lines[index].match(/^([A-Z0-9_]+)<<(.+)$/);
    if (!match) {
      index += 1;
      continue;
    }

    const [, name, delimiter] = match;
    const valueLines: string[] = [];
    index += 1;
    while (index < lines.length && lines[index] !== delimiter) {
      valueLines.push(lines[index]);
      index += 1;
    }
    entries[name] = valueLines.join("\n");
    index += 1;
  }
  return entries;
}

function runMergePrResolver(pulls: unknown[]): MergedPrResolverResult {
  const workDir = mkdtempSync(join(tmpdir(), "discord-merge-pr-resolver-"));
  try {
    const pullsFile = join(workDir, "pulls.json");
    const outputFile = join(workDir, "github_output");
    const envFile = join(workDir, "github_env");
    writeFileSync(pullsFile, JSON.stringify(pulls));
    writeFileSync(outputFile, "");
    writeFileSync(envFile, "");

    const { stdout, stderr } = runPythonSnippet(
      mergePrResolverSnippet(workflow),
      {
        PULLS_FILE: pullsFile,
        GITHUB_OUTPUT: outputFile,
        GITHUB_ENV: envFile,
        GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567",
        BASE_REF: "preview",
      },
      "merged pull request resolver"
    );

    return {
      stdout,
      stderr,
      output: readFileSync(outputFile, "utf8"),
      env: parseGithubEnvFile(readFileSync(envFile, "utf8")),
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

describe("merged pull request resolution for push notifications", () => {
  const basePullRequest = {
    title: "feat(release): preview 通知を追加する",
    body: "## このリリースで変わること\n\n利用者向けの説明\n2行目",
    html_url: "https://github.com/azumag/twica/pull/2139",
    user: { login: "azumag" },
    head: {
      ref: "feature/notify-preview",
      repo: { full_name: "azumag/twica" },
    },
    base: { ref: "preview" },
    merged_at: "2026-12-05T00:00:00Z",
    merge_commit_sha: "0123456789abcdef0123456789abcdef01234567",
  };

  it("maps merged PR metadata into notification env without flattening the body", () => {
    const result = runMergePrResolver([basePullRequest]);

    expect(result.output).toBe("skip=false\n");
    expect(result.env).toMatchObject({
      PR_TITLE: basePullRequest.title,
      PR_BODY: basePullRequest.body,
      PR_URL: basePullRequest.html_url,
      PR_AUTHOR: "azumag",
      HEAD_REF: "feature/notify-preview",
      HEAD_REPOSITORY: "azumag/twica",
    });
  });

  it("skips cleanly when no associated PR is merged", () => {
    const openPullRequest = { ...basePullRequest, merged_at: null };
    const result = runMergePrResolver([openPullRequest]);

    expect(result.output).toBe("skip=true\n");
    expect(result.env).toEqual({});
    expect(result.stdout).toContain("Discord notification skipped");
  });

  it("uses the most recently merged PR when GitHub returns multiple records", () => {
    const older = {
      ...basePullRequest,
      title: "older merged PR",
      merged_at: "2026-12-04T00:00:00Z",
    };
    const newer = {
      ...basePullRequest,
      title: "newer merged PR",
      merged_at: "2026-12-05T01:00:00Z",
    };

    const result = runMergePrResolver([older, newer]);

    expect(result.output).toBe("skip=false\n");
    expect(result.env.PR_TITLE).toBe("newer merged PR");
  });

  it("ignores a merged PR when the pushed SHA is only an inner PR commit", () => {
    const innerCommitPullRequest = {
      ...basePullRequest,
      merge_commit_sha: "ffffffffffffffffffffffffffffffffffffffff",
    };

    const result = runMergePrResolver([innerCommitPullRequest]);

    expect(result.output).toBe("skip=true\n");
    expect(result.env).toEqual({});
  });

  it("ignores a merged PR whose base branch does not match the pushed branch", () => {
    // The same SHA can be associated with a PR aimed at another branch after
    // cherry-picks or history repair. Such a PR must not be announced as a merge
    // into the branch that actually received this push.
    const wrongBasePullRequest = {
      ...basePullRequest,
      base: { ref: "main" },
    };

    const result = runMergePrResolver([wrongBasePullRequest]);

    expect(result.output).toBe("skip=true\n");
    expect(result.env).toEqual({});
  });

  it("uses a warning instead of a notice when no PR is found on main", () => {
    const workDir = mkdtempSync(join(tmpdir(), "discord-merge-pr-resolver-"));
    try {
      const pullsFile = join(workDir, "pulls.json");
      const outputFile = join(workDir, "github_output");
      const envFile = join(workDir, "github_env");
      writeFileSync(pullsFile, JSON.stringify([]));
      writeFileSync(outputFile, "");
      writeFileSync(envFile, "");

      const { stdout } = runPythonSnippet(
        mergePrResolverSnippet(workflow),
        {
          PULLS_FILE: pullsFile,
          GITHUB_OUTPUT: outputFile,
          GITHUB_ENV: envFile,
          GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567",
          BASE_REF: "main",
        },
        "merged pull request resolver"
      );

      expect(readFileSync(outputFile, "utf8")).toBe("skip=true\n");
      expect(stdout).toContain("::warning::No merged pull request");
      expect(stdout).not.toContain("::notice::No merged pull request");
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("retries the live API lookup and uses a PR that appears on a later attempt", () => {
    const workDir = mkdtempSync(join(tmpdir(), "discord-merge-pr-retry-"));
    try {
      const binDir = join(workDir, "bin");
      const pullsFile = join(workDir, "pulls.json");
      const countFile = join(workDir, "gh-count");
      const outputFile = join(workDir, "github_output");
      const envFile = join(workDir, "github_env");
      mkdirSync(binDir);
      writeFileSync(pullsFile, JSON.stringify([basePullRequest]));
      writeFileSync(outputFile, "");
      writeFileSync(envFile, "");
      // The embedded production snippet calls `gh api` as fixed argv. Put this
      // fake first on PATH: the first response is empty (the eventual-consistency
      // window), and the second response contains the merged PR association.
      writeFileSync(
        join(binDir, "gh"),
        [
          "#!/bin/sh",
          'count=0',
          'if [ -f "$MERGE_PR_COUNT_FILE" ]; then count=$(cat "$MERGE_PR_COUNT_FILE"); fi',
          'count=$((count + 1))',
          'echo "$count" > "$MERGE_PR_COUNT_FILE"',
          'if [ "$count" -eq 1 ]; then',
          '  printf "[]\n"',
          'else',
          '  cat "$FIXTURE_PULLS_FILE"',
          'fi',
          "",
        ].join("\n"),
        { mode: 0o755 }
      );

      const result = runPythonSnippet(
        mergePrResolverSnippet(workflow),
        {
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          FIXTURE_PULLS_FILE: pullsFile,
          MERGE_PR_COUNT_FILE: countFile,
          GITHUB_OUTPUT: outputFile,
          GITHUB_ENV: envFile,
          GITHUB_REPOSITORY: "azumag/twica",
          GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567",
          BASE_REF: "preview",
        },
        "merged pull request resolver"
      );

      expect(readFileSync(countFile, "utf8")).toBe("2\n");
      expect(readFileSync(outputFile, "utf8")).toBe("skip=false\n");
      expect(
        parseGithubEnvFile(readFileSync(envFile, "utf8")).PR_TITLE
      ).toBe(basePullRequest.title);
      expect(result.stderr).toBe("");
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("pins the bounded retry contract for GitHub's eventual consistency window", () => {
    const snippet = mergePrResolverSnippet(workflow);

    expect(snippet).toContain("max_attempts = 3");
    expect(snippet).toContain("retry_interval_seconds = 5");
    expect(snippet).toContain("for attempt in range(max_attempts):");
    expect(snippet).toContain("time.sleep(retry_interval_seconds)");
  });

  it("normalizes a null body and deleted fork repository to safe empty strings", () => {
    const deletedForkPullRequest = {
      ...basePullRequest,
      body: null,
      head: { ref: "deleted-fork-branch", repo: null },
    };

    const result = runMergePrResolver([deletedForkPullRequest]);

    expect(result.output).toBe("skip=false\n");
    expect(result.env.PR_BODY).toBe("");
    expect(result.env.HEAD_REPOSITORY).toBe("");
  });
});
