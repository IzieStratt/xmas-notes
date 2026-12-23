// Server-side PDF card generator: original card art on page 1 (back + front),
// border and notes on page 2 (inside double page). Uses the same Zarathustra
// font as the card artwork.

import fs from 'node:fs'
import path from 'node:path'
import { PDFDocument, rgb, type PDFFont, type PDFImage, type PDFPage } from 'pdf-lib'
import fontkit from '@pdf-lib/fontkit'
import {
  emojiShortcodesIn,
  resolveCardEmojis,
  type CardEmojiAsset,
} from './card-emojis'

export interface CardOptions {
  paper: 'a4' | 'a5'
  style: CardStyleName
  noteStyle: 'classic' | 'compact' | 'dividers'
  textSize: 'auto' | 'small' | 'medium' | 'large'
  showSenders: boolean
  foldMarks: boolean
  resolution: 150 | 300 | 600
}

export interface CardNote {
  sender: string
  body: string
  anonymous: boolean
}

export type CardStyleName = 'classic' | 'evergreen' | 'midnight' | 'snow' | 'gold'

export const CARD_OPTION_DEFAULTS: CardOptions = {
  paper: 'a4',
  style: 'classic',
  noteStyle: 'classic',
  textSize: 'auto',
  showSenders: true,
  foldMarks: false,
  resolution: 300,
}

export const CARD_STYLES: Record<
  CardStyleName,
  { label: string; paper: [number, number, number]; border: [number, number, number]; ink: [number, number, number]; accent: [number, number, number] }
> = {
  classic: {
    label: 'classic red',
    paper: [1, 238 / 255, 240 / 255],
    border: [236 / 255, 55 / 255, 80 / 255],
    ink: [62 / 255, 34 / 255, 35 / 255],
    accent: [178 / 255, 58 / 255, 74 / 255],
  },
  evergreen: {
    label: 'evergreen',
    paper: [241 / 255, 247 / 255, 237 / 255],
    border: [31 / 255, 122 / 255, 82 / 255],
    ink: [31 / 255, 42 / 255, 34 / 255],
    accent: [23 / 255, 99 / 255, 67 / 255],
  },
  midnight: {
    label: 'midnight blue',
    paper: [244 / 255, 241 / 255, 234 / 255],
    border: [43 / 255, 58 / 255, 103 / 255],
    ink: [35 / 255, 36 / 255, 58 / 255],
    accent: [74 / 255, 91 / 255, 140 / 255],
  },
  snow: {
    label: 'snow',
    paper: [243 / 255, 250 / 255, 252 / 255],
    border: [58 / 255, 143 / 255, 183 / 255],
    ink: [31 / 255, 46 / 255, 54 / 255],
    accent: [43 / 255, 108 / 255, 140 / 255],
  },
  gold: {
    label: 'warm gold',
    paper: [1, 248 / 255, 234 / 255],
    border: [184 / 255, 134 / 255, 46 / 255],
    ink: [51 / 255, 36 / 255, 24 / 255],
    accent: [140 / 255, 100 / 255, 28 / 255],
  },
}

export function normalizeCardOptions(raw: Record<string, unknown> | undefined): CardOptions {
  const r = raw ?? {}
  const paper = r.paper === 'a5' ? 'a5' : 'a4'
  const style = (['classic', 'evergreen', 'midnight', 'snow', 'gold'] as string[]).includes(String(r.style))
    ? (r.style as CardStyleName)
    : 'classic'
  const noteStyle = (['classic', 'compact', 'dividers'] as string[]).includes(String(r.noteStyle))
    ? (r.noteStyle as CardOptions['noteStyle'])
    : 'classic'
  const textSize = (['auto', 'small', 'medium', 'large'] as string[]).includes(String(r.textSize))
    ? (r.textSize as CardOptions['textSize'])
    : 'auto'
  const resolution = [150, 300, 600].includes(Number(r.resolution))
    ? (Number(r.resolution) as CardOptions['resolution'])
    : 300
  return {
    paper,
    style,
    noteStyle,
    textSize,
    showSenders: r.showSenders !== false && r.showSenders !== 'false' && r.showSenders !== 0,
    foldMarks: r.foldMarks === true || r.foldMarks === 'true' || r.foldMarks === 1,
    resolution,
  }
}

