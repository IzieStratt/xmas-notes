// Images attached to notes. Stored as base64 chunks in D1 (this account has no
// R2), keyed by an unguessable id, and served by the Worker at /img/<id>. The
// id is the capability: nothing else links to an image until a reviewer card
// or the christmas delivery includes it.

import type { Env } from './config'
import { M } from './messages'
import { allSettings, parseAllowList } from './settings'
import { apiGet } from './slack'

export const MAX_IMAGES_PER_NOTE = 3
export const MAX_IMAGE_BYTES = 4_000_000
// 36 KB of raw bytes -> 48 KB of base64, comfortably inside a D1 row.
const CHUNK_BYTES = 36 * 1024

export class ImageError extends Error {}

// Slack refuses views.open (invalid_arguments) when a modal carries a
// file_input but the installed app lacks files:read. Ask Slack first, cached,
// so a missing scope can never stop someone opening the compose modal.
let scopeCache: { at: number; ok: boolean } | null = null
const SCOPE_TTL_MS = 60_000

export async function imagesAvailable(env: Env): Promise<boolean> {
  if (scopeCache && Date.now() - scopeCache.at < SCOPE_TTL_MS) return scopeCache.ok
  let ok = false
  try {
    await apiGet(env, 'files.list', { count: 1 })
    ok = true
  } catch (err) {
    // Only a successful probe enables the picker: any error means no images.
    ok = false
    if ((err as { slackError?: string }).slackError !== 'missing_scope') {
      console.error('files scope check failed', String(err))
    }
  }
  scopeCache = { at: Date.now(), ok }
  return ok
}

// Image attachments are in BETA like bulk settings: everyone, admins
// included, has to be on the image_access list to attach one.
export function isImageAllowed(settings: Record<string, string>, userId: string): boolean {
  return parseAllowList(settings.image_access).includes(userId)
}

export function imageId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export interface ImageFileRef {
  id: string
  // Slack includes these in the view_submission payload; they are optional so
  // files.info can fill them in if a client leaves them out.
  url?: string
  size?: number
}

// The file input's submitted value: { type: 'file_input', files: [...] }.
// Tolerate file_ids or a plain array too.
export function parseImageFiles(entry: unknown): ImageFileRef[] {
  if (!entry || typeof entry !== 'object') return []
  const e = entry as Record<string, unknown>
  const raw = Array.isArray(e.files)
    ? e.files
    : Array.isArray(e.file_ids)
      ? e.file_ids
      : Array.isArray(entry)
        ? (entry as unknown[])
        : []
  const out: ImageFileRef[] = []
  for (const item of raw) {
    const ref =
      typeof item === 'string' ? { id: item } : (item as Record<string, unknown> | null)
    if (!ref || typeof ref.id !== 'string' || !/^F[A-Z0-9]+$/.test(ref.id)) continue
    const url =
      typeof ref.url_private_download === 'string'
        ? ref.url_private_download
        : typeof ref.url_private === 'string'
          ? ref.url_private
          : undefined
    const size = typeof ref.size === 'number' ? ref.size : undefined
    out.push({ id: ref.id, url, size })
  }
  return out
}

export function parseImageFileIds(entry: unknown): string[] {
  return parseImageFiles(entry).map((f) => f.id)
}

export function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'image/jpeg'
  if (bytes.length >= 6) {
    const head = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!, bytes[4]!, bytes[5]!)
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif'
  }
  if (bytes.length >= 12) {
    const riff = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!)
    const webp = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!)
    if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp'
  }
  return null
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step))
  }
  return btoa(bin)
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

