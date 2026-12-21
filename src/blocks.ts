// Hand-built Block Kit JSON. Limits live here as named constants so the
// tests can assert against them.

export type Block = Record<string, any>

export const SECTION_MAX = 3000
export const MESSAGE_BLOCKS_MAX = 50
export const MODAL_BLOCKS_MAX = 100
export const MODAL_TITLE_MAX = 24

export function section(text: string): Block {
  return { type: 'section', text: { type: 'mrkdwn', text } }
}

// A two-column grid of short label/value pairs: the fastest way to show six
// numbers without six paragraphs.
export function sectionFields(...texts: string[]): Block {
  return { type: 'section', fields: texts.map((t) => ({ type: 'mrkdwn', text: t })) }
}

export function context(...texts: string[]): Block {
  return {
    type: 'context',
    elements: texts.map((t) => ({ type: 'mrkdwn', text: t })),
  }
}

export function imageBlock(url: string, alt: string): Block {
  return { type: 'image', image_url: url, alt_text: alt }
}

export function fileInput(opts: {
  action_id: string
  max_files?: number
  filetypes?: string[]
}): Block {
  const el: Block = { type: 'file_input', action_id: opts.action_id }
  if (opts.max_files) el.max_files = opts.max_files
  if (opts.filetypes) el.filetypes = opts.filetypes
  return el
}

export function divider(): Block {
  return { type: 'divider' }
}

export function header(text: string): Block {
  return { type: 'header', text: { type: 'plain_text', text, emoji: true } }
}

export function button(opts: {
  action_id: string
  text: string
  style?: 'primary' | 'danger'
  value?: string
  url?: string
  // Slack's own "are you sure?" dialog, shown before the click is sent.
  confirm?: { title: string; text: string; confirm: string; deny: string }
}): Block {
  const el: Block = {
    type: 'button',
    text: { type: 'plain_text', text: opts.text, emoji: true },
    action_id: opts.action_id,
  }
  if (opts.style) el.style = opts.style
  if (opts.value !== undefined) el.value = opts.value
  if (opts.url) el.url = opts.url
  if (opts.confirm) {
    el.confirm = {
      title: { type: 'plain_text', text: opts.confirm.title },
      text: { type: 'mrkdwn', text: opts.confirm.text },
      confirm: { type: 'plain_text', text: opts.confirm.confirm },
      deny: { type: 'plain_text', text: opts.confirm.deny },
      style: opts.style === 'danger' ? 'danger' : 'primary',
    }
  }
  return el
}

export function actions(...elements: Block[]): Block {
  return { type: 'actions', elements }
}

export function input(opts: {
  block_id: string
  label: string
  element: Block
  hint?: string
  optional?: boolean
}): Block {
  const el: Block = {
    type: 'input',
    block_id: opts.block_id,
    label: { type: 'plain_text', text: opts.label, emoji: true },
    element: opts.element,
  }
  if (opts.hint) el.hint = { type: 'plain_text', text: opts.hint, emoji: true }
  if (opts.optional) el.optional = true
  return el
}

export function plainTextInput(opts: {
  action_id: string
  placeholder?: string
  initial_value?: string
  multiline?: boolean
  max_length?: number
}): Block {
  const el: Block = {
    type: 'plain_text_input',
    action_id: opts.action_id,
  }
  if (opts.placeholder) el.placeholder = { type: 'plain_text', text: opts.placeholder, emoji: true }
  if (opts.initial_value !== undefined) el.initial_value = opts.initial_value
  if (opts.multiline) el.multiline = true
  if (opts.max_length) el.max_length = opts.max_length
  return el
}

// The WYSIWYG composer: bold/italic/link toolbar, exactly Slack's own writing
// experience. Its submitted value is a rich text object, not a string, so the
// caller runs it through richTextToMarkdown.
export function richTextInput(opts: {
  action_id: string
  placeholder?: string
  min_lines?: number
  max_lines?: number
  initial_value?: unknown
}): Block {
  const el: Block = {
    type: 'rich_text_input',
    action_id: opts.action_id,
  }
  if (opts.placeholder) el.placeholder = { type: 'plain_text', text: opts.placeholder, emoji: true }
  if (opts.min_lines) el.min_lines = opts.min_lines
  if (opts.max_lines) el.max_lines = opts.max_lines
  if (opts.initial_value !== undefined) el.initial_value = opts.initial_value
  return el
}

