import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import {
  BODY_MAX,
  adminDmEditModal,
  composeView,
  confirmBlocks,
  drainDmQueue,
  enqueueSendDm,
  exportMessage,
  fixBrokenDmBody,
  groupLabel,
  groupRecipients,
  mentionChunks,
  nameList,
  parsePlan,
  planMeta,
  recipientDm,
  retractedBlocks,
  renderDmBody,
  runSendDm,
  sendDmModal,
  submitAdminDmEdit,
  submitSendDmCompose,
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
  test('lists every mention, with no cap', () => {
    expect(nameList(['U1', 'U2'])).toBe('<@U1>, <@U2>')
    const many = Array.from({ length: 300 }, (_, i) => `U${i}`)
    const text = nameList(many)
    expect(text.split('<@').length - 1).toBe(300)
  })

  test('long lists split into section-sized pieces without losing a name', () => {
    const many = Array.from({ length: 400 }, (_, i) => `U${String(i).padStart(9, '0')}`)
    const chunks = mentionChunks(many)
    expect(chunks.length).toBeGreaterThan(1)
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(2600)
    expect(chunks.join(', ')).toBe(nameList(many))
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
    const one = confirmBlocks(plan(), { ids: ['U0TARGET01'] })
    expect(one[0]!.text.text).toBe(fmt(M.sendDmConfirmOne, { names: '<@U0TARGET01>' }))
    expect(one[0]!.text.text).toContain('<@U0TARGET01>')
    expect(one[0]!.text.text).toContain('direct')
    expect(one[1]!.text.text).toContain('merry christmas')
    expect(one.at(-1)!.text.text).toBe(M.sendDmConfirmAsk)

    const group = confirmBlocks(plan({ mode: 'group', group: 'received_no_send' }), {
      ids: ['U1', 'U2'],
    })
    expect(group[0]!.text.text).toBe(fmt(M.sendDmConfirmGroup, { n: 2, names: '<@U1>, <@U2>' }))
    expect(group[0]!.text.text).toContain('2')
  })

  test('the confirm screen lists the whole group, every one a mention', () => {
    const ids = Array.from({ length: 400 }, (_, i) => `U${String(i).padStart(9, '0')}`)
    const blocks = confirmBlocks(plan({ mode: 'group', group: 'received_no_send' }), { ids })
    const text = blocks.map((b) => b.text.text).join('\n')
    for (const id of ids) expect(text).toContain(`<@${id}>`)
    expect(text).toContain(fmt(M.sendDmConfirmGroupLead, { n: 400 }))
    expect(text).not.toContain('more')
    for (const b of blocks) expect(b.text.text.length).toBeLessThanOrEqual(3000)
    expect(blocks.at(-1)!.text.text).toBe(M.sendDmConfirmAsk)
  })

  test('the filled-in example only appears when there is something to fill in', () => {
    const withExample = confirmBlocks(plan({ body: 'hi {user.name}' }), {
      ids: ['U1'],
      example: { name: 'Ada', body: 'hi Ada' },
    })
    expect(withExample).toHaveLength(4)
    expect(withExample[2]!.text.text).toBe(fmt(M.sendDmConfirmExample, { name: 'Ada', body: 'hi Ada' }))
    expect(withExample[2]!.text.text).toContain('Ada')

    const plain = confirmBlocks(plan(), { ids: ['U1'] })
    expect(plain).toHaveLength(3)
    expect(
      plain
        .map((b) => b.text.text)
        .join(' ')
        .includes('Ada')
    ).toBe(false)
  })
})

