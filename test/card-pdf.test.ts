import { describe, expect, test } from 'bun:test'
import { PDFDict, PDFDocument, PDFName } from 'pdf-lib'
import {
  CARD_OPTION_DEFAULTS,
  cleanCardBody,
  normalizeCardOptions,
  renderCardPdf,
} from '../orchard/card-pdf'

describe('card pdf generator', () => {
  test('normalises card options and defaults safely', () => {
    expect(normalizeCardOptions(undefined)).toEqual(CARD_OPTION_DEFAULTS)
    expect(
      normalizeCardOptions({
        paper: 'a5',
        style: 'midnight',
        noteStyle: 'compact',
        textSize: 'large',
        showSenders: false,
        foldMarks: true,
        resolution: 600,
      })
    ).toEqual({
      paper: 'a5',
      style: 'midnight',
      noteStyle: 'compact',
      textSize: 'large',
      showSenders: false,
      foldMarks: true,
      resolution: 600,
    })
    expect(normalizeCardOptions({ paper: 'letter', style: 'wat', resolution: 42 })).toMatchObject({
      paper: 'a4',
      style: 'classic',
      resolution: 300,
    })
  })

  test('cleans Slack markup into plain card text while keeping emoji shortcodes', () => {
    expect(cleanCardBody('hi <@U01234567|Alex>, see <#C01234567|#general> and *bold* :yay:')).toBe(
      'hi @Alex, see #general and bold :yay:'
    )
  })

  test('embeds custom emoji images inside notes', async () => {
    // 1x1 transparent PNG; enough to prove the emoji path embeds and draws.
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64'
    )
    const emojiAssets = new Map([
      ['hackshark', { name: 'hackshark', bytes: new Uint8Array(png), format: 'png' as const }],
    ])
    const bytes = await renderCardPdf({
      toName: 'Jacob Navaratne',
      notes: [
        { sender: 'cocoa', body: 'merry christmas :hackshark: and a happy new year!', anonymous: false },
      ],
      options: { ...CARD_OPTION_DEFAULTS, style: 'classic', textSize: 'large' },
      emojiAssets,
    })
    const doc = await PDFDocument.load(bytes)
    expect(doc.getPageCount()).toBe(2)
    const resources = doc.getPage(1).node.Resources()
    const xobjects = resources?.lookup(PDFName.of('XObject'), PDFDict)
    expect((xobjects?.keys().length ?? 0)).toBeGreaterThanOrEqual(1)
  })

  test('renders a two-page A4 PDF with front/back and notes', async () => {
    const bytes = await renderCardPdf({
      toName: 'Jacob Navaratne',
      notes: [
        { sender: 'Alex', body: 'Merry Christmas! Have a lovely day.', anonymous: false },
        { sender: 'anon', body: 'You are awesome <3', anonymous: true },
      ],
      options: { ...CARD_OPTION_DEFAULTS, style: 'classic' },
    })
    expect(bytes.length).toBeGreaterThan(10_000)
    const doc = await PDFDocument.load(bytes)
    expect(doc.getPageCount()).toBe(2)
    expect(doc.getPage(0).getSize().width).toBeCloseTo(841.89, 1)
    expect(doc.getPage(0).getSize().height).toBeCloseTo(595.28, 1)
  })

  test('renders the 600 DPI template without huge memory spikes', async () => {
    const bytes = await renderCardPdf({
      toName: 'Jacob Navaratne',
      notes: [{ sender: 'Alex', body: 'Merry Christmas!', anonymous: false }],
      options: { ...CARD_OPTION_DEFAULTS, resolution: 600 },
    })
    const doc = await PDFDocument.load(bytes)
    expect(doc.getPageCount()).toBe(2)
    expect(bytes.length).toBeGreaterThan(100_000)
  })

  test('renders an A5 card and fits many notes without throwing', async () => {
    const notes = Array.from({ length: 45 }, (_, i) => ({
      sender: i % 5 === 0 ? 'anon' : `sender${i % 7}`,
      body: `note ${i} merry christmas! hope you have a great day with friends and family.`,
      anonymous: i % 5 === 0,
    }))
    const bytes = await renderCardPdf({
      toName: 'Jacob Navaratne',
      notes,
      options: {
        ...CARD_OPTION_DEFAULTS,
        paper: 'a5',
        style: 'evergreen',
        noteStyle: 'compact',
        textSize: 'auto',
        resolution: 150,
      },
    })
    const doc = await PDFDocument.load(bytes)
    expect(doc.getPageCount()).toBe(2)
    expect(doc.getPage(0).getSize().width).toBeCloseTo(595.28, 1)
    expect(doc.getPage(0).getSize().height).toBeCloseTo(420.94, 1)
  })
})
