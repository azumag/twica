import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { getSession } from "@/lib/session";
import { getUserPlan } from "@/lib/plan";
import { getUserInquiries } from "@/lib/support-inquiries";
import { getUnreadInquiryReplies } from "@/lib/inquiry-replies";
import InquiryForm from "@/components/InquiryForm";
import DeleteInquiryButton from "@/components/DeleteInquiryButton";

/**
 * 問い合わせ一覧ページ
 * 支援者（support/patron）のみアクセス可能
 * 一覧表示 + 新規投稿フォーム
 */
export default async function InquiriesPage() {
  const t = await getTranslations("inquiriesPage");
  const session = await getSession();

  if (!session) return null;

  // 支援者プランチェック（basicの場合はメッセージ表示）
  const plan = await getUserPlan(session.twitchUserId);
  if (plan === "basic") {
    return (
      <div className="text-center py-12">
        <p className="text-gray-400">{t("supporterOnly")}</p>
      </div>
    );
  }

  const [inquiries, unreadReplies] = await Promise.all([
    getUserInquiries(session.twitchUserId),
    getUnreadInquiryReplies(session.twitchUserId),
  ]);
  const inquiryIdsWithUnread = new Set(unreadReplies.map((reply) => reply.inquiry_id));

  // ステータスに対応する色
  const statusColors: Record<string, string> = {
    open: "bg-yellow-500/20 text-yellow-400",
    in_progress: "bg-blue-500/20 text-blue-400",
    resolved: "bg-green-500/20 text-green-400",
    closed: "bg-gray-500/20 text-gray-400",
  };

  // カテゴリに対応する色
  const categoryColors: Record<string, string> = {
    bug: "bg-red-500/20 text-red-400",
    feature: "bg-purple-500/20 text-purple-400",
    other: "bg-gray-500/20 text-gray-400",
  };

  return (
    <div>
      <h1 className="mb-2 text-2xl font-bold text-white lg:sr-only">{t("title")}</h1>
      <p className="mb-6 text-sm text-gray-400">{t("description")}</p>

      {/* 新規投稿フォーム */}
      <div className="mb-8">
        <InquiryForm />
      </div>

      {/* 問い合わせ一覧 */}
      {inquiries.length === 0 ? (
        <p className="text-gray-400">{t("list.empty")}</p>
      ) : (
        <div className="space-y-3">
          {inquiries.map((inquiry) => (
            <div
              key={inquiry.id}
              className="rounded-xl bg-gray-800 border border-gray-700 p-4 transition-colors hover:border-gray-600"
            >
              <div className="flex items-start justify-between gap-3">
                <Link
                  href={`/dashboard/inquiries/${inquiry.id}`}
                  className="min-w-0 flex-1"
                >
                  <div className="mb-1 flex items-center gap-2">
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                        categoryColors[inquiry.category] || ""
                      }`}
                    >
                      {t(({ bug: "form.categoryBug", feature: "form.categoryFeature", other: "form.categoryOther" } as const)[inquiry.category] || "form.categoryOther")}
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                        statusColors[inquiry.status] || ""
                      }`}
                    >
                      {t(`list.status.${inquiry.status}` as 'list.status.open' | 'list.status.in_progress' | 'list.status.resolved' | 'list.status.closed')}
                    </span>
                    {inquiryIdsWithUnread.has(inquiry.id) && (
                      <span className="rounded-full bg-red-500 px-2 py-0.5 text-xs font-medium text-white">
                        {t("list.newReply")}
                      </span>
                    )}
                  </div>
                  <h3 className="truncate font-medium text-white">
                    {inquiry.subject}
                  </h3>
                  <p className="mt-1 truncate text-sm text-gray-400">
                    {inquiry.body}
                  </p>
                </Link>
                <div className="flex shrink-0 flex-col items-end gap-2">
                  <span className="text-xs text-gray-500">
                    {new Date(inquiry.created_at).toLocaleDateString()}
                  </span>
                  <DeleteInquiryButton inquiryId={inquiry.id} />
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