describe('the export list', () => {
  test('shows everyone as mentions, then their ids for copying', () => {
    const msg = exportMessage(['U1', 'U2'], 'received_no_send')
    const text = msg.blocks.map((b) => b.text.text).join('\n')
    expect(text).toContain('<@U1>, <@U2>')
    expect(text).toContain('```\nU1\nU2\n```')
    expect(text).toContain(groupLabel('received_no_send'))
    expect(msg.text).toContain('<@U1>')
  })

  test('long export lists split without losing anyone', () => {
    const ids = Array.from({ length: 300 }, (_, i) => `U${String(i).padStart(9, '0')}`)
    const msg = exportMessage(ids, 'received_no_send')
    const text = msg.blocks.map((b) => b.text.text).join('\n')
    for (const id of ids) expect(text).toContain(`<@${id}>`)
    const codeLines = msg.blocks
      .map((b) => b.text.text)
      .filter((t) => t.startsWith('```'))
      .flatMap((t) => t.replace(/^```\n/, '').replace(/\n```$/, '').split('\n'))
    expect(codeLines).toEqual(ids)
    for (const b of msg.blocks) expect(b.text.text.length).toBeLessThanOrEqual(3000)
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

// Just enough of D1's surface for a real in-memory SQLite database to stand
// in for it while the group query runs.
function d1Shim(sqlite: Database): any {
  return {
    prepare(sql: string) {
      let params: unknown[] = []
      const stmt: any = {
        bind(...p: unknown[]) {
          params = p
          return stmt
        },
        async all() {
          return { results: sqlite.query(sql).all(...(params as any[])) }
        },
        async first() {
          return sqlite.query(sql).get(...(params as any[])) ?? null
        },
        async run() {
          const r = sqlite.query(sql).run(...(params as any[])) as any
          return {
            meta: {
              changes: r?.changes ?? 0,
              last_row_id: Number(r?.lastInsertRowid ?? 0),
            },
          }
        },
      }
      return stmt
    },
  }
}

describe('who the group includes', () => {
  const setup = () => {
    const sqlite = new Database(':memory:')
    sqlite.run(
      `CREATE TABLE notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sender_id TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL,
        demo INTEGER NOT NULL DEFAULT 0
      )`
    )
    sqlite.run(
      `CREATE TABLE people (
        user_id TEXT PRIMARY KEY,
        opted_out INTEGER NOT NULL DEFAULT 0,
        banned INTEGER NOT NULL DEFAULT 0,
        demo INTEGER NOT NULL DEFAULT 0
      )`
    )
    sqlite.run(
      `CREATE TABLE admin_dms (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        admin_id TEXT NOT NULL,
        recipient_id TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'direct',
        group_key TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        dm_channel TEXT NOT NULL,
        dm_ts TEXT NOT NULL,
        review_channel TEXT NOT NULL,
        review_ts TEXT NOT NULL,
        thread_ts TEXT NOT NULL DEFAULT '',
        retracted_at TEXT,
        created_at TEXT NOT NULL
      )`
    )
    const note = (sender: string, recipient: string, status: string, demo = 0) =>
      sqlite
        .prepare(
          'INSERT INTO notes (sender_id, recipient_id, body, status, demo) VALUES (?, ?, ?, ?, ?)'
        )
        .run(sender, recipient, 'x', status, demo)
    // R1: approved (the normal state before Christmas Day) and sent nothing.
    note('X1', 'R1', 'approved')
    // R2: already delivered, sent nothing.
    note('X2', 'R2', 'sent')
    // R3: got an approved note, but has a pending note of their own.
    note('X3', 'R3', 'approved')
    note('R3', 'X1', 'pending')
    // R4: got an approved note; their only attempt was rejected.
    note('X4', 'R4', 'approved')
    note('R4', 'X1', 'rejected')
    // R5: only a pending note, not approved yet.
    note('X5', 'R5', 'pending')
    // R6 opted out, R7 is banned.
    note('X6', 'R6', 'approved')
    sqlite.prepare('INSERT INTO people (user_id, opted_out) VALUES (?, 1)').run('R6')
    note('X7', 'R7', 'approved')
    sqlite.prepare('INSERT INTO people (user_id, banned) VALUES (?, 1)').run('R7')
    // R8: demo note, not a real one.
    note('X8', 'R8', 'approved', 1)
    // R9: already DMed about this group.
    note('X9', 'R9', 'approved')
    sqlite
      .prepare(
        `INSERT INTO admin_dms (admin_id, recipient_id, mode, group_key, body, dm_channel, dm_ts, review_channel, review_ts, created_at)
         VALUES ('ADMIN', 'R9', 'group', 'received_no_send', 'x', 'D', '1', 'C', '1', 't')`
      )
      .run()
    // R10: got a real approved note; their only sent note was a demo one.
    note('X10', 'R10', 'approved')
    note('R10', 'X1', 'sent', 1)
    return { sqlite, env: { DB: d1Shim(sqlite) } as any }
  }

  test('approved notes count before Christmas, pending/rejected/demo do not', async () => {
    const { env } = setup()
    const ids = await groupRecipients(env, 'received_no_send', false)
    expect(ids.sort()).toEqual(['R1', 'R10', 'R2', 'R4'])
  })

  test('ticking "already messaged" brings back the ones this group DMed before', async () => {
    const { env } = setup()
    const ids = await groupRecipients(env, 'received_no_send', true)
    expect(ids.sort()).toEqual(['R1', 'R10', 'R2', 'R4', 'R9'])
  })

  test('an unknown group key matches nobody', async () => {
    const { env } = setup()
    expect(await groupRecipients(env, 'nonsense', true)).toEqual([])
  })
})

describe('opting out stops DMs, even from an admin', () => {
  const setup = () => {
    const sqlite = new Database(':memory:')
    sqlite.run(`CREATE TABLE people (
      user_id TEXT PRIMARY KEY,
      first_seen TEXT NOT NULL DEFAULT '',
      opted_out INTEGER NOT NULL DEFAULT 0,
      opted_out_at TEXT,
      banned INTEGER NOT NULL DEFAULT 0,
      banned_at TEXT,
      banned_by TEXT,
      banned_reason TEXT,
      is_admin INTEGER NOT NULL DEFAULT 0,
      home_tab TEXT NOT NULL DEFAULT 'notes',
      demo INTEGER NOT NULL DEFAULT 0,
      demo_by TEXT,
      demo_at TEXT
    )`)
    sqlite.run(`CREATE TABLE audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT,
      detail TEXT,
      created_at TEXT NOT NULL
    )`)
    sqlite
      .prepare('INSERT INTO people (user_id, opted_out) VALUES (?, 1)')
      .run('UOPT')
    const env = {
      DB: d1Shim(sqlite),
      OWNER_ID: 'UADMIN',
      SLACK_BOT_TOKEN: 'x',
      REVIEW_CHANNEL_ID: 'C1',
    } as any
    return { sqlite, env }
  }

  const composePayload = (target: string) => ({
    user: { id: 'UADMIN' },
    view: {
      state: {
        values: {
          block_dm_target: { target: { selected_user: target } },
          block_dm_body: {
            body: {
              type: 'rich_text',
              elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'hi' }] }],
            },
          },
        },
      },
    },
  })

  test('the compose screen refuses an opted-out person', async () => {
    const { env } = setup()
    const out = await submitSendDmCompose(env, composePayload('UOPT'))
    expect(out.response_action).toBe('errors')
    expect((out as any).errors.block_dm_target).toBe(
      fmt(M.errSendDmOptedOut, { name: '<@UOPT>' })
    )
  })

  test('even a direct send from the owner sends nothing to someone opted out', async () => {
    const { env } = setup()
    const calls: { url: string; body: any }[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input)
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null })
      const data = url.endsWith('/conversations.open')
        ? { ok: true, channel: { id: 'DADMIN' } }
        : { ok: true, ts: '1' }
      return new Response(JSON.stringify(data), { status: 200 })
    }) as any
    try {
      await runSendDm(env, 'UADMIN', plan({ mode: 'direct', target: 'UOPT' }))
    } finally {
      globalThis.fetch = realFetch
    }
    // No thread, no review post, no DM to UOPT: only the admin summary.
    const posts = calls.filter((c) => c.url.endsWith('/chat.postMessage'))
    expect(posts).toHaveLength(1)
    expect(posts[0]!.body.channel).toBe('DADMIN')
    expect(posts[0]!.body.text).toBe(fmt(M.sendDmOptedOut, { n: 1 }))
    const opens = calls.filter((c) => c.url.endsWith('/conversations.open'))
    expect(opens.map((c) => c.body.users[0])).toEqual(['UADMIN'])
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

