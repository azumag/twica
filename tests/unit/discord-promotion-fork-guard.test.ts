import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const validationWorkflow = readFileSync(
  join(process.cwd(), ".github/workflows/notify-discord-main-merge.yml"),
  "utf8"
);
const notificationWorkflow = readFileSync(
  join(process.cwd(), ".github/workflows/notify-discord-on-push.yml"),
  "utf8"
);

function validationCondition(source: string): string {
  const match = source.match(
    /validate-promotion-summary:\n\s+if: >-\n([\s\S]*?)\n\s+runs-on:/
  );
  return match?.[1] ?? "";
}

function pullRequestTypes(source: string): string[] {
  const match = source.match(/^  pull_request:\n\s+types: \[([^\]]+)\]/m);
  return (
    match?.[1]
      ?.split(",")
      .map((type) => type.trim())
      .filter(Boolean) ?? []
  );
}

function missingSummaryBranches(source: string): {
  promotion: string;
  nonPromotion: string;
} {
  const match = source.match(
    /if is_promotion:\n([\s\S]*?)\n\s+else:\n([\s\S]*?)\n\s+prefix =/
  );
  return {
    promotion: match?.[1] ?? "",
    nonPromotion: match?.[2] ?? "",
  };
}

describe("Discord promotion validation fork guard", () => {
  it("skips the validation job for fork-owned preview branches", () => {
    const condition = validationCondition(validationWorkflow);

    // The validation job is the promotion-only gate. Its workflow is scoped to
    // main-target PRs, and the head repository/ref conditions keep direct-to-main
    // feature PRs from being treated as canonical preview promotions.
    expect(condition).toContain(
      "github.event.pull_request.base.ref == 'main'"
    );
    expect(condition).toContain(
      "github.event.pull_request.head.repo.full_name == github.repository"
    );
    expect(condition).toContain(
      "github.event.pull_request.head.ref == 'preview'"
    );
  });

  it("revalidates promotion summaries after reopen and ready-for-review transitions", () => {
    const eventTypes = pullRequestTypes(validationWorkflow);

    expect(eventTypes).toEqual([
      "opened",
      "edited",
      "synchronize",
      "reopened",
      "ready_for_review",
    ]);
  });

  it("keeps missing-summary warnings and failures limited to preview promotions", () => {
    // The promotion classification must consider the trusted base ref as well as
    // the head ref/repository, otherwise a preview merge could trigger the
    // promotion-only warning and the post-delivery failure.
    expect(notificationWorkflow).toContain("base_ref == promotion_target_ref");
    expect(notificationWorkflow).toContain(
      'os.environ.get("HEAD_REF") == promotion_source_ref'
    );
    expect(notificationWorkflow).toContain(
      'os.environ.get("HEAD_REPOSITORY") == os.environ.get("GITHUB_REPOSITORY")'
    );

    const { promotion, nonPromotion } = missingSummaryBranches(
      notificationWorkflow
    );

    expect(promotion).toContain("::warning::Promotion PR summary missing");
    expect(promotion).toContain("PROMOTION_SUMMARY_MISSING=true");
    expect(nonPromotion).toContain(
      "Preview merges and direct-to-main merges have no"
    );
    expect(nonPromotion).not.toContain("::warning::");
    expect(nonPromotion).not.toContain("PROMOTION_SUMMARY_MISSING=true");
  });

  it("discards fork PR bodies before the shared release-summary parser sees them", () => {
    const notifyBodyStart = notificationWorkflow.indexOf(
      'body = os.environ.get("PR_BODY", "")'
    );
    const forkGuard = notificationWorkflow.indexOf(
      'if os.environ.get("HEAD_REPOSITORY") != os.environ.get("GITHUB_REPOSITORY"):',
      notifyBodyStart
    );
    const discardBody = notificationWorkflow.indexOf('body = ""', forkGuard);
    const sharedParser = notificationWorkflow.indexOf(
      "release_text = release_summary.extract_release_text(body)",
      discardBody
    );

    expect(notifyBodyStart).toBeGreaterThan(-1);
    expect(forkGuard).toBeGreaterThan(notifyBodyStart);
    expect(discardBody).toBeGreaterThan(forkGuard);
    expect(sharedParser).toBeGreaterThan(discardBody);
  });

  it("checks out only trusted revisions for shared helpers", () => {
    expect(validationWorkflow.split("uses: actions/checkout@v4")).toHaveLength(2);
    expect(notificationWorkflow.split("uses: actions/checkout@v4")).toHaveLength(2);
    // Pre-merge validation loads its helper parser from the PR target-side commit
    // rather than from promotion-branch content. Post-merge rendering uses the
    // accepted push commit, which is trusted by definition.
    expect(validationWorkflow).toContain(
      "ref: ${{ github.event.pull_request.base.sha }}"
    );
    expect(notificationWorkflow).toContain("ref: ${{ github.sha }}");
    expect(validationWorkflow).toContain("repository: ${{ github.repository }}");
    expect(notificationWorkflow).toContain("repository: ${{ github.repository }}");
    expect(validationWorkflow).toContain("persist-credentials: false");
    expect(notificationWorkflow).toContain("persist-credentials: false");
    expect(validationWorkflow).not.toContain("github.event.pull_request.head.sha");
    expect(notificationWorkflow).not.toContain("github.event.pull_request.head.sha");
  });

  it("keeps validation and secret-bearing notification in separate event workflows", () => {
    // validate-promotion-summary is a required-check context. If the same workflow
    // also had a push trigger, a skipped job variant could be attached to the push
    // SHA that is simultaneously the head of an open preview -> main promotion PR.
    // The validation workflow is therefore pull_request-only, while the workflow
    // that reads DISCORD_WEBHOOK_URL is push-only.
    expect(validationWorkflow).not.toContain("pull_request_target:");
    expect(validationWorkflow).not.toMatch(/^  push:/m);
    expect(validationWorkflow).not.toContain("  notify:");
    expect(validationWorkflow).toContain(
      "pull_request:\n    types: [opened, edited, synchronize, reopened, ready_for_review]"
    );
    expect(notificationWorkflow).not.toContain("pull_request_target:");
    expect(notificationWorkflow).not.toMatch(/^  pull_request:/m);
    expect(notificationWorkflow).toContain("push:\n    branches: [main, preview]");
    expect(notificationWorkflow).toContain("PUSH_CREATED: ${{ github.event.created }}");
    expect(notificationWorkflow).toContain("PUSH_DELETED: ${{ github.event.deleted }}");
    expect(notificationWorkflow).toContain(
      'if [[ "$PUSH_CREATED" == "true" || "$PUSH_DELETED" == "true" ]]; then'
    );
    expect(notificationWorkflow).toContain("pull-requests: read");
    expect(notificationWorkflow).toContain('"gh",');
    expect(notificationWorkflow).toContain('"api",');
    expect(notificationWorkflow).toContain(
      'f"repos/{os.environ[\'GITHUB_REPOSITORY\']}/commits/{push_sha}/pulls"'
    );
  });

  it("skips notification cleanly when a push has no associated merged PR", () => {
    // Direct pushes cannot satisfy the PR-title/body notification contract. The
    // resolver must mark them for a successful skip, and every secret-reading or
    // delivery step must honor that marker.
    expect(notificationWorkflow).toContain('output.write("skip=true\\n")');
    expect(notificationWorkflow).toContain('output.write("skip=false\\n")');
    expect(notificationWorkflow).toContain(
      "if: steps.merge_pr.outputs.skip != 'true'"
    );
    expect(notificationWorkflow).toContain(
      "if: success() && steps.merge_pr.outputs.skip != 'true'"
    );
  });

  it("requires the resolved PR base ref to match the pushed branch", () => {
    const snippetStart = notificationWorkflow.indexOf(
      "def matching_merged_pulls(pulls):"
    );
    const snippetEnd = notificationWorkflow.indexOf(
      "# GitHub's commit-to-PR association",
      snippetStart
    );
    const matcher = notificationWorkflow.slice(snippetStart, snippetEnd);

    expect(snippetStart).toBeGreaterThan(-1);
    expect(snippetEnd).toBeGreaterThan(snippetStart);
    expect(matcher).toContain('pr.get("merged_at")');
    expect(matcher).toContain('pr.get("merge_commit_sha") == push_sha');
    expect(matcher).toContain(
      'pr.get("base", {}).get("ref") == base_ref'
    );
    expect(notificationWorkflow).toContain('base_ref = os.environ["BASE_REF"]');
  });

  it("falls back to bounded metadata before trimming release text", () => {
    const metadataOverflowGuard = notificationWorkflow.indexOf(
      "if release_summary.utf16_length(prefix + marker + suffix) > limit:"
    );
    const fallbackPrefix = notificationWorkflow.indexOf(
      'prefix = "🚀 **リポジトリが更新されました**\\n\\n"',
      metadataOverflowGuard
    );
    const fallbackSuffix = notificationWorkflow.indexOf(
      'suffix = f"\\n\\n🔗 {os.environ[\'PR_URL\']}"',
      fallbackPrefix
    );
    const contentBuild = notificationWorkflow.indexOf(
      "content = prefix + release_text + suffix",
      fallbackSuffix
    );
    const releaseTextTrim = notificationWorkflow.indexOf(
      "if release_summary.utf16_length(content) > limit:",
      contentBuild
    );

    expect(metadataOverflowGuard).toBeGreaterThan(-1);
    expect(fallbackPrefix).toBeGreaterThan(metadataOverflowGuard);
    expect(fallbackSuffix).toBeGreaterThan(fallbackPrefix);
    expect(contentBuild).toBeGreaterThan(fallbackSuffix);
    expect(releaseTextTrim).toBeGreaterThan(contentBuild);
  });
});