const A4_W = 841.8898
const A4_H = 595.2756
const ASSET_DIR = path.join(process.cwd(), 'site', 'card')
let cachedFontBytes: Buffer | null = null
let cachedTeardown = ''

function fontBytes(): Buffer {
  if (!cachedFontBytes) cachedFontBytes = fs.readFileSync(path.join(ASSET_DIR, 'fonts', 'zarathustra-v01.otf'))
  return cachedFontBytes
}

function cleanTextForFont(text: string, charset: Set<number>): string {
  let out = ''
  let lastSpace = false
  for (const ch of String(text ?? '')) {
    if (ch === '\r') continue
    if (ch === '\n') {
      if (out && !out.endsWith('\n')) out += '\n'
      lastSpace = false
      continue
    }
    if (ch === '\t') {
      if (!lastSpace) out += ' '
      lastSpace = true
      continue
    }
    const cp = ch.codePointAt(0) ?? 0
    if (!charset.has(cp)) continue
    if (ch === ' ') {
      if (!lastSpace) out += ' '
      lastSpace = true
      continue
    }
    out += ch
    lastSpace = false
  }
  return out.replace(/[ \t]+\n/g, '\n').trim()
}

function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const lines: string[] = []
  const paragraphs = text.split('\n')
  for (const para of paragraphs) {
    const words = para.split(/\s+/).filter(Boolean)
    if (words.length === 0) {
      // preserve intentional blank lines, but avoid leading/trailing blanks
      if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('')
      continue
    }
    let current = ''
    const pushWord = (word: string) => {
      const candidate = current ? current + ' ' + word : word
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        current = candidate
        return
      }
      if (current) {
        lines.push(current)
        current = ''
      }
      if (font.widthOfTextAtSize(word, size) <= maxWidth) {
        current = word
        return
      }
      // very long word: break by character
      let part = ''
      for (const ch of word) {
        if (part && font.widthOfTextAtSize(part + ch, size) > maxWidth) {
          lines.push(part)
          part = ''
        }
        part += ch
      }
      if (part) current = part
    }
    for (const word of words) pushWord(word)
    if (current) lines.push(current)
  }
  while (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines.length > 0 ? lines : ['']
}

function drawTextTop(
  page: PDFPage,
  text: string,
  opts: { x: number; top: number; size: number; font: PDFFont; color: [number, number, number]; pageH: number; opacity?: number }
): void {
  if (!text) return
  const baseline = opts.pageH - (opts.top + opts.size * 0.78)
  page.drawText(text, {
    x: opts.x,
    y: baseline,
    size: opts.size,
    font: opts.font,
    color: rgb(opts.color[0], opts.color[1], opts.color[2]),
    opacity: opts.opacity ?? 1,
  })
}

