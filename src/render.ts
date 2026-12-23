// The one rendering path. The review preview and the delivered DM both go
// through renderBody, so reviewers approve exactly what lands.

import { escapeBody, snippet } from './escape'
import { SECTION_MAX, section, type Block } from './blocks'

const QUOTE = '> '

export function renderBody(body: string): string {
  return escapeBody(body)
}

// A long body split into quote blocks, so it reads like someone said it
// rather than like a form field. Escaped first: a quoted <!channel> is still
// a ping.
export function quotedSections(body: string): Block[] {
  // The "> " counts towards Slack's section limit, so lines are quoted (and
  // overlong ones split) before they are packed, never after: quoting a full
  // chunk afterwards pushed it past the limit and Slack refused the message.
  const room = SECTION_MAX - QUOTE.length
  const quoted = renderBody(body)
    .split('\n')
    .flatMap((line) => chunkText(line, room))
    .map((line) => `${QUOTE}${line}`)
    .join('\n')
  return chunkText(quoted).map(section)
}

// Pack rendered text into sections of at most SECTION_MAX chars, splitting on
// newlines first (escaping never introduces a newline, so a split can never
// cut an entity in half).
export function chunkText(text: string, max = SECTION_MAX): string[] {
  if (text.length <= max) return [text]
  const chunks: string[] = []
  let current = ''
  for (const line of text.split('\n')) {
    if (line.length > max) {
      // Hard-split an overlong single line.
      if (current) {
        chunks.push(current)
        current = ''
      }
      let rest = line
      while (rest.length > max) {
        chunks.push(rest.slice(0, max))
        rest = rest.slice(max)
      }
      current = rest
      continue
    }
    const candidate = current ? `${current}\n${line}` : line
    if (candidate.length > max) {
      chunks.push(current)
      current = line
    } else {
      current = candidate
    }
  }
  if (current) chunks.push(current)
  return chunks
}

// Review preview: truncate the RAW body first, then render it through the
// same function as delivery.
export function previewText(body: string, max = 500): string {
  return renderBody(snippet(body, max))
}