// Fetch a Slack-uploaded file and validate it as an image. Throws ImageError
// with copy the modal can show.
export async function fetchSlackImage(
  env: Env,
  file: ImageFileRef | string
): Promise<{ mime: string; bytes: Uint8Array }> {
  let ref: ImageFileRef = typeof file === 'string' ? { id: file } : file
  if (!ref.url || ref.size === undefined) {
    let meta: {
      file?: { url_private?: string; url_private_download?: string; size?: number }
    }
    try {
      meta = await apiGet(env, 'files.info', { file: ref.id })
    } catch (err) {
      const slackError = (err as { slackError?: string }).slackError
      if (slackError === 'missing_scope') throw new ImageError(M.errImageScope)
      throw new ImageError(M.errImageFailed)
    }
    const f = meta.file
    ref = {
      id: ref.id,
      url: ref.url || f?.url_private_download || f?.url_private,
      size: ref.size ?? f?.size,
    }
  }
  const url = ref.url
  if (!url) throw new ImageError(M.errImageFailed)
  if (typeof ref.size === 'number' && ref.size > MAX_IMAGE_BYTES) {
    throw new ImageError(M.errImageTooBig)
  }
  let res: Response
  try {
    res = await fetch(url, { headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}` } })
  } catch {
    throw new ImageError(M.errImageFailed)
  }
  if (!res.ok) throw new ImageError(M.errImageFailed)
  const bytes = new Uint8Array(await res.arrayBuffer())
  if (bytes.length > MAX_IMAGE_BYTES) throw new ImageError(M.errImageTooBig)
  const mime = sniffImageMime(bytes)
  if (!mime) throw new ImageError(M.errImageType)
  return { mime, bytes }
}

export async function saveImageForNote(
  env: Env,
  noteId: number,
  image: { mime: string; bytes: Uint8Array }
): Promise<string> {
  const id = imageId()
  await env.DB
    .prepare('INSERT INTO note_images (id, note_id, mime, size, created_at) VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(id, noteId, image.mime, image.bytes.length, new Date().toISOString())
    .run()
  let idx = 0
  for (let offset = 0; offset < image.bytes.length; offset += CHUNK_BYTES) {
    const chunk = image.bytes.subarray(offset, offset + CHUNK_BYTES)
    await env.DB
      .prepare('INSERT INTO image_chunks (image_id, idx, data) VALUES (?1, ?2, ?3)')
      .bind(id, idx, bytesToBase64(chunk))
      .run()
    idx += 1
  }
  return id
}

export async function getImage(
  env: Env,
  id: string
): Promise<{ mime: string; bytes: Uint8Array } | null> {
  const meta = await env.DB
    .prepare('SELECT mime FROM note_images WHERE id = ?1')
    .bind(id)
    .first<{ mime: string }>()
  if (!meta) return null
  const rows = await env.DB
    .prepare('SELECT data FROM image_chunks WHERE image_id = ?1 ORDER BY idx')
    .bind(id)
    .all<{ data: string }>()
  const parts = (rows.results ?? []).map((r) => base64ToBytes(r.data))
  const total = parts.reduce((n, p) => n + p.length, 0)
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    bytes.set(part, offset)
    offset += part.length
  }
  return { mime: meta.mime, bytes }
}

export async function publicBase(env: Env): Promise<string> {
  const s = await allSettings(env.DB)
  return (s.public_url || 'https://xmas-notes.jacob-navaratne.workers.dev').replace(/\/+$/, '')
}

export async function imageUrlsForNote(env: Env, noteId: number): Promise<string[]> {
  const rows = await env.DB
    .prepare('SELECT id FROM note_images WHERE note_id = ?1 ORDER BY rowid')
    .bind(noteId)
    .all<{ id: string }>()
  const ids = rows.results ?? []
  if (ids.length === 0) return []
  const base = await publicBase(env)
  return ids.map((r) => `${base}/img/${r.id}`)
}

export async function imageUrlsForNotes(
  env: Env,
  noteIds: number[]
): Promise<Map<number, string[]>> {
  const out = new Map<number, string[]>()
  if (noteIds.length === 0) return out
  const base = await publicBase(env)
  for (const id of noteIds) {
    const rows = await env.DB
      .prepare('SELECT id FROM note_images WHERE note_id = ?1 ORDER BY rowid')
      .bind(id)
      .all<{ id: string }>()
    const list = (rows.results ?? []).map((r) => `${base}/img/${r.id}`)
    if (list.length > 0) out.set(id, list)
  }
  return out
}

export async function deleteImagesForNotes(env: Env, noteIds: number[]): Promise<void> {
  if (noteIds.length === 0) return
  for (const id of noteIds) {
    await env.DB
      .prepare(
        'DELETE FROM image_chunks WHERE image_id IN (SELECT id FROM note_images WHERE note_id = ?1)'
      )
      .bind(id)
      .run()
    await env.DB.prepare('DELETE FROM note_images WHERE note_id = ?1').bind(id).run()
  }
}

// Images for notes that are finished or older than the retention cutoff go.
export async function pruneImages(env: Env, cutoffIso: string): Promise<void> {
  const where = `SELECT i.id FROM note_images i JOIN notes n ON n.id = i.note_id
    WHERE (n.status = 'sent' AND n.sent_at IS NOT NULL AND n.sent_at <= ?1)
       OR (n.status IN ('rejected', 'withdrawn', 'cancelled', 'held') AND n.created_at <= ?1)`
  await env.DB.prepare(`DELETE FROM image_chunks WHERE image_id IN (${where})`).bind(cutoffIso).run()
  await env.DB.prepare(`DELETE FROM note_images WHERE id IN (${where})`).bind(cutoffIso).run()
}
