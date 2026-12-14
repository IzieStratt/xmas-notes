// `/send-note` and `/send-note @someone`. Slack sends mentions either as
// <@U123|name> or as bare text, so both shapes are accepted; anything else
// just opens the modal with the picker empty.

const MENTION = /^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>$/
const BARE_ID = /^[UW][A-Z0-9]{8,}$/

export function parseSlashRecipient(text: string | null | undefined): string | undefined {
  const input = (text ?? '').trim()
  if (input === '') return undefined
  const mention = input.match(MENTION)
  if (mention) return mention[1]
  if (BARE_ID.test(input)) return input
  return undefined
}
