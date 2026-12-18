import { describe, expect, test } from 'bun:test'
import { MESSAGE_BLOCKS_MAX } from '../src/blocks'
import { approvedCard, pendingCard, rejectedCard } from '../src/cards'
import { buildDeliveryMessages } from '../src/delivery'
import {
  ImageError,
  extensionForMime,
  imageId,
  isImageAllowed,
  parseImageFileIds,
  parseImageFiles,
  sniffImageMime,
  uploadToCdn,
} from '../src/images'
import { M } from '../src/messages'
import type { Note } from '../src/notes'

function note(overrides: Partial<Note> = {}): Note {
  return {
    id: 1,
    sender_id: 'U0AEYDUCLKF',
    recipient_id: 'U078VN0UU2K',
    body: 'merry christmas!',
    anonymous: 0,
    status: 'approved',
    reject_reason: null,
    reject_detail: null,
    reviewed_by: 'demo',
    reviewed_at: '2026-12-09T20:00:00Z',
    review_ts: '1.1',
    review_channel: 'C1',
    sender_ts: null,
    send_at: '2026-12-25T00:00:00Z',
    sent_at: null,
    created_at: '2026-12-09T20:00:00Z',
    feed_ts: null,
    ...overrides,
  } as Note
}

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

describe('parseImageFiles', () => {
  test('reads the file_input state shape Slack submits', () => {
    const refs = parseImageFiles({
      type: 'file_input',
      files: [
        {
          id: 'F0669KB228Y',
          name: 'santa.png',
          size: 195423,
          url_private_download: 'https://files.slack.com/files-pri/T1-F0669KB228Y/santa.png',
        },
      ],
    })
    expect(refs).toEqual([
      {
        id: 'F0669KB228Y',
        url: 'https://files.slack.com/files-pri/T1-F0669KB228Y/santa.png',
        size: 195423,
      },
    ])
  })

  test('tolerates file_ids, plain arrays, and junk', () => {
    expect(parseImageFileIds({ file_ids: ['F123', 'not-a-file', 7] })).toEqual(['F123'])
    expect(parseImageFileIds(['FABC', { id: 'F999' }])).toEqual(['FABC', 'F999'])
    expect(parseImageFileIds(undefined)).toEqual([])
    expect(parseImageFileIds({ files: 'nope' })).toEqual([])
    expect(parseImageFileIds({ files: [{ id: 'lowercase' }] })).toEqual([])
  })

  test('keeps url_private when url_private_download is absent', () => {
    const [ref] = parseImageFiles({
      files: [{ id: 'F1', url_private: 'https://files.slack.com/a.png' }],
    })
    expect(ref).toEqual({ id: 'F1', url: 'https://files.slack.com/a.png', size: undefined })
  })
})

describe('sniffImageMime', () => {
  test('recognises png, jpeg, gif and webp', () => {
    expect(sniffImageMime(png)).toBe('image/png')
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
    expect(sniffImageMime(new TextEncoder().encode('GIF89a...'))).toBe('image/gif')
    const webp = new Uint8Array(12)
    webp.set(new TextEncoder().encode('RIFF'), 0)
    webp.set(new TextEncoder().encode('WEBP'), 8)
    expect(sniffImageMime(webp)).toBe('image/webp')
  })

  test('rejects non-images, including svg and html', () => {
    expect(sniffImageMime(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg">'))).toBeNull()
    expect(sniffImageMime(new TextEncoder().encode('<html>hi</html>'))).toBeNull()
    expect(sniffImageMime(new Uint8Array([]))).toBeNull()
  })
})

describe('Hack Club CDN upload', () => {
  test('picks a file extension for each allowed image type', () => {
    expect(extensionForMime('image/png')).toBe('png')
    expect(extensionForMime('image/jpeg')).toBe('jpg')
    expect(extensionForMime('image/gif')).toBe('gif')
    expect(extensionForMime('image/webp')).toBe('webp')
    expect(extensionForMime('image/svg+xml')).toBe('bin')
  })

  test('uploads multipart form data with the bearer key and returns the cdn url', async () => {
    const original = globalThis.fetch
    let called: { input: string; init: any } | null = null
    globalThis.fetch = (async (input: any, init: any) => {
      called = { input: String(input), init }
      return new Response(
        JSON.stringify({
          id: '01927c1a-8f4e-7b3a-9c2d-5e6f7a8b9c01',
          filename: 'xmas-note-abc.png',
          size: 8,
          content_type: 'image/png',
          url: 'https://cdn.hackclub.com/01927c1a-8f4e-7b3a-9c2d-5e6f7a8b9c01/xmas-note-abc.png',
          created_at: '2026-01-29T12:00:00Z',
        }),
        { status: 201 }
      )
    }) as any
    try {
      const up = await uploadToCdn(
        { HACKCLUB_CDN_KEY: 'sk_cdn_test' } as any,
        { mime: 'image/png', bytes: png }
      )
      expect(up.id).toBe('01927c1a-8f4e-7b3a-9c2d-5e6f7a8b9c01')
      expect(up.url).toMatch(/^https:\/\/cdn\.hackclub\.com\//)
      expect(up.size).toBe(8)
      expect(called!.input).toBe('https://cdn.hackclub.com/api/v4/upload')
      expect(called!.init.method).toBe('POST')
      expect(called!.init.headers.authorization).toBe('Bearer sk_cdn_test')
      expect(called!.init.body instanceof FormData).toBe(true)
      const file = called!.init.body.get('file') as File
      expect(file).toBeTruthy()
      expect(file.name).toMatch(/^xmas-note-[a-f0-9]+\.png$/)
    } finally {
      globalThis.fetch = original
    }
  })

  test('fails cleanly when the CDN key is missing or the CDN rejects the upload', async () => {
    await expect(
      uploadToCdn({} as any, { mime: 'image/png', bytes: png })
    ).rejects.toBeInstanceOf(ImageError)
    const original = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ code: 'quota_exceeded' }), { status: 402 })) as any
    try {
      await expect(
        uploadToCdn({ HACKCLUB_CDN_KEY: 'sk_cdn_test' } as any, { mime: 'image/png', bytes: png })
      ).rejects.toBeInstanceOf(ImageError)
    } finally {
      globalThis.fetch = original
    }
  })
})

