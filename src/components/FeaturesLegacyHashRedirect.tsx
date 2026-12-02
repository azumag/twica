"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/**
 * ページを分ける前の /guide/features#<section> と /guide/features#<section>-<item> を、
 * /guide/features/<section> の同じアンカーへ転送する。
 *
 * URL のフラグメント（# 以降）はサーバーへ送られないため、サーバー側の redirect では扱えない。
 * ブラウザーで読み込んだ後に location.hash を見て router.replace で置き換える
 * （履歴に旧 URL を残さない）。一致するカテゴリが無いフラグメント（別の用途の # など）は
 * 触らない。キーは英数字だけで `-` を含まないので、最初の `-` でカテゴリと項目に分ける。
 */
export default function FeaturesLegacyHashRedirect({ sectionKeys }: { sectionKeys: readonly string[] }) {
  const router = useRouter();

  useEffect(() => {
    const hash = window.location.hash.replace(/^#/, "");
    if (!hash) return;
    const section = hash.split("-")[0];
    if (!sectionKeys.includes(section)) return;
    router.replace(`/guide/features/${section}#${hash}`);
  }, [router, sectionKeys]);

  return null;
}
