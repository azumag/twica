"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

/**
 * 表示中の未読の返信を既読にし、ベルとメニューの件数を更新する（表示は無い）。
 *
 * ページの描画中ではなくブラウザから送るのは、リンクの先読みなど、本人が見ていない
 * 描画で既読になるのを避けるため。補助処理なので、失敗してもエラーは出さない
 * （未読のまま残り、次に開いたときに再び送られる）。
 */
export default function MarkInquiryRepliesRead({
  inquiryId,
  messageIds,
}: {
  inquiryId: string;
  messageIds: string[];
}) {
  const router = useRouter();
  // 同じ返信を二重に送らない。開いたまま新しい返信が表示されたときは送り直す。
  const sentKeyRef = useRef<string | null>(null);
  const key = messageIds.join(",");

  useEffect(() => {
    if (!key || sentKeyRef.current === key) return;
    sentKeyRef.current = key;

    const send = () =>
      fetch(`/api/support-inquiries/${inquiryId}/read`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messageIds: key.split(",") }),
      });

    void (async () => {
      try {
        let res = await send();
        if (res.status === 403) {
          // CSRF Cookie が未発行の場合だけ、発行してから1度だけ再試行する（InquiryThread と同じ）。
          const refresh = await fetch("/api/session", { credentials: "include", cache: "no-store" });
          if (refresh.ok) res = await send();
        }
        if (res.ok) router.refresh();
      } catch {
        // 通信エラーは無視する（次に開いたときに再送される）
      }
    })();
  }, [inquiryId, key, router]);

  return null;
}