describe('isImageAllowed (BETA allow-list)', () => {
  test('nobody is allowed by default, admins included', () => {
    expect(isImageAllowed({}, 'U0AEYDUCLKF')).toBe(false)
    expect(isImageAllowed({ image_access: '' }, 'U078VN0UU2K')).toBe(false)
  })

  test('only listed users can attach images, separators accepted', () => {
    const settings = { image_access: 'U0AEYDUCLKF, U078VN0UU2K\nU09D42Q0ARJ' }
    expect(isImageAllowed(settings, 'U0AEYDUCLKF')).toBe(true)
    expect(isImageAllowed(settings, 'U078VN0UU2K')).toBe(true)
    expect(isImageAllowed(settings, 'U09D42Q0ARJ')).toBe(true)
    expect(isImageAllowed(settings, 'U0NOTLISTED')).toBe(false)
    expect(isImageAllowed(settings, 'U0AEYDUCLK')).toBe(false)
  })
})

describe('imageId', () => {
  test('is an unguessable 32-char hex string', () => {
    const id = imageId()
    expect(id).toMatch(/^[a-f0-9]{32}$/)
    expect(imageId()).not.toBe(id)
  })
})

describe('review cards with images', () => {
  const url = 'https://xmas-notes.jacob-navaratne.workers.dev/img/abcdef0123456789abcdef0123456789'

  test('pending and approved cards show attached images with alt text', () => {
    const info = { n: 1, cap: 25, recipientName: 'Ada', images: [url] }
    for (const card of [pendingCard(note(), info), approvedCard(note(), info)]) {
      const images = card.filter((b) => b.type === 'image')
      expect(images).toEqual([{ type: 'image', image_url: url, alt_text: M.imageAlt }])
      // Images sit between the quoted note and the reviewer facts.
      const quoteIndex = card.findIndex((b) => b.type === 'section' && String(b.text?.text).includes('>'))
      const imageIndex = card.findIndex((b) => b.type === 'image')
      expect(imageIndex).toBeGreaterThan(quoteIndex)
    }
  })

  test('cards without images carry no image blocks', () => {
    const info = { n: 1, cap: 25, recipientName: 'Ada', images: [] }
    expect(pendingCard(note(), info).some((b) => b.type === 'image')).toBe(false)
    expect(rejectedCard(note(), info).some((b) => b.type === 'image')).toBe(false)
  })

  test('rejected cards keep whatever images the note still has', () => {
    const info = { n: 1, cap: 25, recipientName: 'Ada', images: [url] }
    expect(rejectedCard(note(), info).some((b) => b.type === 'image')).toBe(true)
  })
})

describe('delivery with images', () => {
  const url = (id: number) =>
    `https://xmas-notes.jacob-navaratne.workers.dev/img/${String(id).padStart(32, '0')}`

  test('attached images are delivered with the note', () => {
    const n = note({ id: 5, body: 'look at this' })
    const [message] = buildDeliveryMessages([n], new Map([[5, [url(1), url(2)]]]))
    expect(message).toBeDefined()
    const images = message!.blocks.filter((b) => b.type === 'image')
    expect(images.map((b) => b.image_url)).toEqual([url(1), url(2)])
    expect(images.every((b) => b.alt_text === M.imageAlt)).toBe(true)
    // Never names an anonymous sender, images or not.
    const anon = buildDeliveryMessages(
      [note({ id: 6, anonymous: 1, sender_id: 'U0ANON00000' })],
      new Map([[6, [url(3)]]])
    )[0]!
    expect(JSON.stringify(anon.blocks)).not.toContain('U0ANON00000')
    expect(anon.blocks.some((b) => b.type === 'image' && b.image_url === url(3))).toBe(true)
  })

  test('images count towards the block budget so messages never overflow', () => {
    const notes = Array.from({ length: 30 }, (_, i) => note({ id: i + 1, body: `note ${i + 1}` }))
    const map = new Map(notes.map((n) => [n.id, [url(100 + n.id), url(200 + n.id), url(300 + n.id)]]))
    const messages = buildDeliveryMessages(notes, map)
    expect(messages.length).toBeGreaterThan(1)
    for (const message of messages) {
      expect(message.blocks.length).toBeLessThanOrEqual(MESSAGE_BLOCKS_MAX)
    }
    const all = messages.map((m) => JSON.stringify(m.blocks)).join('')
    for (const n of notes) {
      expect(all.split(url(100 + n.id)).length - 1).toBe(1)
      expect(all.split(url(300 + n.id)).length - 1).toBe(1)
    }
    expect(messages.flatMap((m) => m.noteIds)).toEqual(notes.map((n) => n.id))
  })

  test('notes without a map entry deliver as before', () => {
    const [message] = buildDeliveryMessages([note({ id: 3 })])
    expect(message!.blocks.some((b) => b.type === 'image')).toBe(false)
  })
})
