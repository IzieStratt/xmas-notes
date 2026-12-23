// /card pages: DM-code login (find-slack) and the card maker.
(function () {
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  }
  function num(n) {
    return new Intl.NumberFormat('en-GB').format(Number(n || 0))
  }
  function fmtDate(iso) {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return ''
    return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  }
  function el(id) {
    return document.getElementById(id)
  }
  document.addEventListener(
    'error',
    (e) => {
      const img = e.target
      if (img && img.tagName === 'IMG' && img.classList && img.classList.contains('card-prev-emoji')) {
        img.replaceWith(document.createTextNode(img.getAttribute('data-fallback') || ''))
      }
    },
    true
  )

  // --- find-slack login ---
  const startForm = document.getElementById('card-start-form')
  const verifyForm = document.getElementById('card-verify-form')
  const errBox = document.getElementById('card-error')
  if (startForm && verifyForm) {
    let slackId = ''
    function showError(msg) {
      errBox.textContent = msg
      errBox.classList.remove('hidden')
    }
    function clearError() {
      errBox.classList.add('hidden')
    }
    startForm.addEventListener('submit', async (e) => {
      e.preventDefault()
      clearError()
      slackId = document.getElementById('card-slack-id').value.trim()
      if (!slackId) return
      const btn = document.getElementById('card-start-btn')
      btn.disabled = true
      btn.textContent = 'sending…'
      try {
        const res = await fetch('/api/card/auth/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ slackId }),
        })
        if (!res.ok) throw new Error('http ' + res.status)
        startForm.classList.add('hidden')
        verifyForm.classList.remove('hidden')
        document.getElementById('card-code').focus()
      } catch (err) {
        showError('could not send a code just now. try again in a moment.')
      } finally {
        btn.disabled = false
        btn.textContent = 'send code in Slack'
      }
    })
    verifyForm.addEventListener('submit', async (e) => {
      e.preventDefault()
      clearError()
      const code = document.getElementById('card-code').value.trim()
      if (!/^\d{6}$/.test(code)) return showError('enter the 6-digit code from Slack.')
      const btn = document.getElementById('card-verify-btn')
      btn.disabled = true
      btn.textContent = 'checking…'
      try {
        const res = await fetch('/api/card/auth/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ slackId, code }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || !data.ok) throw new Error(data.error || 'that code did not work.')
        window.location.href = '/card/' + encodeURIComponent(data.userId || slackId)
      } catch (err) {
        showError(err.message || 'that code did not work.')
        btn.disabled = false
        btn.textContent = 'open my card maker'
      }
    })
    document.getElementById('card-back-btn').addEventListener('click', () => {
      clearError()
      verifyForm.classList.add('hidden')
      startForm.classList.remove('hidden')
      document.getElementById('card-slack-id').focus()
    })
    const slackToggle = document.getElementById('card-slack-toggle')
    if (slackToggle) {
      slackToggle.addEventListener('click', () => {
        clearError()
        startForm.classList.remove('hidden')
        slackToggle.classList.add('hidden')
        document.getElementById('card-slack-id').focus()
      })
    }
  }

  // --- card maker ---
  const maker = document.getElementById('card-app')
  const body = document.body
  const slackId = body && body.dataset ? body.dataset.slackId : ''
  if (!maker || !slackId) return

  const STYLE_PREVIEW = {
    classic: { label: 'classic red', paper: '#ffeef0', border: '#ec3750', ink: '#3e2223', accent: '#b23a4a' },
    evergreen: { label: 'evergreen', paper: '#f1f7ed', border: '#1f7a52', ink: '#1f2a22', accent: '#176343' },
    midnight: { label: 'midnight blue', paper: '#f4f1ea', border: '#2b3a67', ink: '#23243a', accent: '#4a5b8c' },
    snow: { label: 'snow', paper: '#f3fafc', border: '#3a8fb7', ink: '#1f2e36', accent: '#2b6c8c' },
    gold: { label: 'warm gold', paper: '#fff8ea', border: '#b8862e', ink: '#332418', accent: '#8c641c' },
  }

  const state = {
    user: { userId: slackId, name: slackId, toName: slackId },
    notes: [],
    cards: [],
    selected: new Set(),
    // Parent-friendly edits: per-note rewrite shown on the card only.
    // The original note stays untouched everywhere else.
    edits: {},
    editing: null,
  }
  const STATUS_LABELS = {
    pending: 'waiting',
    approved: 'approved',
    sent: 'delivered',
    rejected: 'rejected',
    withdrawn: 'withdrawn',
    cancelled: 'cancelled',
    held: 'held',
  }
  const LIVE = new Set(['pending', 'approved', 'sent'])

  function styleLabel(id) {
    return (STYLE_PREVIEW[id] || STYLE_PREVIEW.classic).label
  }
  function selectedNotes() {
    const list = state.notes.filter((n) => state.selected.has(n.id))
    const order = el('opt-order') ? el('opt-order').value : 'newest'
    if (order === 'oldest') return [...list].reverse()
    if (order === 'recipient') return [...list].sort((a, b) => (a.sender || '').localeCompare(b.sender || ''))
    return list
  }
  function statusLabel(status) {
    return STATUS_LABELS[status] || status || 'note'
  }
  function editOf(id) {
    return String(state.edits[id] ?? '').trim()
  }
  // What this note reads as on the card: the maker's edit when there is one,
  // otherwise the note exactly as it was sent.
  function cardBodyOf(note) {
    const e = editOf(note.id)
    return e || note.body || ''
  }
  function renderNotesList() {
    const box = el('card-notes-list')
    if (!box) return
    if (state.notes.length === 0) {
      box.innerHTML = '<div class="card-notes-empty">no received notes yet. once notes are delivered on Christmas Day, they&#39;ll show up here.</div>'
      return
    }
    box.innerHTML = state.notes
      .map((n) => {
        const live = LIVE.has(n.status)
        const checked = state.selected.has(n.id) ? ' checked' : ''
        const from = n.sender ? `<span class="card-note-to">from ${esc(n.sender)}</span>` : ''
        const anon = n.anonymous ? ' <span class="card-note-status">anon</span>' : ''
        const edited =
          editOf(n.id) && editOf(n.id) !== (n.body || '')
            ? ' <span class="card-note-status is-edit">edited for the card</span>'
            : ''
        const editing = state.editing === n.id
        return `<div class="card-note-row"><label class="card-note-main"><input type="checkbox" data-note-id="${esc(n.id)}"${checked}><span class="card-note-text"><span class="card-note-meta">${from}${anon}${edited}<span class="card-note-status ${live ? 'is-live' : 'is-off'}">${esc(statusLabel(n.status))}</span></span><span class="card-note-body">${esc(n.body || '')}</span></span></label><button type="button" class="btn-mini card-note-edit-btn" data-note-edit="${esc(n.id)}">${editing ? 'done' : 'edit'}</button></div>${editing ? `<div class="card-note-editor"><textarea data-note-text="${esc(n.id)}" maxlength="2000" rows="4" placeholder="write how this note should read on your card…">${esc(editOf(n.id) || n.body || '')}</textarea><small>only changes this card — the note itself stays as it was sent.</small></div>` : ''}`
      })
      .join('')
    box.querySelectorAll('input[data-note-id]').forEach((input) => {
      input.addEventListener('change', () => {
        const id = Number(input.getAttribute('data-note-id'))
        if (input.checked) state.selected.add(id)
        else state.selected.delete(id)
        updateCounts()
        renderPreview()
      })
    })
    box.querySelectorAll('button[data-note-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number(btn.getAttribute('data-note-edit'))
        state.editing = state.editing === id ? null : id
        renderNotesList()
      })
    })
    box.querySelectorAll('textarea[data-note-text]').forEach((area) => {
      area.addEventListener('input', () => {
        const id = Number(area.getAttribute('data-note-text'))
        state.edits[id] = area.value
        renderPreview()
      })
    })
  }
  function updateCounts() {
    const count = state.selected.size
    const total = state.notes.length
    if (el('card-selected-count')) el('card-selected-count').textContent = `${num(count)} of ${num(total)} selected`
    if (el('card-mobile-count')) el('card-mobile-count').textContent = `${num(count)} selected`
  }

  function backNames(notes) {
    const seen = new Set()
    const names = []
    for (const n of notes) {
      const raw = n.anonymous ? 'anon' : String(n.sender || '').trim()
      if (!raw) continue
      const key = raw.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      names.push(raw)
    }
    return names.sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }))
  }

  function splitForPreview(notes) {
    if (notes.length <= 1) return [notes, []]
    const total = notes.reduce((n, x) => n + String(x.body || '').length, 0)
    const left = []
    const right = []
    let acc = 0
    for (const n of notes) {
      if (acc < total / 2 || left.length === 0) {
        left.push(n)
        acc += String(n.body || '').length
      } else {
        right.push(n)
      }
    }
    if (left.length > 0 && right.length === 0) right.push(left.pop())
    return [left, right]
  }

  function previewBodyHtml(raw) {
    const text = String(raw || '')
    let out = ''
    let last = 0
    for (const m of text.matchAll(/:([a-zA-Z0-9_+-]+):/g)) {
      const idx = m.index || 0
      out += esc(text.slice(last, idx))
      const name = String(m[1] || '')
      out += `<img class="card-prev-emoji" src="https://cachet.hackclub.com/emojis/${encodeURIComponent(name)}/r" alt="" data-fallback="${esc(m[0])}">`
      last = idx + m[0].length
    }
    out += esc(text.slice(last))
    return out
  }

  function previewNoteHtml(n, noteStyle, showSenders) {
    const sender = showSenders && n.sender ? `<div class="card-prev-note-to">from ${esc(n.sender)}</div>` : ''
    if (noteStyle === 'compact' && showSenders && n.sender) {
      return `<div class="card-prev-note compact"><div class="card-prev-note-body"><span class="card-prev-inline-sender">${esc(n.sender)}:</span> ${previewBodyHtml(n.body)}</div></div>`
    }
    return `<div class="card-prev-note ${noteStyle}">${sender}<div class="card-prev-note-body">${previewBodyHtml(n.body)}</div></div>`
  }

  function renderPreview() {
    const preview = el('card-preview')
    if (!preview) return
    // The preview shows the card text, so an edit for the card shows here too.
    const notes = selectedNotes().map((n) => ({ ...n, body: cardBodyOf(n) }))
    const styleId = el('opt-style') ? el('opt-style').value : 'classic'
    const style = STYLE_PREVIEW[styleId] || STYLE_PREVIEW.classic
    const paper = el('opt-paper') ? el('opt-paper').value : 'a4'
    const noteStyle = el('opt-notestyle') ? el('opt-notestyle').value : 'classic'
    const textSize = el('opt-textsize') ? el('opt-textsize').value : 'auto'
    const showSenders = el('opt-senders') ? el('opt-senders').checked : true
    const marks = el('opt-marks') ? el('opt-marks').checked : false
    const toName = state.user.toName || state.user.name || slackId
    const names = backNames(notes)
    const namesText = names.join(', ')
    const metaText = `${paper.toUpperCase()} · ${style.label}`
    const meta = el('card-preview-meta')
    if (meta) meta.textContent = metaText
    if (el('card-modal-title')) el('card-modal-title').textContent = metaText
    if (el('card-mobile-meta')) el('card-mobile-meta').textContent = metaText

    const backHtml = `<div class="card-prev-block"><div class="card-prev-caption">outside · back + front</div><div class="card-prev-page1">${marks ? '<div class="card-prev-foldmark"></div>' : ''}<div class="card-prev-back${namesText.length > 280 ? ' tiny' : namesText.length > 150 ? ' small' : ''}"><div class="card-prev-label">From:</div><div class="card-prev-names">${esc(namesText || 'no named senders')}</div><div class="card-prev-label card-prev-to">To:</div><div class="card-prev-toname">${esc(toName)}</div></div></div></div>`

    const [leftNotes, rightNotes] = splitForPreview(notes)
    const totalChars = notes.reduce((n, x) => n + String(x.body || '').length, 0)
    const factor = textSize === 'small' ? 0.85 : textSize === 'large' ? 1.2 : 1
    let fs = 7.4
    if (textSize === 'auto') {
      if (totalChars > 4500) fs = 3.8
      else if (totalChars > 3000) fs = 4.5
      else if (totalChars > 2000) fs = 5.2
      else if (totalChars > 1200) fs = 6
      else if (totalChars > 600) fs = 6.8
    } else {
      fs = (textSize === 'small' ? 6 : textSize === 'medium' ? 7.4 : 9) * factor
    }
    const insideCols = [leftNotes, rightNotes]
      .map((col) => `<div class="card-prev-col">${col.map((n) => previewNoteHtml(n, noteStyle, showSenders)).join('') || (notes.length === 0 ? '<div class="card-prev-empty">no notes selected</div>' : '')}</div>`)
      .join('')
    const insideHtml = `<div class="card-prev-block"><div class="card-prev-caption">inside · double page</div><div class="card-prev-inside" style="background:${style.paper};border-color:${style.border};color:${style.ink};--prev-accent:${style.accent};--prev-ink:${style.ink};font-size:${fs.toFixed(2)}px">${marks ? '<div class="card-prev-foldmark inside"></div>' : ''}<div class="card-prev-cols">${insideCols}</div><div class="card-prev-inside-credit" style="color:${style.accent}">Card design by Trulle123, CC BY-SA 4.0</div></div></div>`

    const html = backHtml + insideHtml
    preview.innerHTML = html
    const modalPreview = el('card-modal-preview')
    if (modalPreview) modalPreview.innerHTML = html
  }

  function renderHistory(cards) {
    const panel = el('card-history-panel')
    const list = el('card-history-list')
    if (!panel || !list) return
    if (!cards || cards.length === 0) {
      panel.classList.add('hidden')
      list.innerHTML = ''
      return
    }
    list.innerHTML = cards
      .map(
        (c) =>
          `<a class="card-history-item" href="${esc(c.url)}" target="_blank" rel="noopener"><span class="card-history-gen">#${esc(c.generation)}</span><span class="card-history-meta">${esc(String(c.paper || 'a4').toUpperCase())} · ${esc(styleLabel(c.style))} · ${esc(fmtDate(c.createdAt))}</span><span class="card-history-open">open PDF ↗</span></a>`
      )
      .join('')
    panel.classList.remove('hidden')
  }

  function renderAll() {
    renderNotesList()
    updateCounts()
    renderPreview()
  }
  function bounceToLogin() {
    window.location.href = '/card/find-slack'
  }

  let toastTimer = null
  function hideToast() {
    el('card-toast')?.classList.add('hidden')
  }
  function showErrorToast(message) {
    const toast = el('card-toast')
    if (!toast) return
    toast.textContent = message
    toast.classList.add('is-error')
    toast.classList.remove('hidden')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(hideToast, 8000)
  }
  function showSuccessToast(url, generation) {
    const toast = el('card-toast')
    if (!toast) return
    toast.innerHTML = ''
    toast.classList.remove('is-error')
    const span = document.createElement('span')
    span.textContent = `card #${generation} is ready`
    const link = document.createElement('a')
    link.href = url
    link.target = '_blank'
    link.rel = 'noopener'
    link.textContent = 'open PDF ↗'
    toast.appendChild(span)
    toast.appendChild(link)
    toast.classList.remove('hidden')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(hideToast, 15000)
  }

  function openPreviewModal() {
    const modal = el('card-preview-modal')
    if (!modal) return
    renderPreview()
    modal.classList.remove('hidden')
    body.classList.add('card-modal-open')
    el('card-preview-close')?.focus()
  }
  function closePreviewModal() {
    const modal = el('card-preview-modal')
    if (!modal) return
    modal.classList.add('hidden')
    body.classList.remove('card-modal-open')
  }

  async function loadCard() {
    try {
      const res = await fetch('/api/card/notes', { credentials: 'same-origin', cache: 'no-store' })
      if (res.status === 401) return bounceToLogin()
      if (res.redirected && new URL(res.url).pathname.startsWith('/card/find-slack')) return bounceToLogin()
      if (!res.ok) throw new Error('http ' + res.status)
      const data = await res.json()
      if (!data.ok) throw new Error(data.error || 'could not load notes')
      if (data.user && data.user.userId !== slackId) return bounceToLogin()
      state.user = data.user || state.user
      state.notes = data.notes || []
      state.cards = data.cards || []
      state.selected = new Set(state.notes.filter((n) => LIVE.has(n.status)).map((n) => n.id))
      if (el('card-user-name')) el('card-user-name').textContent = `signed in as ${state.user.toName || state.user.name || state.user.userId}`
      el('card-loading')?.classList.add('hidden')
      el('card-error-page')?.classList.add('hidden')
      maker.classList.remove('hidden')
      renderHistory(state.cards)
      renderAll()
    } catch (err) {
      el('card-loading')?.classList.add('hidden')
      maker.classList.add('hidden')
      el('card-error-page')?.classList.remove('hidden')
      if (el('card-error-page-text')) el('card-error-page-text').textContent = 'could not load your notes right now. try refreshing or signing in again.'
    }
  }

  el('card-select-all')?.addEventListener('click', () => {
    state.selected = new Set(state.notes.map((n) => n.id))
    renderAll()
  })
  el('card-select-none')?.addEventListener('click', () => {
    state.selected = new Set()
    renderAll()
  })
  ;['opt-style', 'opt-notestyle', 'opt-textsize', 'opt-order', 'opt-paper', 'opt-resolution', 'opt-marks', 'opt-senders'].forEach((id) => {
    el(id)?.addEventListener('input', () => renderPreview())
    el(id)?.addEventListener('change', () => renderPreview())
  })

  el('card-mobile-preview-btn')?.addEventListener('click', openPreviewModal)
  el('card-preview-close')?.addEventListener('click', closePreviewModal)
  el('card-preview-modal')?.addEventListener('click', (e) => {
    if (e.target === el('card-preview-modal')) closePreviewModal()
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePreviewModal()
  })

  async function generateCard() {
    const buttons = [el('card-generate-btn'), el('card-modal-generate'), el('card-mobile-generate-btn')].filter(Boolean)
    const msg = el('card-export-message')
    const result = el('card-result')
    function showError(text) {
      if (msg) {
        msg.textContent = text
        msg.classList.remove('hidden')
      }
      result?.classList.add('hidden')
      showErrorToast(text)
    }
    const notes = selectedNotes()
    if (notes.length === 0) return showError('pick at least one received note to put on your card.')
    // Only notes whose card text was actually rewritten travel as edits; the
    // rest go exactly as they were sent.
    const noteTexts = {}
    for (const n of notes) {
      const e = editOf(n.id)
      if (e && e !== (n.body || '')) noteTexts[n.id] = e
    }
    const options = {
      paper: el('opt-paper')?.value === 'a5' ? 'a5' : 'a4',
      style: el('opt-style')?.value || 'classic',
      noteStyle: el('opt-notestyle')?.value || 'classic',
      textSize: el('opt-textsize')?.value || 'auto',
      showSenders: el('opt-senders') ? el('opt-senders').checked : true,
      foldMarks: el('opt-marks') ? el('opt-marks').checked : false,
      resolution: Number(el('opt-resolution')?.value) || 300,
    }
    const labels = new Map(buttons.map((b) => [b, b.textContent]))
    buttons.forEach((b) => {
      b.disabled = true
      b.textContent = 'generating…'
    })
    msg?.classList.add('hidden')
    result?.classList.add('hidden')
    try {
      const res = await fetch('/api/card/generate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ noteIds: notes.map((n) => n.id), options, noteTexts }),
      })
      if (res.status === 401) return bounceToLogin()
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data.ok) throw new Error(data.error || 'could not generate your card')
      state.cards = [data.card, ...(state.cards || [])]
      renderHistory(state.cards)
      closePreviewModal()
      if (result) {
        result.innerHTML = ''
        result.classList.remove('hidden')
        const label = document.createElement('span')
        label.textContent = 'your card is ready: '
        result.appendChild(label)
        const link = document.createElement('a')
        link.href = data.url
        link.target = '_blank'
        link.rel = 'noopener'
        link.textContent = `open card #${data.generation} (PDF)`
        result.appendChild(link)
      }
      showSuccessToast(data.url, data.generation)
    } catch (err) {
      showError(err.message || 'could not generate your card')
    } finally {
      buttons.forEach((b) => {
        b.disabled = false
        b.textContent = labels.get(b) || 'generate card'
      })
    }
  }

  el('card-generate-btn')?.addEventListener('click', generateCard)
  el('card-modal-generate')?.addEventListener('click', generateCard)
  el('card-mobile-generate-btn')?.addEventListener('click', generateCard)

  el('card-logout-btn')?.addEventListener('click', async () => {
    await fetch('/api/card/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {})
    window.location.href = '/card/find-slack'
  })
  loadCard()
})()
