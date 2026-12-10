import { getTranslations } from "next-intl/server";
import {
  customCssPreviewConfig,
  PREVIEW_OPAQUE_BACKGROUND,
  PREVIEW_STAGE_BACKGROUND,
  scopeSampleCss,
  type CustomCssSampleKey,
} from "@/lib/features-guide-css-preview";

/**
 * カスタム CSS のサンプルを適用した見た目（適用前・適用後）を並べるプレビュー。
 *
 * ミニチュアのカードに、オーバーレイと同じ data 属性を付け、適用後の側にだけ、ガイドに載せているのと
 * 同じサンプル CSS を（プレビュー枠の内側に限って）当てる。絵は CSS のグラデーションと絵文字だけで、
 * 画像は読み込まない。装飾なので支援技術には隠し、説明は図の見出しとサンプルの文で伝える。
 */
export default async function FeatureCssPreview({ sample }: { sample: CustomCssSampleKey }) {
  const t = await getTranslations("featuresPage");
  const config = customCssPreviewConfig[sample];

  return (
    <figure className="my-3">
      <div className="grid grid-cols-2 gap-3">
        {([false, true] as const).map((applied) => {
          const state = applied ? "after" : "before";
          const scopeClass = `css-preview-${sample}-${state}`;
          return (
            <div key={state} data-css-preview={state}>
              <figcaption className="mb-1 text-xs font-semibold text-gray-400">
                {applied ? t("cssPreview.after") : t("cssPreview.before")}
              </figcaption>
              <div
                aria-hidden="true"
                className="overflow-hidden rounded-lg border border-gray-700"
                style={{ background: PREVIEW_STAGE_BACKGROUND[config.stage] }}
              >
                <div
                  className={`${scopeClass} flex h-48 items-center justify-center`}
                  style={config.opaqueBefore ? { background: PREVIEW_OPAQUE_BACKGROUND } : undefined}
                >
                  {applied && <style>{scopeSampleCss(sample, scopeClass)}</style>}
                  <div
                    data-overlay-card="true"
                    className="w-28 rounded-xl bg-gradient-to-br from-indigo-700 to-violet-600 p-2 text-center text-[11px] font-semibold leading-tight text-white shadow-lg"
                  >
                    {config.variant === "fallback" ? (
                      <div
                        data-overlay-card-fallback="true"
                        className="flex h-24 items-center justify-center rounded-lg bg-gray-700 text-4xl"
                      >
                        🎴
                      </div>
                    ) : (
                      <div
                        className="h-24 rounded-lg"
                        style={{
                          background:
                            "radial-gradient(circle at 30% 28%, #fef3c7, #f59e0b 42%, #b45309)",
                        }}
                      />
                    )}
                    <div className="mt-1.5">SAMPLE</div>
                    <div className="mt-0.5 text-[10px] tracking-widest text-amber-200">★★★</div>
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>
      <p className="mt-1 text-xs text-gray-500">{t("cssPreview.note")}</p>
    </figure>
  );
}
