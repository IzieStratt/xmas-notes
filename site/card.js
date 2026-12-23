// /card pages: DM-code login (find-slack) and the card maker.
(function () {
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  }
  function num(n) {
    return new Intl.NumberFormat('en-GB').format(Number(n || 0))
  }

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
  }

  // --- card maker ---
  const maker = document.getElementById('card-app')
  const body = document.body
  const slackId = body && body.dataset ? body.dataset.slackId : ''
  if (!maker || !slackId) return

  const state = {
    user: { userId: slackId, name: slackId },
    notes: [],
    selected: new Set(),
    loading: true,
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

  function el(id) {
    return document.getElementById(id)
  }
  function selectedNotes() {
    const list = state.notes.filter((n) => state.selected.has(n.id))
    const order = el('opt-order') ? el('opt-order').value : 'newest'
    if (order === 'oldest') return [...list].reverse()
    if (order === 'recipient') return [...list].sort((a, b) => (a.recipient || '').localeCompare(b.recipient || ''))
    return list
  }
  function statusLabel(status) {
    return STATUS_LABELS[status] || status || 'note'
  }
  function renderNotesList() {
    const box = el('card-notes-list')
    if (!box) return
    if (state.notes.length === 0) {
      box.innerHTML = '<div class="card-notes-empty">you haven&#39;t written any notes yet. once you send some, they&#39;ll show up here.</div>'
      return
    }
    box.innerHTML = state.notes
      .map((n) => {
        const live = LIVE.has(n.status)
        const checked = state.selected.has(n.id) ? ' checked' : ''
        const to = n.recipient ? `<span class="card-note-to">to ${esc(n.recipient)}</span>` : ''
        const anon = n.anonymous ? ' <span class="card-note-status">anon</span>' : ''
        return `<label class="card-note-row"><input type="checkbox" data-note-id="${esc(n.id)}"${checked}><span class="card-note-main"><span class="card-note-meta">${to}${anon}<span class="card-note-status ${live ? 'is-live' : 'is-off'}">${esc(statusLabel(n.status))}</span></span><span class="card-note-body">${esc(n.body || '')}</span></span></label>`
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
  }
  function updateCounts() {
    const count = state.selected.size
    const total = state.notes.length
    if (el('card-selected-count')) el('card-selected-count').textContent = `${num(count)} of ${num(total)} selected`
  }
  function renderPreview() {
    const preview = el('card-preview')
    if (!preview) return
    const notes = selectedNotes()
    const title = (el('opt-title')?.value || 'Merry Christmas!').trim() || 'Merry Christmas!'
    const subtitle = (el('opt-subtitle')?.value || '').trim()
    const showRecipients = el('opt-recipients') ? el('opt-recipients').checked : true
    const paper = el('opt-paper')?.value || 'a4'
    const orientation = el('opt-orientation')?.value || 'portrait'
    const layout = el('opt-layout')?.value || 'folded'
    const margins = el('opt-margins')?.value || 'standard'
    const textSize = el('opt-textsize')?.value || 'medium'
    const marks = el('opt-marks') ? el('opt-marks').checked : false
    const meta = el('card-preview-meta')
    if (meta) meta.textContent = `${paper.toUpperCase()} ${orientation} · ${layout}`
    const sheet = document.createElement('div')
    sheet.className = 'card-preview-sheet'
    sheet.setAttribute('data-paper', paper)
    sheet.setAttribute('data-orientation', orientation)
    sheet.setAttribute('data-margins', margins)
    sheet.setAttribute('data-textsize', textSize)
    const shown = notes.slice(0, 8)
    const body = shown
      .map(
        (n) =>
          `<div class="card-preview-note">${showRecipients ? `<div class="card-preview-note-to">to ${esc(n.recipient || 'someone')}</div>` : ''}<div class="card-preview-note-body">${esc(n.body || '')}</div></div>`
      )
      .join('')
    const more = notes.length > shown.length ? `<div class="card-preview-more">+ ${num(notes.length - shown.length)} more notes</div>` : ''
    sheet.innerHTML = `<div class="card-preview-cover"><h3 class="card-preview-title">${esc(title)}</h3>${subtitle ? `<p class="card-preview-subtitle">${esc(subtitle)}</p>` : ''}</div><div class="card-preview-notes">${body || '<p class="card-preview-note-body">no notes selected yet.</p>'}</div>${more}${marks ? '<div class="card-preview-marks">fold / crop marks</div>' : ''}<div class="card-preview-credit">Card design by Trulle123 · CC BY-SA 4.0</div>`
    preview.innerHTML = ''
    preview.appendChild(sheet)
  }
  function renderAll() {
    renderNotesList()
    updateCounts()
    renderPreview()
  }
  function bounceToLogin() {
    window.location.href = '/card/find-slack'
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
      state.selected = new Set(
        state.notes.filter((n) => LIVE.has(n.status)).map((n) => n.id)
      )
      if (el('card-user-name')) el('card-user-name').textContent = `signed in as ${state.user.name || state.user.userId}`
      if (el('opt-subtitle') && !el('opt-subtitle').value) el('opt-subtitle').value = `notes from ${state.user.name || 'me'}`
      el('card-loading')?.classList.add('hidden')
      el('card-error-page')?.classList.add('hidden')
      maker.classList.remove('hidden')
      renderAll()
      if (state.notes.length === 0) {
        el('card-notes-list').innerHTML = '<div class="card-notes-empty">you haven&#39;t written any notes yet. once you send some, they&#39;ll show up here.</div>'
      }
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
  ;['opt-title', 'opt-subtitle', 'opt-recipients', 'opt-order', 'opt-textsize', 'opt-paper', 'opt-orientation', 'opt-layout', 'opt-margins', 'opt-marks', 'opt-resolution'].forEach((id) => {
    el(id)?.addEventListener('input', () => {
      if (id === 'opt-order') renderPreview()
      else if (id === 'opt-title' || id === 'opt-subtitle' || id === 'opt-recipients' || id === 'opt-textsize' || id === 'opt-paper' || id === 'opt-orientation' || id === 'opt-layout' || id === 'opt-margins' || id === 'opt-marks') renderPreview()
    })
    el(id)?.addEventListener('change', () => renderPreview())
  })
  function exportUnavailable() {
    const box = el('card-export-message')
    if (box) {
      box.textContent = 'The card export is not available yet. Check back soon!'
      box.classList.remove('hidden')
      box.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
  }
  el('card-export-pdf')?.addEventListener('click', exportUnavailable)
  el('card-export-png')?.addEventListener('click', exportUnavailable)
  el('card-logout-btn')?.addEventListener('click', async () => {
    await fetch('/api/card/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {})
    window.location.href = '/card/find-slack'
  })
  loadCard()
})()
