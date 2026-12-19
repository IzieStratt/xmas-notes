import { describe, expect, test } from 'bun:test'
import {
  BODY_MAX,
  composeView,
  confirmBlocks,
  groupLabel,
  nameList,
  parsePlan,
  planMeta,
  recipientDm,
  retractedBlocks,
  renderDmBody,
  sendDmModal,
  threadBlocks,
  type DmPlan,
} from '../src/senddm'
import { M, fmt } from '../src/messages'
import { radio } from '../src/blocks'
import { richTextToMarkdown } from '../src/richtext'

const plan = (over: Partial<DmPlan> = {}): DmPlan => ({
  mode: 'direct',
  target: 'U0TARGET01',
  again: false,
  body: 'merry christmas',
  ...over,
})

const buttons = (blocks: any[]) =>
  blocks.flatMap((b) => (b.type === 'actions' ? b.elements : []))

describe('renderDmBody', () => {
  test('fills both placeholders, as often as they appear', () => {
    const out = renderDmBody('hi {user.name}, from {user.name} -> {user.slack}!', {
      name: 'Ada',
      slack: '<@U01>',
    })
    expect(out).toBe('hi Ada, from Ada -> <@U01>!')
  })

  test('leaves anything it does not know alone', () => {
    expect(renderDmBody('{user.id} {other} {user.name}', { name: 'Ada', slack: '<@U01>' })).toBe(
      '{user.id} {other} Ada'
    )
  })

  test('a message with no placeholders is untouched', () => {
    expect(renderDmBody('plain *mrkdwn* here', { name: 'Ada', slack: '<@U01>' })).toBe(
      'plain *mrkdwn* here'
    )
  })
})

describe('the plan between screens', () => {
  test('round trips through private_metadata', () => {
    const p = plan({
      mode: 'group',
      group: 'received_no_send',
      again: true,
      body: 'hey {user.name}',
    })
    expect(parsePlan(planMeta(p))).toEqual(p)
  })

  test('refuses metadata that is missing, broken or half filled', () => {
    expect(parsePlan('')).toBeNull()
    expect(parsePlan('not json')).toBeNull()
    expect(parsePlan(JSON.stringify({ mode: 'other', body: 'x' }))).toBeNull()
    expect(parsePlan(JSON.stringify({ mode: 'direct' }))).toBeNull()
    expect(parsePlan(JSON.stringify({ mode: 'group', body: '   ' }))).toBeNull()
    // A group plan without a group still parses: the compose screen chose it.
    expect(parsePlan(JSON.stringify({ mode: 'group', body: 'x' }))?.group).toBeUndefined()
  })
})

describe('the message the person receives', () => {
  test('the message as written, then a small "Sent by" line', () => {
    const dm = recipientDm('merry christmas', 'U0ADMIN01')
    expect(dm.blocks[0]).toEqual({
      type: 'section',
      text: { type: 'mrkdwn', text: 'merry christmas' },
    })
    expect(dm.blocks[1]).toEqual({
      type: 'context',
      elements: [{ type: 'mrkdwn', text: fmt(M.dmSentBy, { admin: 'U0ADMIN01' }) }],
    })
    expect(dm.blocks[1]!.elements[0].text).toBe('Sent by <@U0ADMIN01>')
    // The notification fallback says who sent it too.
    expect(dm.text).toContain('merry christmas')
    expect(dm.text).toContain('Sent by <@U0ADMIN01>')
  })
})

describe('the review-channel record', () => {
  test('the thread record quotes the message and carries the retract button', () => {
    const blocks = threadBlocks('U0ADMIN01', 'line one\nline two', 42)
    const text = blocks[0]!.text.text as string
    expect(text).toContain('From <@U0ADMIN01>:')
    expect(text).toContain('> line one\n> line two')
    const [btn] = buttons(blocks)
    expect(btn.action_id).toBe('admin_dm_retract')
    expect(btn.value).toBe('42')
  })

  test('a long message is cut before Slack rejects the section', () => {
    const blocks = threadBlocks('U0ADMIN01', 'x'.repeat(5000), 1)
    const text = blocks[0]!.text.text as string
    expect(text.length).toBeLessThan(3000)
    expect(text).toContain('…')
  })

  test('a retracted record keeps the message, loses the button, says so at the bottom', () => {
    const blocks = retractedBlocks('U0ADMIN01', 'the message')
    const text = blocks[0]!.text.text as string
    expect(text).toContain('> the message')
    expect(text.trimEnd().endsWith(`*${M.dmRetracted}*`)).toBe(true)
    expect(buttons(blocks)).toHaveLength(0)
  })
})

describe('nameList', () => {
  test('lists mentions and counts the rest', () => {
    expect(nameList(['U1', 'U2'])).toBe('<@U1>, <@U2>')
    const many = Array.from({ length: 30 }, (_, i) => `U${i}`)
    const text = nameList(many)
    expect(text).toContain('<@U0>')
    expect(text).toContain(fmt(M.sendDmMoreNames, { n: 5 }))
    expect(text.split('<@').length - 1).toBe(25)
  })
})