// Turn Slack mrkdwn/mentions into plain card text (the notes are stored as
// Slack markdown; the card is printed plain).
export function cleanCardBody(raw: string): string {
  return String(raw ?? '')
    .replace(/<@[UW][A-Z0-9]+(?:\|([^>]+))?>/g, (_, name) => (name ? `@${String(name).replace(/^@+/, '')}` : '@someone'))
    .replace(/<#C[A-Z0-9]+(?:\|([^>]+))?>/g, (_, name) => (name ? `#${String(name).replace(/^#+/, '')}` : '#channel'))
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, '$2')
    .replace(/<((?:https?:\/\/|mailto:)[^>]+)>/g, '$1')
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1$2')
    .replace(/(^|[\s(])_([^_\n]+)_/g, '$1$2')
    .replace(/(^|[\s(])~([^~\n]+)~/g, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

function senderNamesForBack(notes: CardNote[]): string[] {
  const names: string[] = []
  const seen = new Set<string>()
  for (const n of notes) {
    const name = n.anonymous ? 'anon' : String(n.sender || '').trim()
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    names.push(name)
  }
  names.sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }))
  return names
}

function drawBackAddress(
  page: PDFPage,
  font: PDFFont,
  toName: string,
  names: string[],
  s: number,
  pageH: number
): void {
  const ink: [number, number, number] = [62 / 255, 34 / 255, 35 / 255]
  const x = 26.8 * s
  const maxWidth = (420.9449 - 26.8 - 18) * s
  const labelSize = 18 * s
  const fromLabelTop = 166.7 * s
  const namesTop = 191.5 * s
  const bottomLimit = 545 * s
  const namesText = names.join(', ')
  const toText = toName.trim() || 'you'

  let listSize = 18 * s
  let fromLines: string[] = []
  let toLines: string[] = []
  let toLabelTop = 0
  for (; listSize >= 7 * s; listSize -= 0.5 * s) {
    fromLines = namesText ? wrapText(namesText, font, listSize, maxWidth) : []
    const fromLineH = listSize * 1.22
    const fromHeight = fromLines.length * fromLineH
    toLabelTop = namesTop + fromHeight + 20 * s
    if (fromLines.length === 0) toLabelTop = namesTop
    toLines = wrapText(toText, font, labelSize, maxWidth)
    const toNamesTop = toLabelTop + labelSize * 1.3
    const toBottom = toNamesTop + toLines.length * labelSize * 1.22
    if (toBottom <= bottomLimit) break
  }
  if (!fromLines.length && namesText) {
    fromLines = wrapText(namesText, font, 7 * s, maxWidth)
  }
  drawTextTop(page, 'From:', { x, top: fromLabelTop, size: labelSize, font, color: ink, pageH })
  const fromLineH = listSize * 1.22
  fromLines.forEach((line, i) => {
    drawTextTop(page, line, { x, top: namesTop + i * fromLineH, size: listSize, font, color: ink, pageH })
  })
  if (fromLines.length === 0) toLabelTop = namesTop - 4 * s
  const fromHeight = fromLines.length * fromLineH
  toLabelTop = Math.max(namesTop + fromHeight + 20 * s, toLabelTop)
  drawTextTop(page, 'To:', { x, top: toLabelTop, size: labelSize, font, color: ink, pageH })
  const toNamesTop = toLabelTop + labelSize * 1.3
  toLines.forEach((line, i) => {
    drawTextTop(page, line, { x, top: toNamesTop + i * labelSize * 1.22, size: labelSize, font, color: ink, pageH })
  })
}

interface EmojiHandle {
  image: PDFImage
  aspect: number
}

type EmojiMap = Map<string, EmojiHandle>

type InlineSegment =
  | { type: 'text'; text: string }
  | { type: 'emoji'; name: string; handle: EmojiHandle }

interface LinePiece {
  kind: 'sender' | 'body' | 'compact' | 'divider'
  text?: string
  segments?: InlineSegment[]
  prefix?: string
  height: number
  size: number
}

interface ContentBox {
  x: number
  width: number
  top: number
  bottom: number
}

interface PlacedLine extends LinePiece {
  x: number
  top: number
}

function emojiBox(handle: EmojiHandle, size: number): { width: number; height: number } {
  const height = size * 1.02
  return { width: height * handle.aspect, height }
}

function pushTextSegment(segments: InlineSegment[], text: string): void {
  if (!text) return
  const last = segments[segments.length - 1]
  if (last && last.type === 'text') last.text += text
  else segments.push({ type: 'text', text })
}

function appendSegment(segments: InlineSegment[], segment: InlineSegment): void {
  if (segment.type === 'text') pushTextSegment(segments, segment.text)
  else segments.push(segment)
}

function parseWord(raw: string, charset: Set<number>, emoji: EmojiMap): InlineSegment[] {
  const segments: InlineSegment[] = []
  let last = 0
  for (const match of raw.matchAll(/:([a-zA-Z0-9_+-]+):/g)) {
    const start = match.index ?? 0
    if (start > last) {
      const text = cleanTextForFont(raw.slice(last, start), charset)
      if (text) pushTextSegment(segments, text)
    }
    const name = String(match[1] ?? '').toLowerCase()
    const handle = emoji.get(name)
    if (handle) {
      segments.push({ type: 'emoji', name, handle })
    } else {
      const text = cleanTextForFont(match[0], charset)
      if (text) pushTextSegment(segments, text)
    }
    last = start + match[0].length
  }
  if (last < raw.length) {
    const text = cleanTextForFont(raw.slice(last), charset)
    if (text) pushTextSegment(segments, text)
  }
  return segments
}

function measureSegments(segments: InlineSegment[], font: PDFFont, size: number): number {
  let width = 0
  for (const segment of segments) {
    if (segment.type === 'text') width += font.widthOfTextAtSize(segment.text, size)
    else width += emojiBox(segment.handle, size).width
  }
  return width
}

function wrapInline(
  text: string,
  font: PDFFont,
  size: number,
  maxWidth: number,
  charset: Set<number>,
  emoji: EmojiMap,
  firstMaxWidth = maxWidth
): InlineSegment[][] {
  const lines: InlineSegment[][] = []
  let firstLinePending = true
  const limit = () => (firstLinePending ? firstMaxWidth : maxWidth)
  const pushLine = (segments: InlineSegment[]) => {
    lines.push(segments)
    firstLinePending = false
  }
  const spaceWidth = font.widthOfTextAtSize(' ', size)
  for (const para of text.split('\n')) {
    const rawWords = para.split(/\s+/).filter(Boolean)
    if (rawWords.length === 0) {
      if (lines.length > 0 && (lines[lines.length - 1]?.length ?? 0) > 0) pushLine([])
      continue
    }
    let line: InlineSegment[] = []
    let lineWidth = 0
    const commit = () => {
      if (line.length > 0) {
        pushLine(line)
        line = []
        lineWidth = 0
      }
    }
    for (const rawWord of rawWords) {
      const word = parseWord(rawWord, charset, emoji)
      if (word.length === 0) continue
      const wordWidth = measureSegments(word, font, size)
      const needed = line.length > 0 ? spaceWidth + wordWidth : wordWidth
      if (lineWidth + needed <= limit() + 0.01) {
        if (line.length > 0) pushTextSegment(line, ' ')
        for (const segment of word) appendSegment(line, segment)
        lineWidth += needed
        continue
      }
      if (line.length > 0) commit()
      if (wordWidth <= limit() + 0.01) {
        for (const segment of word) appendSegment(line, segment)
        lineWidth = wordWidth
        continue
      }
      // A single word wider than the box: break between characters/emoji.
      for (const segment of word) {
        if (segment.type === 'emoji') {
          const width = emojiBox(segment.handle, size).width
          if (line.length > 0 && lineWidth + width > limit() + 0.01) commit()
          appendSegment(line, segment)
          lineWidth += width
        } else {
          for (const ch of segment.text) {
            const width = font.widthOfTextAtSize(ch, size)
            if (line.length > 0 && lineWidth + width > limit() + 0.01) commit()
            pushTextSegment(line, ch)
            lineWidth += width
          }
        }
      }
    }
    commit()
  }
  while (lines.length > 1 && (lines[lines.length - 1]?.length ?? 0) === 0) lines.pop()
  return lines.length > 0 ? lines : [[]]
}

function buildNoteLinePieces(
  notes: CardNote[],
  font: PDFFont,
  charset: Set<number>,
  opts: {
    bodySize: number
    senderSize: number
    showSenders: boolean
    noteStyle: CardOptions['noteStyle']
    boxWidth: number
    emoji: EmojiMap
  }
): LinePiece[][] {
  const { bodySize, senderSize, showSenders, noteStyle, boxWidth, emoji } = opts
  const bodyLineH = bodySize * 1.22
  const senderLineH = senderSize * 1.32
  const cleaned = notes.map((n) => ({
    sender: cleanTextForFont(n.sender || (n.anonymous ? 'anon' : ''), charset),
    body: String(n.body ?? ''),
  }))
  return cleaned.map((n, idx) => {
    const pieces: LinePiece[] = []
    const pushSender = () => {
      if (!n.sender) return
      for (const line of wrapText(n.sender, font, senderSize, boxWidth)) {
        pieces.push({ kind: 'sender', text: line, height: senderLineH, size: senderSize })
      }
    }
    const pushBody = (firstMaxWidth?: number) => {
      for (const segments of wrapInline(n.body, font, bodySize, boxWidth, charset, emoji, firstMaxWidth)) {
        pieces.push({ kind: 'body', segments, height: bodyLineH, size: bodySize })
      }
    }
    if (noteStyle === 'compact' && showSenders && n.sender) {
      const prefix = `${n.sender}: `
      const prefixW = font.widthOfTextAtSize(prefix, bodySize)
      if (prefixW < boxWidth * 0.75) {
        const bodyLines = wrapInline(
          n.body,
          font,
          bodySize,
          boxWidth,
          charset,
          emoji,
          Math.max(24, boxWidth - prefixW)
        )
        pieces.push({
          kind: 'compact',
          prefix,
          segments: bodyLines[0] ?? [],
          height: bodyLineH,
          size: bodySize,
        })
        for (let i = 1; i < bodyLines.length; i++) {
          pieces.push({ kind: 'body', segments: bodyLines[i] ?? [], height: bodyLineH, size: bodySize })
        }
      } else {
        pushSender()
        pushBody()
      }
    } else {
      if (showSenders && n.sender) pushSender()
      pushBody()
    }
    const gap = noteStyle === 'compact' ? 4.5 : 8.5
    if (noteStyle === 'dividers' && idx < cleaned.length - 1) {
      pieces.push({ kind: 'divider', text: '', height: gap + 4, size: bodySize })
    } else {
      pieces.push({ kind: 'body', segments: [], text: '', height: gap, size: bodySize })
    }
    return pieces
  })
}

function placeGroup(pieces: LinePiece[], box: ContentBox): PlacedLine[] | null {
  let top = box.top
  const out: PlacedLine[] = []
  for (const piece of pieces) {
    if (top + piece.height > box.bottom + 0.01) return null
    out.push({ ...piece, x: box.x, top })
    top += piece.height
  }
  return out
}

function fitNotes(
  notes: CardNote[],
  font: PDFFont,
  charset: Set<number>,
  opts: {
    baseSize: number
    senderRatio: number
    showSenders: boolean
    noteStyle: CardOptions['noteStyle']
    emoji: EmojiMap
  },
  boxes: ContentBox[]
): PlacedLine[][] | null {
  let bodySize = opts.baseSize
  const minSize = Math.max(2.6, opts.baseSize * 0.22)
  for (; bodySize >= minSize; bodySize -= 0.4) {
    const senderSize = Math.max(2.4, bodySize * opts.senderRatio)
    const boxWidth = boxes[0]!.width
    const notePieces = buildNoteLinePieces(notes, font, charset, {
      bodySize,
      senderSize,
      showSenders: opts.showSenders,
      noteStyle: opts.noteStyle,
      boxWidth,
      emoji: opts.emoji,
    })

    // Prefer a balanced left/right split of whole notes so a short card fills
    // both inside pages instead of putting everything on the left page.
    const heights = notePieces.map((p) => p.reduce((a, x) => a + x.height, 0))
    const total = heights.reduce((a, b) => a + b, 0)
    const boxH = boxes[0]!.bottom - boxes[0]!.top
    if (notePieces.length === 1 && heights[0]! <= boxH) {
      const mg = placeGroup(notePieces[0]!, boxes[0]!)
      if (mg) return [mg, []]
    }
    let bestSplit = -1
    let bestMax = Infinity
    let leftH = 0
    for (let i = 1; i < notePieces.length; i++) {
      leftH += heights[i - 1]!
      const rightH = total - leftH
      if (leftH <= boxH + 0.01 && rightH <= boxH + 0.01) {
        const m = Math.max(leftH, rightH)
        if (m < bestMax) {
          bestMax = m
          bestSplit = i
        }
      }
    }
    if (bestSplit > 0) {
      const left = placeGroup(notePieces.slice(0, bestSplit).flat(), boxes[0]!)
      const right = placeGroup(notePieces.slice(bestSplit).flat(), boxes[1]!)
      if (left && right) return [left, right]
    }

    // Fallback for a single very long note: split lines across the pages.
    const placed: PlacedLine[][] = boxes.map(() => [])
    let boxIdx = 0
    let top = boxes[0]!.top
    let ok = true
    for (const pieces of notePieces) {
      for (const piece of pieces) {
        if (top + piece.height > boxes[boxIdx]!.bottom + 0.01) {
          boxIdx += 1
          if (boxIdx >= boxes.length) {
            ok = false
            break
          }
          top = boxes[boxIdx]!.top
        }
        placed[boxIdx]!.push({ ...piece, x: boxes[boxIdx]!.x, top })
        top += piece.height
      }
      if (!ok) break
    }
    if (ok) return placed
  }
  return null
}

let renderQueue: Promise<unknown> = Promise.resolve()

// Render one PDF at a time: decoding/encoding image + font data in parallel
// multiplies peak memory and this pod has 384 MB.
export function renderCardPdf(input: {
  toName: string
  notes: CardNote[]
  options: CardOptions
  emojiAssets?: Map<string, CardEmojiAsset>
}): Promise<Uint8Array> {
  const job = renderQueue.then(() => renderCardPdfNow(input))
  renderQueue = job.catch(() => undefined)
  return job
}

async function renderCardPdfNow(input: {
  toName: string
  notes: CardNote[]
  options: CardOptions
  emojiAssets?: Map<string, CardEmojiAsset>
}): Promise<Uint8Array> {
  const options = input.options
  const pdf = await PDFDocument.create()
  pdf.registerFontkit(fontkit)
  pdf.setTitle('Christmas Notes card')
  pdf.setAuthor('Trulle123 card design; notes by christmas notes')
  pdf.setSubject('Card design by Trulle123, licensed under CC BY-SA 4.0')
  const font = await pdf.embedFont(fontBytes())
  const charset = new Set<number>(font.getCharacterSet())
  const style = CARD_STYLES[options.style] ?? CARD_STYLES.classic
  const isA5 = options.paper === 'a5'
  const W = isA5 ? A4_W / Math.SQRT2 : A4_W
  const H = isA5 ? A4_H / Math.SQRT2 : A4_H
  const s = W / A4_W

  // Resolve Slack emoji shortcodes through Cachet and embed the images once.
  let emojiAssets = input.emojiAssets
  if (!emojiAssets) {
    const names = new Set<string>()
    for (const note of input.notes) {
      for (const name of emojiShortcodesIn(note.body ?? '')) names.add(name)
    }
    emojiAssets = names.size > 0 ? await resolveCardEmojis(names) : new Map<string, CardEmojiAsset>()
  }
  const emoji: EmojiMap = new Map()
  for (const [name, asset] of emojiAssets) {
    try {
      const image =
        asset.format === 'jpg' ? await pdf.embedJpg(asset.bytes) : await pdf.embedPng(asset.bytes)
      emoji.set(name.toLowerCase(), { image, aspect: image.width / image.height })
    } catch (err) {
      console.error('card emoji embed failed', name, String(err))
    }
  }

  // --- page 1: back (left half) + front (right half) ---
  const page1 = pdf.addPage([W, H])
  // JPEG, not PNG: pdf-lib embeds JPEG bytes directly (DCTDecode) without
  // decoding the bitmap. Embedding the 600 DPI PNG decoded ~500 MB and got the
  // 384 MB pod OOM-killed.
  const template = await pdf.embedJpg(
    fs.readFileSync(path.join(ASSET_DIR, `template-page1-${options.resolution}.jpg`))
  )
  page1.drawImage(template, { x: 0, y: 0, width: W, height: H })
  drawBackAddress(page1, font, input.toName, senderNamesForBack(input.notes), s, H)
  if (options.foldMarks) {
    page1.drawLine({
      start: { x: W / 2, y: 0 },
      end: { x: W / 2, y: H },
      thickness: 0.5 * s,
      color: rgb(1, 1, 1),
      opacity: 0.45,
      dashArray: [4 * s, 4 * s],
    })
  }

  // --- page 2: inside double page ---
  const page2 = pdf.addPage([W, H])
  page2.drawRectangle({ x: 0, y: 0, width: W, height: H, color: rgb(...style.paper) })
  page2.drawRectangle({
    x: 20.0909 * s,
    y: H - 576.6845 * s,
    width: (821.7989 - 20.0909) * s,
    height: (576.6845 - 18.591) * s,
    borderColor: rgb(...style.border),
    borderWidth: 36 * s,
  })

  const center = W / 2
  const outerX0 = 66.09 * s
  const outerX1 = 775.8 * s
  const inner = 14 * s
  const boxes: ContentBox[] = [
    { x: outerX0, width: center - inner - outerX0, top: 66 * s, bottom: 524 * s },
    { x: center + inner, width: outerX1 - (center + inner), top: 66 * s, bottom: 524 * s },
  ]

  const baseByText: Record<CardOptions['textSize'], number> = {
    auto: 13.5,
    small: 10.5,
    medium: 13.5,
    large: 16.5,
  }
  const fitted = fitNotes(
    input.notes,
    font,
    charset,
    {
      baseSize: baseByText[options.textSize] * s,
      senderRatio: 0.82,
      showSenders: options.showSenders,
      noteStyle: options.noteStyle,
      emoji,
    },
    boxes
  )
  if (!fitted) {
    // Extreme fallback: draw whatever fits at tiny size rather than failing.
    const tiny = fitNotes(
      input.notes,
      font,
      charset,
      { baseSize: Math.max(2.6, 5.5 * s), senderRatio: 0.82, showSenders: options.showSenders, noteStyle: options.noteStyle, emoji },
      boxes
    )
    if (tiny) {
      for (let b = 0; b < boxes.length; b++) {
        for (const line of tiny[b] ?? []) drawLinePiece(page2, font, line, boxes[b]!, style, H, emoji)
      }
    }
  } else {
    for (let b = 0; b < boxes.length; b++) {
      for (const line of fitted[b] ?? []) drawLinePiece(page2, font, line, boxes[b]!, style, H, emoji)
    }
  }

  // inside credit (all pages must credit Trulle123 under CC BY-SA 4.0)
  const creditSize = 7.2 * s
  const creditText = 'Card design by Trulle123, CC BY-SA 4.0'
  const creditW = font.widthOfTextAtSize(creditText, creditSize)
  drawTextTop(page2, creditText, {
    x: outerX1 - creditW,
    top: 536 * s,
    size: creditSize,
    font,
    color: style.accent,
    pageH: H,
  })

  if (options.foldMarks) {
    page2.drawLine({
      start: { x: W / 2, y: 0 },
      end: { x: W / 2, y: H },
      thickness: 0.5 * s,
      color: rgb(0, 0, 0),
      opacity: 0.18,
      dashArray: [4 * s, 4 * s],
    })
  }

  return await pdf.save()
}

function drawSegments(
  page: PDFPage,
  font: PDFFont,
  segments: InlineSegment[],
  opts: {
    x: number
    top: number
    size: number
    color: [number, number, number]
    pageH: number
  }
): void {
  let x = opts.x
  const baseline = opts.pageH - (opts.top + opts.size * 0.78)
  for (const segment of segments) {
    if (segment.type === 'text') {
      if (!segment.text) continue
      page.drawText(segment.text, {
        x,
        y: baseline,
        size: opts.size,
        font,
        color: rgb(opts.color[0], opts.color[1], opts.color[2]),
      })
      x += font.widthOfTextAtSize(segment.text, opts.size)
    } else {
      const { width, height } = emojiBox(segment.handle, opts.size)
      page.drawImage(segment.handle.image, {
        x,
        y: opts.pageH - (opts.top + opts.size * 0.04 + height),
        width,
        height,
      })
      x += width
    }
  }
}

function drawLinePiece(
  page: PDFPage,
  font: PDFFont,
  line: PlacedLine,
  box: ContentBox,
  style: (typeof CARD_STYLES)[CardStyleName],
  pageH: number,
  _emoji: EmojiMap
): void {
  if (line.kind === 'divider') {
    const y = pageH - (line.top + line.height * 0.55)
    page.drawLine({
      start: { x: box.x, y },
      end: { x: box.x + box.width, y },
      thickness: Math.max(0.35, line.size * 0.04),
      color: rgb(...style.accent),
      opacity: 0.3,
    })
    return
  }
  if (line.kind === 'compact' && line.prefix) {
    const baseY = pageH - (line.top + line.size * 0.78)
    const pw = font.widthOfTextAtSize(line.prefix, line.size)
    page.drawText(line.prefix, {
      x: line.x,
      y: baseY,
      size: line.size,
      font,
      color: rgb(...style.accent),
    })
    drawSegments(page, font, line.segments ?? [], {
      x: line.x + pw,
      top: line.top,
      size: line.size,
      color: style.ink,
      pageH,
    })
    return
  }
  if (line.segments && line.segments.length > 0) {
    drawSegments(page, font, line.segments, {
      x: line.x,
      top: line.top,
      size: line.size,
      color: line.kind === 'sender' ? style.accent : style.ink,
      pageH,
    })
    return
  }
  if (!line.text) return
  drawTextTop(page, line.text, {
    x: line.x,
    top: line.top,
    size: line.size,
    font,
    color: line.kind === 'sender' ? style.accent : style.ink,
    pageH,
  })
}
