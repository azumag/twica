"use client";

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";

const ENDPOINT = "/api/auth/bot/link";
const POLL_INTERVAL_MS = 5000;

type LinkState =
  | { status: "none" }
  | { status: "waiting" }
  | { status: "ready"; account: { id: string; name: string } };

async function fetchStatus(): Promise<LinkState | null> {
  try {
    const response = await fetch(ENDPOINT);
    if (!response.ok) return null;
    const data = (await response.json()) as LinkState;
    return ["none", "waiting", "ready"].includes(data?.status) ? data : null;
  } catch {
    return null;
  }
}

/**
 * 別ブラウザ用の連携リンクの発行と、許可されたアカウントの確定。
 * このブラウザの Twitch / TwiCa のログインを変えずに送信アカウントを連携できる。
 */
export default function BotLinkPanel({
  disabled,
  onConnected,
}: {
  disabled: boolean;
  onConnected: (name: string) => void;
}) {
  const t = useTranslations("chatAnnouncementSettings.botLink");
  const [link, setLink] = useState<LinkState>({ status: "none" });
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const status = link.status;

  // 画面を開き直しても、許可済みで確認待ちのアカウントを出せるよう最初に1回読む
  useEffect(() => {
    let active = true;
    void fetchStatus().then((next) => {
      if (active && next) setLink(next);
    });
    return () => {
      active = false;
    };
  }, []);

  // 別ブラウザでの許可を待つ間だけ確認する。期限切れになると none が返って止まる
  useEffect(() => {
    if (status !== "waiting") return;
    let active = true;
    const timer = setInterval(() => {
      void fetchStatus().then((next) => {
        if (!active || !next || next.status === "waiting") return;
        setLink(next);
        setUrl("");
        setNotice("");
        if (next.status === "none") setError(t("expired"));
      });
    }, POLL_INTERVAL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [status, t]);

  const run = useCallback(async (action: () => Promise<void>, failure: string) => {
    setBusy(true);
    setNotice("");
    setError("");
    try {
      await action();
    } catch {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }, []);

  const copyLink = () =>
    run(async () => {
      const response = await fetch(ENDPOINT, { method: "POST" });
      if (!response.ok) throw new Error("issue failed");
      const data = (await response.json()) as { url: string };
      setUrl(data.url);
      setLink({ status: "waiting" });
      try {
        await navigator.clipboard.writeText(data.url);
        setNotice(t("copied"));
      } catch {
        // 通信後のコピーを拒否するブラウザ（Safari 等）でも、表示した URL から手動でコピーできる
        setNotice(t("copyManually"));
      }
    }, t("issueFailed"));

  const confirm = (account: { id: string; name: string }) =>
    run(async () => {
      const response = await fetch(ENDPOINT, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: account.id }),
      });
      if (!response.ok) {
        // サーバー側では仮置きが消えているか差し替わっているので、表示を取り直す
        setLink((await fetchStatus()) ?? { status: "none" });
        throw new Error("confirm failed");
      }
      setLink({ status: "none" });
      onConnected(account.name);
    }, t("confirmFailed"));

  const cancel = () =>
    run(async () => {
      const response = await fetch(ENDPOINT, { method: "DELETE" });
      if (!response.ok) throw new Error("cancel failed");
      setLink({ status: "none" });
      setUrl("");
    }, t("cancelFailed"));

  const secondaryButton =
    "rounded-lg bg-gray-600 px-4 py-2 text-sm text-white hover:bg-gray-500 disabled:opacity-50";

  return (
    <div className="mt-4 border-t border-gray-700 pt-4">
      {link.status === "ready" ? (
        <>
          <p className="mb-3 text-sm text-white">{t("confirmQuestion", { name: link.account.name })}</p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => confirm(link.account)}
              disabled={busy || disabled}
              className="rounded-lg bg-purple-600 px-4 py-2 text-sm text-white hover:bg-purple-700 disabled:opacity-50"
            >
              {t("confirm")}
            </button>
            <button type="button" onClick={cancel} disabled={busy || disabled} className={secondaryButton}>
              {t("cancel")}
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="mb-3 text-xs text-gray-400">{t("description")}</p>
          <button type="button" onClick={copyLink} disabled={busy || disabled} className={secondaryButton}>
            {t("copy")}
          </button>
          {url && (
            <input
              readOnly
              value={url}
              aria-label={t("urlLabel")}
              onFocus={(event) => event.currentTarget.select()}
              className="mt-3 w-full rounded border border-gray-600 bg-gray-900 px-3 py-2 text-xs text-gray-200"
            />
          )}
          {status === "waiting" && <p className="mt-2 text-xs text-gray-400">{t("waiting")}</p>}
        </>
      )}
      {notice && <p role="status" className="mt-2 text-sm text-green-400">{notice}</p>}
      {error && <p role="alert" className="mt-2 text-sm text-red-400">{error}</p>}
    </div>
  );
}
