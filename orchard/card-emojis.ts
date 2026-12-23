// Custom (and standard) Slack emoji resolution for the printed card through
// Cachet (https://cachet.hackclub.com), which proxies Slack emoji images.
// PNG/JPEG bytes are embedded directly; animated GIFs are reduced to their
// first frame and encoded as PNG (pdf-lib cannot embed GIF).

import zlib from 'node:zlib'
// @ts-expect-error omggif has no type declarations
import omggif from 'omggif'

export interface CardEmojiAsset {
  name: string
  bytes: Uint8Array
  format: 'png' | 'jpg'
}

const TTL_MS = 6 * 60 * 60_000
const MISS_TTL_MS = 5 * 60_000
const cache = new Map<string, { at: number; asset: CardEmojiAsset | null }>()

const SHORTCODE_RE = /:([a-zA-Z0-9_+-]+):/g

export function emojiShortcodesIn(text: string): string[] {
  const out: string[] = []
  for (const m of String(text ?? '').matchAll(SHORTCODE_RE)) {
    const name = String(m[1] ?? '').toLowerCase()
    if (name) out.push(name)
  }
  return out
}

function crc32(type: string, data: Uint8Array): number {
  let c = 0xffffffff
  const feed = (b: number) => {
    c ^= b
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  }
  for (let i = 0; i < type.length; i++) feed(type.charCodeAt(i))
  for (let i = 0; i < data.length; i++) feed(data[i] as number)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 4, 'ascii')
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8)
  out.writeUInt32BE(crc32(type, data), 8 + data.length)
  return out
}

function encodePngRgba(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const stride = width * 4
  const raw = Buffer.allocUnsafe((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1)
    raw[rowStart] = 0 // filter: none
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1)
  }
  const ihdr = Buffer.allocUnsafe(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const idat = zlib.deflateSync(raw, { level: 9 })
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', new Uint8Array(0)),
  ])
  return new Uint8Array(png.buffer, png.byteOffset, png.byteLength)
}

function gifFirstFrameToPng(bytes: Uint8Array): Uint8Array | null {
  try {
    const reader = new omggif.GifReader(
      Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    ) as { width: number; height: number; decodeAndBlitFrameRGBA: (frame: number, rgba: Uint8Array) => void }
    const width = Number(reader.width) || 0
    const height = Number(reader.height) || 0
    if (!width || !height || width > 1024 || height > 1024) return null
    const rgba = new Uint8Array(width * height * 4)
    reader.decodeAndBlitFrameRGBA(0, rgba)
    return encodePngRgba(width, height, rgba)
  } catch {
    return null
  }
}

function sniffImage(bytes: Uint8Array): 'png' | 'jpg' | 'gif' | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'gif'
  }
  return null
}

async function fetchEmoji(name: string): Promise<CardEmojiAsset | null> {
  let asset: CardEmojiAsset | null = null
  try {
    const res = await fetch(`https://cachet.hackclub.com/emojis/${encodeURIComponent(name)}/r`, {
      headers: { accept: 'image/*' },
      redirect: 'follow',
      signal: AbortSignal.timeout(6000),
    })
    if (res.ok) {
      const bytes = new Uint8Array(await res.arrayBuffer())
      const kind = sniffImage(bytes)
      if (kind === 'png' || kind === 'jpg') asset = { name, bytes, format: kind }
      else if (kind === 'gif') {
        const png = gifFirstFrameToPng(bytes)
        if (png) asset = { name, bytes: png, format: 'png' }
      }
    }
  } catch {
    // Cachet unreachable: the shortcode stays as plain text on the card.
  }
  cache.set(name, { at: Date.now(), asset })
  if (cache.size > 600) {
    const oldest = cache.keys().next().value
    if (oldest) cache.delete(oldest)
  }
  return asset
}

async function getEmoji(name: string): Promise<CardEmojiAsset | null> {
  const hit = cache.get(name)
  if (hit && Date.now() - hit.at < (hit.asset ? TTL_MS : MISS_TTL_MS)) return hit.asset
  return fetchEmoji(name)
}

export async function resolveCardEmojis(names: Iterable<string>): Promise<Map<string, CardEmojiAsset>> {
  const wanted = [...new Set([...names].map((n) => String(n).toLowerCase()))].filter((n) =>
    /^[a-z0-9_+-]+$/.test(n)
  )
  const out = new Map<string, CardEmojiAsset>()
  await Promise.all(
    wanted.map(async (name) => {
      const asset = await getEmoji(name)
      if (asset) out.set(name, asset)
    })
  )
  return out
}