export function usersSelect(opts: {
  action_id: string
  placeholder?: string
  initial_user?: string
}): Block {
  const el: Block = { type: 'users_select', action_id: opts.action_id }
  if (opts.placeholder) el.placeholder = { type: 'plain_text', text: opts.placeholder, emoji: true }
  if (opts.initial_user) el.initial_user = opts.initial_user
  return el
}

// Pick several people at once (the sender allow-list).
export function usersMultiSelect(opts: {
  action_id: string
  placeholder?: string
  initial_users?: string[]
  max_selected_items?: number
}): Block {
  const el: Block = { type: 'multi_users_select', action_id: opts.action_id }
  if (opts.placeholder) el.placeholder = { type: 'plain_text', text: opts.placeholder, emoji: true }
  if (opts.initial_users && opts.initial_users.length > 0) el.initial_users = opts.initial_users
  if (opts.max_selected_items) el.max_selected_items = opts.max_selected_items
  return el
}

export function radio(opts: {
  action_id: string
  options: { text: string; value: string }[]
  initial?: string
}): Block {
  const options = opts.options.map((o) => ({
    text: { type: 'plain_text', text: o.text, emoji: true },
    value: o.value,
  }))
  const initial = opts.initial ? options.find((o) => o.value === opts.initial) : undefined
  return {
    type: 'radio_buttons',
    action_id: opts.action_id,
    options,
    // Slack validates initial_option against the full option schema, so the
    // text has to travel with it: a bare { value } makes views.open fail with
    // "missing required field: text" and the modal never opens.
    ...(initial ? { initial_option: initial } : {}),
  }
}

// Pick one option from a fixed list (the DM groups).
export function staticSelect(opts: {
  action_id: string
  options: { text: string; value: string }[]
  initial?: string
}): Block {
  const options = opts.options.map((o) => ({
    text: { type: 'plain_text', text: o.text, emoji: true },
    value: o.value,
  }))
  const initial = opts.initial ? options.find((o) => o.value === opts.initial) : undefined
  return {
    type: 'static_select',
    action_id: opts.action_id,
    options,
    ...(initial ? { initial_option: initial } : {}),
  }
}

// Several on/off switches in one block: one tick per setting instead of one
// radio pair each, which halves the height of a settings modal.
export function checkboxes(opts: {
  action_id: string
  options: { text: string; value: string }[]
  initial?: string[]
}): Block {
  const el: Block = {
    type: 'checkboxes',
    action_id: opts.action_id,
    options: opts.options.map((o) => ({
      text: { type: 'plain_text', text: o.text, emoji: true },
      value: o.value,
    })),
  }
  const initial = opts.options.filter((o) => opts.initial?.includes(o.value))
  if (initial.length > 0) {
    el.initial_options = initial.map((o) => ({
      text: { type: 'plain_text', text: o.text, emoji: true },
      value: o.value,
    }))
  }
  return el
}

// Pick a date and time in a calendar instead of pasting an ISO string.
// Takes milliseconds (what Date.parse gives) and sends Slack's seconds.
// NOTE: the element type is 'datetimepicker' with no underscore, and it has
// no placeholder field (sending either makes views.open fail outright).
export function datetimePicker(opts: {
  action_id: string
  initial?: number // ms since epoch
}): Block {
  const el: Block = { type: 'datetimepicker', action_id: opts.action_id }
  if (opts.initial !== undefined) el.initial_date_time = Math.floor(opts.initial / 1000)
  return el
}

// A number field with the arrows (and keys) people expect for a cap.
export function numberInput(opts: {
  action_id: string
  initial?: string
  min?: string
  max?: string
}): Block {
  const el: Block = {
    type: 'number_input',
    action_id: opts.action_id,
    is_decimal_allowed: false,
  }
  if (opts.initial !== undefined) el.initial_value = opts.initial
  if (opts.min !== undefined) el.min_value = opts.min
  if (opts.max !== undefined) el.max_value = opts.max
  return el
}

export function modal(opts: {
  callback_id: string
  title: string
  blocks: Block[]
  submit?: string
  close?: string
  private_metadata?: string
}): Block {
  const view: Block = {
    type: 'modal',
    callback_id: opts.callback_id,
    title: { type: 'plain_text', text: opts.title, emoji: true },
    blocks: opts.blocks,
  }
  if (opts.submit) view.submit = { type: 'plain_text', text: opts.submit, emoji: true }
  if (opts.close) view.close = { type: 'plain_text', text: opts.close, emoji: true }
  if (opts.private_metadata !== undefined) view.private_metadata = opts.private_metadata
  return view
}
