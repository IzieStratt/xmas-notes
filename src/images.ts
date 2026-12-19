// Images attached to notes. Uploaded to the Hack Club CDN (cdn.hackclub.com)
// with the bot's API key; the CDN's public URL is stored against the note.
// Every CDN link is unauthenticated, so the compose modal warns senders before
// they attach anything, and rejected/withdrawn images are deleted from the CDN
// along with the note. Filenames are generic so an anonymous sender's own file
// name never ends up in a public link.

import type { Env } from './config'
import { M } from './messages'
import { apiGet } from './slack'

export const MAX_IMAGES_PER_NOTE = 3
export const MAX_IMAGE_BYTES = 4_000_000
const CDN_BASE = 'https://cdn.hackclub.com'
const CDN_UPLOAD_URL = `${CDN_BASE}/api/v4/upload`
const CDN_BATCH_DELETE_URL = `${CDN_BASE}/api/v4/uploads/batch`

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

export function imageId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export function extensionForMime(mime: string): string {
  switch (mime) {
    case 'image/png':
      return 'png'
    case 'image/jpeg':
      return 'jpg'
    case 'image/gif':
      return 'gif'
    case 'image/webp':
      return 'webp'
    default:
      return 'bin'
  }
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

// Fetch a Slack-uploaded file and validate it as an image. Throws ImageError
// with copy the modal can show.
export function isSlackFileUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && u.hostname === 'files.slack.com'
  } catch {
    return false
  }
}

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
  // The URL comes from the submitted view state. The bot token goes only to
  // Slack's file host, and redirects are not followed with it attached.
  if (!isSlackFileUrl(url)) throw new ImageError(M.errImageFailed)
  let res: Response
  try {
    res = await fetch(url, {
      headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
      redirect: 'manual',
    })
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

// Upload one validated image to the Hack Club CDN. The API key comes from
// https://cdn.hackclub.com/api_keys and lives in the Worker secret
// HACKCLUB_CDN_KEY; there is no anonymous upload endpoint.
export async function uploadToCdn(
  env: Env,
  image: { mime: string; bytes: Uint8Array }
): Promise<{ id: string; url: string; size: number; mime: string }> {
  const key = env.HACKCLUB_CDN_KEY
  if (!key) throw new ImageError(M.errImageUpload)
  const filename = `xmas-note-${imageId().slice(0, 12)}.${extensionForMime(image.mime)}`
  const form = new FormData()
  form.append('file', new Blob([image.bytes] as any, { type: image.mime }), filename)
  let res: Response
  try {
    res = await fetch(CDN_UPLOAD_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}` },
      body: form,
    })
  } catch {
    throw new ImageError(M.errImageUpload)
  }
  if (!res.ok) {
    console.error('cdn upload failed', res.status)
    throw new ImageError(M.errImageUpload)
  }
  let data: { id?: string; url?: string; size?: number; content_type?: string }
  try {
    data = (await res.json()) as typeof data
  } catch {
    throw new ImageError(M.errImageUpload)
  }
  if (!data.id || !data.url || !data.url.startsWith(`${CDN_BASE}/`)) {
    throw new ImageError(M.errImageUpload)
  }
  return {
    id: data.id,
    url: data.url,
    size: typeof data.size === 'number' ? data.size : image.bytes.length,
    mime: data.content_type || image.mime,
  }
}

export async function saveImageForNote(
  env: Env,
  noteId: number,
  image: { mime: string; bytes: Uint8Array }
): Promise<string> {
  const uploaded = await uploadToCdn(env, image)
  try {
    await env.DB
      .prepare(
        'INSERT INTO note_images (id, note_id, mime, size, created_at, url) VALUES (?1, ?2, ?3, ?4, ?5, ?6)'
      )
      .bind(
        uploaded.id,
        noteId,
        uploaded.mime,
        uploaded.size,
        new Date().toISOString(),
        uploaded.url
      )
      .run()
  } catch (err) {
    // Don't leave a public CDN upload behind when the row could not be saved.
    await deleteCdnUploads(env, [uploaded.id])
    throw err
  }
  return uploaded.id
}

async function deleteCdnUploads(env: Env, ids: string[]): Promise<void> {
  const key = env.HACKCLUB_CDN_KEY
  if (!key || ids.length === 0) return
  try {
    const res = await fetch(CDN_BATCH_DELETE_URL, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ids }),
    })
    if (!res.ok) console.error('cdn delete failed', res.status)
  } catch (err) {
    console.error('cdn delete failed', String(err))
  }
}

export async function getImageUrl(env: Env, id: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT url FROM note_images WHERE id = ?1')
    .bind(id)
    .first<{ url: string }>()
  return row?.url || null
}

export async function imageUrlsForNote(env: Env, noteId: number): Promise<string[]> {
  const rows = await env.DB
    .prepare("SELECT url FROM note_images WHERE note_id = ?1 AND url <> '' ORDER BY rowid")
    .bind(noteId)
    .all<{ url: string }>()
  return (rows.results ?? []).map((r) => r.url)
}

export async function imageUrlsForNotes(
  env: Env,
  noteIds: number[]
): Promise<Map<number, string[]>> {
  const out = new Map<number, string[]>()
  for (const id of noteIds) {
    const list = await imageUrlsForNote(env, id)
    if (list.length > 0) out.set(id, list)
  }
  return out
}

export async function deleteImagesForNotes(env: Env, noteIds: number[]): Promise<void> {
  if (noteIds.length === 0) return
  for (const noteId of noteIds) {
    const rows = await env.DB
      .prepare('SELECT id FROM note_images WHERE note_id = ?1')
      .bind(noteId)
      .all<{ id: string }>()
    const ids = (rows.results ?? []).map((r) => r.id)
    if (ids.length > 0) await deleteCdnUploads(env, ids)
    await env.DB.prepare('DELETE FROM note_images WHERE note_id = ?1').bind(noteId).run()
  }
}

export async function deleteAllImages(env: Env): Promise<void> {
  const rows = await env.DB.prepare('SELECT id FROM note_images').all<{ id: string }>()
  await deleteCdnUploads(
    env,
    (rows.results ?? []).map((r) => r.id)
  )
}

export async function deleteImagesForSentRecipient(
  env: Env,
  recipientId: string
): Promise<void> {
  const rows = await env.DB
    .prepare(
      "SELECT i.id FROM note_images i JOIN notes n ON n.id = i.note_id WHERE n.recipient_id = ?1 AND n.status = 'sent'"
    )
    .bind(recipientId)
    .all<{ id: string }>()
  await deleteCdnUploads(
    env,
    (rows.results ?? []).map((r) => r.id)
  )
}

// Images for notes that are finished or older than the retention cutoff go,
// from the CDN as well as from the table.
export async function pruneImages(env: Env, cutoffIso: string): Promise<void> {
  const where = `SELECT i.id FROM note_images i JOIN notes n ON n.id = i.note_id
    WHERE (n.status = 'sent' AND n.sent_at IS NOT NULL AND n.sent_at <= ?1)
       OR (n.status IN ('rejected', 'withdrawn', 'cancelled', 'held') AND n.created_at <= ?1)`
  const rows = await env.DB.prepare(where).bind(cutoffIso).all<{ id: string }>()
  const ids = (rows.results ?? []).map((r) => r.id)
  if (ids.length === 0) return
  await deleteCdnUploads(env, ids)
  await env.DB.prepare(`DELETE FROM note_images WHERE id IN (${where})`).bind(cutoffIso).run()
}