describe('the DM queue sends slowly without duplicating', () => {
  const setup = () => {
    const sqlite = new Database(':memory:')
    sqlite.run(`CREATE TABLE people (
      user_id TEXT PRIMARY KEY,
      first_seen TEXT NOT NULL DEFAULT '',
      opted_out INTEGER NOT NULL DEFAULT 0,
      opted_out_at TEXT,
      banned INTEGER NOT NULL DEFAULT 0,
      banned_at TEXT,
      banned_by TEXT,
      banned_reason TEXT,
      is_admin INTEGER NOT NULL DEFAULT 0,
      home_tab TEXT NOT NULL DEFAULT 'notes',
      demo INTEGER NOT NULL DEFAULT 0,
      demo_by TEXT,
      demo_at TEXT
    )`)
    sqlite.run(`CREATE TABLE audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT,
      detail TEXT,
      created_at TEXT NOT NULL
    )`)
    sqlite.run(`CREATE TABLE notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender_id TEXT NOT NULL,
      recipient_id TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL,
      demo INTEGER NOT NULL DEFAULT 0
    )`)
    const note = sqlite.prepare(
      'INSERT INTO notes (sender_id, recipient_id, body, status) VALUES (?, ?, ?, ?)'
    )
    note.run('X1', 'U1', 'x', 'approved')
    note.run('X2', 'U2', 'x', 'approved')
    note.run('X3', 'U3', 'x', 'approved')
    const calls: { method: string; body: any }[] = []
    let ts = 100
    let historyMessages: any[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input)
      const method = url.split('/api/')[1]?.split('?')[0] ?? url
      const body = init?.body
        ? JSON.parse(String(init.body))
        : Object.fromEntries(new URL(url).searchParams)
      calls.push({ method, body })
      let data: any = { ok: true }
      if (method === 'conversations.open') data = { ok: true, channel: { id: `D-${body.users[0]}` } }
      else if (method === 'conversations.history') data = { ok: true, messages: historyMessages }
      else if (method === 'chat.postMessage') {
        ts += 1
        data = { ok: true, ts: String(ts) }
      }
      return new Response(JSON.stringify(data), { status: 200 })
    }) as any
    const env = {
      DB: d1Shim(sqlite),
      OWNER_ID: 'UADMIN',
      SLACK_BOT_TOKEN: 'x',
      REVIEW_CHANNEL_ID: 'C1',
    } as any
    return {
      sqlite,
      env,
      calls,
      setHistory: (m: any[]) => {
        historyMessages = m
      },
      restore: () => {
        globalThis.fetch = realFetch
      },
    }
  }

  test('a group drains across ticks, finishes with one summary, nobody twice', async () => {
    const h = setup()
    try {
      const p: DmPlan = {
        mode: 'group',
        group: 'received_no_send',
        again: false,
        body: 'hi {user.slack}',
      }
      const { ids } = await enqueueSendDm(h.env, 'UADMIN', p)
      expect(ids.sort()).toEqual(['U1', 'U2', 'U3'])
      // budget of 4 = exactly one person's worth of Slack calls
      await drainDmQueue(h.env, { budget: 4, maxMs: 5000 })
      expect(
        h.calls.filter((c) => c.method === 'chat.postMessage' && c.body.channel.startsWith('D-U') && c.body.channel !== 'D-UADMIN').length
      ).toBe(1)
      expect(
        h.calls.filter((c) => c.method === 'chat.postMessage' && c.body.channel === 'C1').length
      ).toBe(2)
      await drainDmQueue(h.env, { budget: 4, maxMs: 5000 })
      await drainDmQueue(h.env, { budget: 20, maxMs: 5000 })
      const dmPosts = h.calls.filter(
        (c) => c.method === 'chat.postMessage' && c.body.channel.startsWith('D-U') && c.body.channel !== 'D-UADMIN'
      )
      expect(dmPosts.map((c) => c.body.channel).sort()).toEqual(['D-U1', 'D-U2', 'D-U3'])
      // review channel: line + thread per person = 6, then one summary DM
      expect(
        h.calls.filter((c) => c.method === 'chat.postMessage' && c.body.channel === 'C1').length
      ).toBe(6)
      const adminPosts = h.calls.filter(
        (c) => c.method === 'chat.postMessage' && c.body.channel === 'D-UADMIN'
      )
      expect(adminPosts.length).toBe(1)
      expect(adminPosts[0]!.body.text).toBe(fmt(M.sendDmDoneGroup, { n: 3 }))
      const dms = h.sqlite.query('SELECT COUNT(*) AS n FROM admin_dms').get() as any
      expect(dms.n).toBe(3)
      // one more drain sends nothing at all
      const before = h.calls.length
      await drainDmQueue(h.env, { budget: 40, maxMs: 5000 })
      expect(h.calls.length).toBe(before)
    } finally {
      h.restore()
    }
  })

  test('a row that stopped after the DM was posted resumes without a second DM', async () => {
    const h = setup()
    try {
      await drainDmQueue(h.env, { budget: 0, maxMs: 1000 }) // creates the tables
      h.sqlite
        .prepare(
          `INSERT INTO admin_dm_batches (id, admin_id, mode, target, created_at)
           VALUES ('B1', 'UADMIN', 'group', 'received_no_send', 't')`
        )
        .run()
      h.sqlite
        .prepare(
          `INSERT INTO admin_dm_queue
             (batch_id, admin_id, recipient_id, mode, group_key, template, status, rendered, dm_channel, created_at, updated_at)
           VALUES ('B1', 'UADMIN', 'U1', 'group', 'received_no_send', 'hi {user.slack}', 'dming', 'hi <@U1>', 'D-U1', 't', 't')`
        )
        .run()
      h.setHistory([
        { ts: '999.1', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'hi <@U1>' } }] },
      ])
      await drainDmQueue(h.env, { budget: 20, maxMs: 5000 })
      // the DM is already in their history: no second copy is posted
      expect(
        h.calls.filter((c) => c.method === 'chat.postMessage' && c.body.channel === 'D-U1')
      ).toHaveLength(0)
      expect(
        h.calls.some((c) => c.method === 'conversations.history' && c.body.channel === 'D-U1')
      ).toBe(true)
      // the review thread is completed and the record keeps the existing ts
      expect(
        h.calls.filter((c) => c.method === 'chat.postMessage' && c.body.channel === 'C1').length
      ).toBe(2)
      const row = h.sqlite
        .query('SELECT dm_ts, status FROM admin_dm_queue WHERE recipient_id = ?')
        .get('U1') as any
      expect(row.dm_ts).toBe('999.1')
      expect(row.status).toBe('done')
      const rec = h.sqlite.query('SELECT dm_ts FROM admin_dms').get() as any
      expect(rec.dm_ts).toBe('999.1')
    } finally {
      h.restore()
    }
  })
})

