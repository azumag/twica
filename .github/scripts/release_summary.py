#!/usr/bin/env python3
"""Shared parser for preview -> main release summaries.

The validation and notification workflows check out only trusted revisions before
loading this module: the PR target-side commit for pre-merge validation, or the
accepted push commit for post-merge notification rendering. PR body/title values
are always treated as untrusted data.
"""

from __future__ import annotations

import argparse
import os
import re

SECTION_HEADING = "## このリリースで変わること"
SECTION_HEADING_TEXT = SECTION_HEADING.removeprefix("## ").strip()
MEANINGFUL_TEXT_RE = re.compile(r"[0-9A-Za-zぁ-んァ-ヶ一-龠]")


def h2_text(line: str) -> str | None:
    match = re.fullmatch(r"##[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*", line.strip())
    return match.group(1).strip() if match else None


def sanitize_html_comments(body: str) -> str:
    """Drop complete comments without letting a stray opener consume EOF."""
    body = re.sub(r"<!--.*?-->", "", body, flags=re.DOTALL)
    return body.replace("<!--", "")


def extract_release_section(body: str) -> str:
    lines = sanitize_html_comments(body).splitlines()
    start = None
    for index, line in enumerate(lines):
        if h2_text(line) == SECTION_HEADING_TEXT:
            start = index + 1
            break

    release_lines: list[str] = []
    fence_char: str | None = None
    fence_len = 0
    if start is not None:
        for line in lines[start:]:
            stripped = line.lstrip()
            fence_match = re.match(r"^(`{3,}|~{3,})", stripped)
            if fence_match:
                marker = fence_match.group(1)
                if fence_char is None:
                    fence_char = marker[0]
                    fence_len = len(marker)
                elif (
                    marker[0] == fence_char
                    and len(marker) >= fence_len
                    and stripped[len(marker) :].strip() == ""
                ):
                    fence_char = None
                    fence_len = 0
                release_lines.append(line)
                continue
            if fence_char is None and h2_text(line) is not None:
                break
            release_lines.append(line)

    return "\n".join(release_lines).strip()


def strip_markdown_links(value: str) -> str:
    value = re.sub(r"!\[([^]]*)\]\([^)]*\)", r"\1", value)
    value = re.sub(r"\[([^]]+)\]\([^)]*\)", r"\1", value)
    value = re.sub(r"<https?://[^>\n]+>", "", value)
    value = re.sub(r"(?is)<a\b[^>]*>(.*?)</a>", r"\1", value)
    value = re.sub(
        r"(?i)</?(?:!doctype|a|abbr|b|br|code|div|em|i|img|li|ol|p|pre|s|small|span|strong|sub|sup|table|tbody|td|th|thead|tr|u|ul|h[1-6]|hr)(?:\s[^>\n]*)?/?>",
        "",
        value,
    )
    value = re.sub(
        r"(?i)(?<![\w@])(?:https?://|www\.|discord\.gg/)[^\s<>()]+",
        "",
        value,
    )
    return value


def extract_release_text(body: str) -> str:
    return strip_markdown_links(extract_release_section(body)).strip()


def has_meaningful_text(value: str) -> bool:
    return bool(value and MEANINGFUL_TEXT_RE.search(value))


def utf16_length(value: str) -> int:
    """Return the UTF-16 code-unit count used by Discord's content limit."""
    return len(value.encode("utf-16-le")) // 2


def truncate_markdown_utf16(value: str, max_units: int) -> str:
    """Trim at complete-line boundaries without leaving a new open code fence.

    The input is already sanitized release text. When truncation is required we
    prefer dropping a whole trailing line to cutting inline Markdown tokens. If
    the limit lands inside a fenced code block, roll back to the last boundary
    before the opening fence so the notification does not introduce an unclosed
    block. A single overlong first line therefore becomes an empty summary and
    the workflow's explicit ellipsis marker remains the only truncation signal.
    """
    if max_units <= 0:
        return ""
    if utf16_length(value) <= max_units:
        return value

    kept_lines: list[str] = []
    used_units = 0
    last_safe_line_count = 0
    fence_char: str | None = None
    fence_len = 0

    for line in value.splitlines(keepends=True):
        line_units = utf16_length(line)
        if used_units + line_units > max_units:
            break

        kept_lines.append(line)
        used_units += line_units

        stripped = line.lstrip()
        fence_match = re.match(r"^(`{3,}|~{3,})", stripped)
        if fence_match:
            marker = fence_match.group(1)
            if fence_char is None:
                fence_char = marker[0]
                fence_len = len(marker)
            elif (
                marker[0] == fence_char
                and len(marker) >= fence_len
                and stripped[len(marker) :].strip() == ""
            ):
                fence_char = None
                fence_len = 0

        if fence_char is None:
            last_safe_line_count = len(kept_lines)

    return "".join(kept_lines[:last_safe_line_count]).rstrip("\r\n")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--validate",
        action="store_true",
        help="fail when PR_BODY has no meaningful release summary",
    )
    args = parser.parse_args()

    release_text = extract_release_text(os.environ.get("PR_BODY", ""))
    if args.validate and not has_meaningful_text(release_text):
        raise SystemExit(
            "Promotion PR must include meaningful user-facing summary text"
        )
    if not args.validate:
        print(release_text, end="")


if __name__ == "__main__":
    main()
