/**
 * GIF バイナリからアニメーション 1 ループ分の総再生時間（ミリ秒）を求める純粋パーサ。
 *
 * 背景 (Refs #1025):
 * オーバーレイのカード表示時間は固定値だが、GIF カードはアニメーション 1 周を
 * 見せ切れるよう表示時間を自動延長したい。そのためには 1 ループ分の総時間が
 * 必要になる。ブラウザは GIF の総再生時間を API として公開しないため、
 * アップロード時にサーバー側でバイナリを一度だけ解析して保存する。
 *
 * 解析仕様:
 * - Graphic Control Extension (0x21 0xF9) の delay time（1/100 秒単位）を全フレーム分合計する
 * - delay が 0〜1（10ms 未満）のフレームは 100ms に正規化する。
 *   主要ブラウザは極端に短い delay を無視して約 100ms で再生するため、
 *   生値の合計は実再生時間と大きくずれる（例: delay=0 の 30 フレーム GIF は
 *   生値 0ms だが実際は約 3 秒再生される）
 * - NETSCAPE ループ回数は読まない。表示側は「1 ループ分」のみを使い、
 *   無限ループ指定の GIF を無限表示にはしない
 * - 破損・非 GIF・単一フレーム・総時間 0 の場合は null を返す
 *   （呼び出し側は null を「延長情報なし = 従来どおり固定秒数」として扱う）
 *
 * 外部依存を増やさないため GIF ブロック構造の最小限の手動パーサとする。
 * 入力サイズはアップロード経路の既存バリデーションで上限済み。
 */

/** ブラウザ実再生に揃えるためのフレーム最低表示時間 (ms) */
const MIN_FRAME_DELAY_MS = 100
/** delay time がこの値（centisecond）未満なら最低表示時間へ正規化する */
const MIN_RAW_DELAY_CS = 2

export function parseGifAnimationDurationMs(buffer: Buffer): number | null {
  // Header (6) + Logical Screen Descriptor (7) 未満は GIF として成立しない
  if (buffer.length < 13) return null
  const signature = buffer.toString("ascii", 0, 6)
  if (signature !== "GIF87a" && signature !== "GIF89a") return null

  // Logical Screen Descriptor: packed byte は offset 10。
  // bit7 = global color table 有無、bits 0-2 = GCT サイズ指数（2^(n+1) 色 × 3 bytes）
  const packed = buffer[10]
  let offset = 13
  if (packed & 0x80) {
    offset += 3 * 2 ** ((packed & 0x07) + 1)
  }

  let totalMs = 0
  let frameCount = 0
  let pendingDelayCs: number | null = null

  const skipSubBlocks = (): boolean => {
    // データサブブロック列: サイズ byte (1-255) + データ … 0 で終端
    while (offset < buffer.length) {
      const size = buffer[offset]
      offset += 1
      if (size === 0) return true
      offset += size
      if (offset > buffer.length) return false
    }
    return false
  }

  while (offset < buffer.length) {
    const blockType = buffer[offset]
    offset += 1

    if (blockType === 0x3b) {
      // Trailer: 正常終了
      break
    }

    if (blockType === 0x21) {
      // Extension: label を読んで種別判定
      if (offset >= buffer.length) return null
      const label = buffer[offset]
      offset += 1

      if (label === 0xf9) {
        // Graphic Control Extension: size(1)=4, packed(1), delay(2 LE), transparent(1), terminator(1)
        if (offset + 6 > buffer.length) return null
        const blockSize = buffer[offset]
        if (blockSize !== 4) return null
        pendingDelayCs = buffer.readUInt16LE(offset + 2)
        offset += 6
        continue
      }

      // その他の extension（Application / Comment / Plain Text）はサブブロックを読み飛ばす。
      // Plain Text だけ先頭に 12 byte のヘッダブロックがあるが、それ自体も
      // サイズ付きサブブロック系列なので共通の skipSubBlocks で辿れる。
      if (!skipSubBlocks()) return null
      continue
    }

    if (blockType === 0x2c) {
      // Image Descriptor: left(2) top(2) width(2) height(2) packed(1) = 9 bytes
      if (offset + 9 > buffer.length) return null
      const imagePacked = buffer[offset + 8]
      offset += 9
      if (imagePacked & 0x80) {
        // local color table
        offset += 3 * 2 ** ((imagePacked & 0x07) + 1)
        if (offset > buffer.length) return null
      }
      // LZW minimum code size (1 byte) + 画像データサブブロック列
      if (offset >= buffer.length) return null
      offset += 1
      if (!skipSubBlocks()) return null

      frameCount += 1
      const rawCs = pendingDelayCs ?? 0
      totalMs += rawCs < MIN_RAW_DELAY_CS ? MIN_FRAME_DELAY_MS : rawCs * 10
      pendingDelayCs = null
      continue
    }

    // 未知のブロックタイプは GIF として不正（拡張の読み違いで全体を危険にさらすより null）
    return null
  }

  if (frameCount < 2 || totalMs <= 0) return null
  return totalMs
}
