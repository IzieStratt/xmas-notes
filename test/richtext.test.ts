import { describe, expect, test } from 'bun:test'
import { markdownToRichText, richTextInputValue, richTextToMarkdown } from '../src/richtext'

const section = (...elements: unknown[]) => ({
  type: 'rich_text',
  elements: [{ type: 'rich_text_section', elements }],
})

describe('richTextToMarkdown', () => {
  test('passes a plain string through (plain input fallback)', () => {
    expect(richTextToMarkdown('hello')).toBe('hello')
  })

  test('returns empty text for null / undefined / junk', () => {
    expect(richTextToMarkdown(null)).toBe('')
    expect(richTextToMarkdown(undefined)).toBe('')
    expect(richTextToMarkdown(42)).toBe('')
  })

  test('plain text sections become plain markdown', () => {
    expect(richTextToMarkdown(section({ type: 'text', text: 'merry christmas' }))).toBe(
      'merry christmas'
    )
  })

  test('bold, italic, strike and code map to markdown', () => {
    expect(
      richTextToMarkdown(
        section(
          { type: 'text', text: 'bold', style: { bold: true } },
          { type: 'text', text: ' ' },
          { type: 'text', text: 'italic', style: { italic: true } },
          { type: 'text', text: ' ' },
          { type: 'text', text: 'gone', style: { strike: true } },
          { type: 'text', text: ' ' },
          { type: 'text', text: 'x = 1', style: { code: true } }
        )
      )
    ).toBe('*bold* _italic_ ~gone~ `x = 1`')
  })

  test('links, emoji and user mentions become mrkdwn entities', () => {
    expect(
      richTextToMarkdown(
        section(
          { type: 'link', url: 'https://hackclub.com', text: 'hack club' },
          { type: 'text', text: ' ' },
          { type: 'emoji', name: 'santa' },
          { type: 'text', text: ' ' },
          { type: 'user', user_id: 'U0AEYDUCLKF' }
        )
      )
    ).toBe('<https://hackclub.com|hack club> :santa: <@U0AEYDUCLKF>')
  })

  test('a link with no label uses the url as its label', () => {
    expect(richTextToMarkdown(section({ type: 'link', url: 'https://a.b' }))).toBe(
      '<https://a.b|https://a.b>'
    )
  })

  test('bulleted and numbered lists become markdown lists', () => {
    const list = (style: string) => ({
      type: 'rich_text',
      elements: [
        {
          type: 'rich_text_list',
          style,
          elements: [
            { type: 'rich_text_section', elements: [{ type: 'text', text: 'one' }] },
            { type: 'rich_text_section', elements: [{ type: 'text', text: 'two' }] },
          ],
        },
      ],
    })
    expect(richTextToMarkdown(list('bullet'))).toBe('• one\n• two')
    expect(richTextToMarkdown(list('ordered'))).toBe('1. one\n2. two')
  })

  test('preformatted blocks and quotes keep their shape', () => {
    expect(
      richTextToMarkdown({
        type: 'rich_text',
        elements: [
          { type: 'rich_text_preformatted', elements: [{ type: 'text', text: 'code here' }] },
        ],
      })
    ).toBe('```code here```')
    expect(
      richTextToMarkdown({
        type: 'rich_text',
        elements: [
          { type: 'rich_text_quote', elements: [{ type: 'text', text: 'wise words' }] },
        ],
      })
    ).toBe('> wise words')
  })

  test('multiple top level elements join with newlines', () => {
    expect(
      richTextToMarkdown({
        type: 'rich_text',
        elements: [
          { type: 'rich_text_section', elements: [{ type: 'text', text: 'first' }] },
          { type: 'rich_text_section', elements: [{ type: 'text', text: 'second' }] },
        ],
      })
    ).toBe('first\nsecond')
  })

  test('unknown leaf types keep their readable text instead of vanishing', () => {
    expect(richTextToMarkdown(section({ type: 'citation', text: 'some source' }))).toBe(
      'some source'
    )
  })

  test('round trips: markdown the note stores still renders as intended', () => {
    const md = richTextToMarkdown(
      section(
        { type: 'text', text: 'hi ' },
        { type: 'text', text: 'friend', style: { bold: true } },
        { type: 'text', text: ', ' },
        { type: 'link', url: 'https://x.y', text: 'look' }
      )
    )
    expect(md).toBe('hi *friend*, <https://x.y|look>')
  })
})

describe('prefilling the composer again', () => {
  test('one section per line, blank lines stay blank, text round trips', () => {
    const rt = markdownToRichText('hello\n\n*world*') as any
    expect(rt.type).toBe('rich_text')
    expect(rt.elements).toHaveLength(3)
    expect(rt.elements[1].elements).toEqual([])
    expect(richTextToMarkdown(rt)).toBe('hello\n\n*world*')
  })

  test('reads the rich text object Slack submits, bare or under a key', () => {
    const rich = {
      type: 'rich_text',
      elements: [
        { type: 'rich_text_section', elements: [{ type: 'text', text: 'hi there' }] },
      ],
    }
    expect(richTextInputValue(rich)).toBe('hi there')
    expect(richTextInputValue({ type: 'rich_text_input', value: rich })).toBe('hi there')
  })

  test('falls back to a plain string, and never throws on an empty field', () => {
    expect(richTextInputValue('plain fallback')).toBe('plain fallback')
    expect(richTextInputValue(undefined)).toBe('')
    expect(richTextInputValue({ type: 'rich_text_input', value: null })).toBe('')
  })
})