describe('fixing a mistyped placeholder', () => {
  test('turns the literal typo into the real mention for that person', () => {
    expect(fixBrokenDmBody(':hiiiii: (user.slack}\nhello', 'U07EB2Y76DP')).toBe(
      ':hiiiii: <@U07EB2Y76DP>\nhello'
    )
    expect(fixBrokenDmBody('hi {user.slack}', 'U1')).toBe('hi <@U1>')
    expect(fixBrokenDmBody('already fine <@U1>', 'U1')).toBe('already fine <@U1>')
  })

  test('an updated thread record carries the note and keeps the retract button', () => {
    const blocks = threadBlocks('U0ADMIN01', 'new body', 7, M.dmResentNote)
    const text = blocks[0]!.text.text as string
    expect(text).toContain('> new body')
    expect(text).toContain(`_${M.dmResentNote}_`)
    const [btn] = buttons(blocks)
    expect(btn.action_id).toBe('admin_dm_retract')
    expect(btn.value).toBe('7')
    const plain = threadBlocks('U0ADMIN01', 'new body', 7)
    expect(plain[0]!.text.text as string).not.toContain('_')
  })
})

describe('editing a sent DM in place', () => {
  const setup = () => {
    const sqlite = new Database(':memory:')
    sqlite.run(`CREATE TABLE people (
      user_id TEXT PRIMARY KEY,
      first_seen TEXT NOT NULL DEFAULT '',
      opted_out INTEGER NOT NULL DEFAULT 0,
      opted_out_at TEXT,
      banned INTEGER NOT NULL DEFAULT 0,
      banned_at TEXT,
      banned_by TEXT,
      banned_reason TEXT,
      is_admin INTEGER NOT NULL DEFAULT 0,
      home_tab TEXT NOT NULL DEFAULT 'notes',
      demo INTEGER NOT NULL DEFAULT 0,
      demo_by TEXT,
      demo_at TEXT
    )`)
    sqlite.run(`CREATE TABLE audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT,
      detail TEXT,
      created_at TEXT NOT NULL
    )`)
    sqlite.run(`CREATE TABLE admin_dms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_id TEXT NOT NULL,
      recipient_id TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'direct',
      group_key TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      dm_channel TEXT NOT NULL,
      dm_ts TEXT NOT NULL,
      review_channel TEXT NOT NULL,
      review_ts TEXT NOT NULL,
      thread_ts TEXT NOT NULL DEFAULT '',
      retracted_at TEXT,
      created_at TEXT NOT NULL
    )`)
    sqlite
      .prepare(
        `INSERT INTO admin_dms (admin_id, recipient_id, mode, body, dm_channel, dm_ts, review_channel, review_ts, thread_ts, created_at)
         VALUES ('UADMIN', 'U1', 'group', 'old text', 'DU1', '111.1', 'C1', '222.1', '333.1', 't')`
      )
      .run()
    const env = { DB: d1Shim(sqlite), OWNER_ID: 'UADMIN', SLACK_BOT_TOKEN: 'x', REVIEW_CHANNEL_ID: 'C1' } as any
    const updates: any[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input)
      if (url.endsWith('/chat.update')) updates.push(JSON.parse(String(init.body)))
      return new Response(JSON.stringify({ ok: true, ts: '111.1' }), { status: 200 })
    }) as any
    return { sqlite, env, updates, restore: () => { globalThis.fetch = realFetch } }
  }

  const editPayload = (text: string) => ({
    user: { id: 'UADMIN' },
    view: {
      private_metadata: '1',
      state: {
        values: {
          block_dm_edit: {
            body: {
              type: 'rich_text',
              elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text }] }],
            },
          },
        },
      },
    },
  })

  test('the edit modal prefills the current message in Slack\'s composer', async () => {
    const h = setup()
    try {
      const view: any = await adminDmEditModal(h.env, 1)
      expect(view.callback_id).toBe('admin_dm_edit')
      expect(view.title.text).toBe(M.dmEditModalTitle)
      const body = view.blocks.find((b: any) => b.block_id === 'block_dm_edit')
      expect(body.element.type).toBe('rich_text_input')
      expect(richTextToMarkdown(body.element.initial_value)).toBe('old text')
    } finally {
      h.restore()
    }
  })

  test('saving updates the DM in place (chat.update, same ts) and the review thread', async () => {
    const h = setup()
    try {
      const out = await submitAdminDmEdit(h.env, editPayload('new text'))
      expect(out).toEqual({})
      const dmUpdate = h.updates.find((u) => u.channel === 'DU1')
      const threadUpdate = h.updates.find((u) => u.channel === 'C1')
      expect(dmUpdate.ts).toBe('111.1')
      expect(dmUpdate.blocks[0].text.text).toBe('new text')
      expect(dmUpdate.blocks[1].elements[0].text).toBe('Sent by <@UADMIN>')
      expect(threadUpdate.ts).toBe('333.1')
      expect(threadUpdate.blocks[0].text.text).toContain('> new text')
      expect(threadUpdate.blocks[0].text.text).toContain(M.dmEditedNote)
      const row = h.sqlite.query('SELECT body, dm_ts FROM admin_dms WHERE id = 1').get() as any
      expect(row.body).toBe('new text')
      expect(row.dm_ts).toBe('111.1')
      const audit = h.sqlite.query("SELECT action FROM audit WHERE action = 'dm.edit'").get() as any
      expect(audit.action).toBe('dm.edit')
    } finally {
      h.restore()
    }
  })

  test('empty text is refused and a retracted DM cannot be edited', async () => {
    const h = setup()
    try {
      const empty = await submitAdminDmEdit(h.env, editPayload('   '))
      expect(empty).toEqual({ response_action: 'errors', errors: { block_dm_edit: M.errSendDmBody } })
      h.sqlite.prepare("UPDATE admin_dms SET retracted_at = 'now' WHERE id = 1").run()
      const gone = await submitAdminDmEdit(h.env, editPayload('new text'))
      expect(gone).toEqual({
        response_action: 'errors',
        errors: { block_dm_edit: M.errDmEditGone },
      })
      expect(h.updates).toHaveLength(0)
    } finally {
      h.restore()
    }
  })
})