describe('screens', () => {
  test('the first screen asks for a mode and sends nothing', () => {
    const view: any = sendDmModal()
    expect(view.callback_id).toBe('admin_send_dm')
    expect(view.submit.text).toBe(M.sendDmNext)
    const mode = view.blocks.find((b: any) => b.block_id === 'block_dm_mode')
    expect(mode.element.type).toBe('radio_buttons')
    expect(mode.element.options.map((o: any) => o.value)).toEqual(['direct', 'group'])
  })

  test('the direct compose screen has a person picker and no export button', () => {
    const view: any = composeView({ mode: 'direct', body: 'hi' })
    expect(view.callback_id).toBe('admin_send_dm_compose')
    expect(view.blocks.some((b: any) => b.block_id === 'block_dm_target')).toBe(true)
    expect(view.blocks.some((b: any) => b.block_id === 'block_dm_group')).toBe(false)
    expect(buttons(view.blocks)).toHaveLength(0)
    const body = view.blocks.find((b: any) => b.block_id === 'block_dm_body')
    // Slack's own composer (toolbar and all), not a plain text box.
    expect(body.element.type).toBe('rich_text_input')
    expect(body.element.placeholder.text).toBe(M.sendDmMessagePlaceholder)
    expect(richTextToMarkdown(body.element.initial_value)).toBe('hi')
  })

  test('the group compose screen has the group, the already-DMed tick and export', () => {
    const view: any = composeView({
      mode: 'group',
      again: true,
      note: fmt(M.sendDmExported, { n: 4 }),
    })
    expect(view.blocks.some((b: any) => b.block_id === 'block_dm_group')).toBe(true)
    const tick = view.blocks.find((b: any) => b.block_id === 'block_dm_again')
    expect(tick.optional).toBe(true)
    expect(tick.element.initial_options?.map((o: any) => o.value)).toEqual(['yes'])
    const [exportBtn] = buttons(view.blocks)
    expect(exportBtn.action_id).toBe('admin_dm_export')
    // The confirmation line sits under the controls as context, not an error.
    expect(view.blocks.at(-1)!.type).toBe('context')
    expect(view.blocks.at(-1)!.elements[0].text).toContain('4')
  })

  test('the confirm screen says who, what, and asks', () => {
    const one = confirmBlocks(plan(), { names: '<@U0TARGET01>', count: 1 })
    expect(one[0]!.text.text).toBe(fmt(M.sendDmConfirmOne, { names: '<@U0TARGET01>' }))
    expect(one[0]!.text.text).toContain('<@U0TARGET01>')
    expect(one[0]!.text.text).toContain('direct')
    expect(one[1]!.text.text).toContain('merry christmas')
    expect(one.at(-1)!.text.text).toBe(M.sendDmConfirmAsk)

    const group = confirmBlocks(plan({ mode: 'group', group: 'received_no_send' }), {
      names: '<@U1>, <@U2>',
      count: 2,
    })
    expect(group[0]!.text.text).toBe(fmt(M.sendDmConfirmGroup, { n: 2, names: '<@U1>, <@U2>' }))
    expect(group[0]!.text.text).toContain('2')
  })

  test('the filled-in example only appears when there is something to fill in', () => {
    const withExample = confirmBlocks(plan({ body: 'hi {user.name}' }), {
      names: '<@U1>',
      count: 1,
      example: { name: 'Ada', body: 'hi Ada' },
    })
    expect(withExample).toHaveLength(4)
    expect(withExample[2]!.text.text).toBe(fmt(M.sendDmConfirmExample, { name: 'Ada', body: 'hi Ada' }))
    expect(withExample[2]!.text.text).toContain('Ada')

    const plain = confirmBlocks(plan(), { names: '<@U1>', count: 1 })
    expect(plain).toHaveLength(3)
    expect(
      plain
        .map((b) => b.text.text)
        .join(' ')
        .includes('Ada')
    ).toBe(false)
  })
})

describe('limits and labels', () => {
  test('the message cap matches what the compose screen validates', () => {
    expect(BODY_MAX).toBe(2000)
  })

  test('the only group resolves to its label, an unknown key falls back to itself', () => {
    expect(groupLabel('received_no_send')).toBe(M.sendDmGroupReceivedNoSend)
    expect(groupLabel('nonsense')).toBe('nonsense')
  })
})

// Slack validates a preselected option against the whole option schema. A
// bare { value } makes views.open answer "missing required field: text" and
// the modal silently never opens: no error reaches the person clicking, which
// is exactly how the Send DM button died.
describe('preselected options carry their text', () => {
  const options = [
    { text: 'one person', value: 'direct' },
    { text: 'a whole group', value: 'group' },
  ]

  test('the radio helper resolves the whole option, not just the value', () => {
    const block: any = radio({ action_id: 'mode', options, initial: 'group' })
    expect(block.initial_option).toEqual({
      text: { type: 'plain_text', text: 'a whole group', emoji: true },
      value: 'group',
    })
  })

  test('no preselection means no initial_option at all', () => {
    const block: any = radio({ action_id: 'mode', options })
    expect('initial_option' in block).toBe(false)
  })

  test('every Send DM screen sends Slack the full option object', () => {
    const views = [
      sendDmModal(),
      composeView({ mode: 'direct' }),
      composeView({ mode: 'group', again: true }),
    ]
    const seen: any[] = []
    const walk = (node: unknown) => {
      if (Array.isArray(node)) return node.forEach(walk)
      if (!node || typeof node !== 'object') return
      const obj = node as Record<string, unknown>
      if (obj.initial_option) seen.push(obj.initial_option)
      if (Array.isArray(obj.initial_options)) seen.push(...obj.initial_options)
      Object.values(obj).forEach(walk)
    }
    views.forEach(walk)
    expect(seen.length).toBeGreaterThan(0)
    for (const option of seen) expect(typeof option.text?.text).toBe('string')
  })
})
