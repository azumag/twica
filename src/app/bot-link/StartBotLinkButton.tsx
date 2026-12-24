"use client";

import { useState } from "react";
import { parseTwitchAuthorizationResponse } from "@/lib/twitch/authorization-response";

// 文言は Server Component から受け取り、この画面だけのために client へ翻訳を送らない
export default function StartBotLinkButton({
  token,
  label,
  errorLabel,
}: {
  token: string;
  label: string;
  errorLabel: string;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const start = async () => {
    setBusy(true);
    setFailed(false);
    try {
      const response = await fetch("/api/auth/bot/link/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const authorization = response.ok
        ? parseTwitchAuthorizationResponse(await response.json())
        : null;
      if (authorization) {
        window.location.href = authorization.loginUrl;
        return;
      }
    } catch {
      // 通信失敗も下の共通エラー表示へ
    }
    setFailed(true);
    setBusy(false);
  };

  return (
    <>
      <button
        type="button"
        onClick={start}
        disabled={busy}
        className="w-full rounded-lg bg-purple-600 px-4 py-3 text-white hover:bg-purple-700 disabled:opacity-50"
      >
        {label}
      </button>
      {failed && <p role="alert" className="mt-3 text-sm text-red-400">{errorLabel}</p>}
    </>
  );
}
