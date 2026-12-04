import { isValidElement, Suspense, type ReactElement } from 'react'

/**
 * Collect React elements from an unrendered RSC element tree.
 * 未描画のRSC要素木から React element を収集する。
 *
 * Client-side test renderers cannot execute async Server Components. Inspect the
 * element object graph instead; this is enough to verify server composition such
 * as whether a deferred component is inside Suspense without turning the test
 * into a brittle source-text assertion.
 * client-side test renderer は async Server Component を実行できない。要素オブジェクト
 * グラフを直接検査すれば、遅延コンポーネントが Suspense 内にあるかといった
 * server composition を、脆いソース文字列 assertion にせず確認できる。
 */
export function collectElements(node: unknown): ReactElement[] {
  if (Array.isArray(node)) {
    return node.flatMap(collectElements)
  }
  if (!isValidElement(node)) {
    return []
  }
  return [
    node,
    ...Object.values(node.props as Record<string, unknown>).flatMap(collectElements),
  ]
}

export function hasSuspenseWrappedElement(node: unknown, componentType: unknown): boolean {
  return collectElements(node).some((element) => {
    if (element.type !== Suspense) return false
    return collectElements((element.props as { children?: unknown }).children)
      .some((child) => child.type === componentType)
  })
}
