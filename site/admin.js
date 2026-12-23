// Admin dashboard SPA (served only after Slack DM code sign-in).
(function () {
  const root = document.documentElement
  const saved = localStorage.getItem('xmas-theme')
  if (saved === 'light' || saved === 'dark') root.dataset.theme = saved
  const themeBtn = document.getElementById('theme-toggle')
  const themeIcon = document.getElementById('theme-icon')
  function darkNow() {
    if (root.dataset.theme === 'dark') return true
    if (root.dataset.theme === 'light') return false
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  }
  function paintTheme() {
    if (themeIcon) themeIcon.textContent = darkNow() ? '☀' : '☾'
  }
  paintTheme()
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const next = darkNow() ? 'light' : 'dark'
      root.dataset.theme = next
      localStorage.setItem('xmas-theme', next)
      paintTheme()
    })
  }

  // --- Cachet profiles -----------------------------------------------------
  // Profile info comes from /users/<slack-id>; avatars come from
  // /users/<slack-id>/r (Cachet redirects that to the Slack avatar).
  const CACHET_USERS = 'https://cachet.hackclub.com/users/'
  const PROFILE_TTL_MS = 6 * 60 * 60 * 1000
  const PROFILE_STORE_KEY = 'xmas-cachet-profiles'
  const SLACK_ID_RE = /^[UW][A-Z0-9]{8,}$/
  const profileCache = new Map()
  const profilePending = new Map()
  const profileQueue = []
  let profileActive = 0
  let profileSaveTimer = null

  function avatarUrl(id) {
    return id ? CACHET_USERS + encodeURIComponent(id) + '/r' : ''
  }
  function loadSavedProfiles() {
    try {
      const raw = localStorage.getItem(PROFILE_STORE_KEY)
      if (!raw) return
      const saved = JSON.parse(raw)
      if (!saved || saved.expires < Date.now() || !saved.data) return
      for (const [id, p] of Object.entries(saved.data)) if (p) profileCache.set(id, p)
    } catch (err) {}
  }
  function saveProfilesSoon() {
    if (profileSaveTimer) return
    profileSaveTimer = setTimeout(() => {
      profileSaveTimer = null
      try {
        const data = {}
        let n = 0
        for (const [id, p] of profileCache) {
          if (!p || n >= 600) continue
          data[id] = p
          n++
        }
        localStorage.setItem(PROFILE_STORE_KEY, JSON.stringify({ expires: Date.now() + PROFILE_TTL_MS, data }))
      } catch (err) {}
    }, 400)
  }
  function profileName(p, fallback) {
    if (!p) return fallback || ''
    return p.displayName || p.realName || fallback || ''
  }
  function profileMeta(p, id) {
    if (!p) return id || ''
    const parts = []
    if (p.realName && p.realName !== p.displayName) parts.push(p.realName)
    if (p.pronouns) parts.push(p.pronouns)
    if (id) parts.push(id)
    return parts.join(' · ')
  }
  function applyProfile(id, p) {
    if (!SLACK_ID_RE.test(id)) return
    document.querySelectorAll(`[data-pname="${id}"]`).forEach((el) => {
      const text = profileName(p, el.dataset.fallback || el.textContent || id)
      if (text) el.textContent = text
    })
    document.querySelectorAll(`[data-pmeta="${id}"]`).forEach((el) => {
      el.textContent = profileMeta(p, id)
    })
  }
  function pumpProfiles() {
    while (profileActive < 8 && profileQueue.length > 0) {
      const job = profileQueue.shift()
      profileActive++
      ;(async () => {
        let p = null
        try {
          const ctrl = new AbortController()
          const timer = setTimeout(() => ctrl.abort(), 6000)
          const res = await fetch(CACHET_USERS + encodeURIComponent(job.id), { signal: ctrl.signal })
          clearTimeout(timer)
          if (res.ok) {
            const j = await res.json()
            if (j && typeof j === 'object') {
              p = {
                displayName: String(j.displayName || ''),
                realName: String(j.realName || ''),
                pronouns: String(j.pronouns || ''),
              }
            }
          }
        } catch (err) {
          p = null
        }
        job.id && profileCache.set(job.id, p)
        if (p) saveProfilesSoon()
        applyProfile(job.id, p)
        job.waiters.forEach((fn) => { try { fn(p) } catch (err) {} })
      })().finally(() => {
        profileActive--
        pumpProfiles()
      })
    }
  }
  function loadProfile(id) {
    if (!id || !SLACK_ID_RE.test(id)) return Promise.resolve(null)
    if (profileCache.has(id)) {
      const p = profileCache.get(id)
      applyProfile(id, p)
      return Promise.resolve(p)
    }
    if (profilePending.has(id)) return profilePending.get(id)
    const promise = new Promise((resolve) => {
      profileQueue.push({ id, waiters: [resolve] })
      pumpProfiles()
    }).then((p) => {
      profilePending.delete(id)
      applyProfile(id, p)
      return p
    })
    profilePending.set(id, promise)
    return promise
  }
  function loadProfiles(ids) {
    const unique = [...new Set((ids || []).filter((id) => id && SLACK_ID_RE.test(id)))]
    unique.forEach((id) => { loadProfile(id) })
  }
  function hydrateVisibleProfiles() {
    const d = state.data
    if (!d) return
    const ids = new Set()
    if (d.user && d.user.userId) ids.add(d.user.userId)
    if (state.section === 'people') {
      for (const p of filteredPeople(d)) ids.add(p.user_id)
    } else if (state.section === 'notes') {
      for (const n of filteredNotes(d)) {
        ids.add(n.sender_id)
        ids.add(n.recipient_id)
      }
    } else if (state.section === 'deliveries') {
      for (const n of (d.deliveries || {}).recent || []) {
        ids.add(n.recipient_id)
        if (!n.anonymous) ids.add(n.sender_id)
      }
    } else if (state.section === 'cards') {
      for (const g of (d.cards || {}).recent || []) ids.add(g.user_id)
    } else if (state.section === 'bulk') {
      for (const g of d.bulkGroups || []) ids.add(g.sender_id)
    } else if (state.section === 'activity') {
      for (const a of d.audit || []) if (a.actor_id) ids.add(a.actor_id)
    }
    loadProfiles([...ids])
  }
  loadSavedProfiles()
  document.addEventListener('error', (e) => {
    const el = e.target
    if (el && el.tagName === 'IMG' && el.classList.contains('avatar-img')) el.classList.add('broken')
  }, true)

  const SECTION_META = {
    overview: ['Overview', 'A quiet snapshot of the whole event.'],
    notes: ['Notes', 'Every note, newest first. Approve, reject or retract.'],
    deliveries: ['Deliveries', 'The Christmas Day send: what landed, what is waiting, what failed.'],
    cards: ['Cards', 'Printed PDF cards generated from the public card maker.'],
    bulk: ['Bulk notes', 'Grouped private-access sends. Each group approves or rejects together.'],
    people: ['People', 'Who is taking part, who is banned, and who can see what.'],
    settings: ['Settings', 'Schedule, what people can do, limits and Hack Club AI review.'],
    activity: ['Activity', 'Recent admin actions and the bot debug log.'],
    backups: ['Backups', 'Download a full export or CSV slices. Orchard also backs up Postgres daily.'],
    orchard: ['Orchard', 'Runtime and deployment stats for this Orchard app.'],
  }

  const state = {
    data: null,
    section: 'overview',
    notesQuery: '',
    notesStatus: '',
    peopleQuery: '',
    busy: false,
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  }
  function num(n) {
    return new Intl.NumberFormat('en-GB').format(Number(n || 0))
  }
  function fmtDate(iso) {
    if (!iso) return '—'
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return String(iso)
    return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  }
  function fmtDay(iso) {
    if (!iso) return '—'
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return String(iso)
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
  }
  function fmtUptime(seconds) {
    const s = Number(seconds || 0)
    if (s < 60) return s + 's'
    const m = Math.floor(s / 60)
    if (m < 60) return m + 'm'
    const h = Math.floor(m / 60)
    if (h < 24) return h + 'h ' + (m % 60) + 'm'
    return Math.floor(h / 24) + 'd ' + (h % 24) + 'h'
  }
  function isoToLocalInput(iso) {
    const d = new Date(iso)
    if (!iso || Number.isNaN(d.getTime())) return ''
    const pad = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  function statusInfo(status) {
    switch (status) {
      case 'pending': return ['Pending', 'badge-amber']
      case 'approved': return ['Approved', 'badge-green']
      case 'sent': return ['Delivered', 'badge-green']
      case 'rejected': return ['Rejected', 'badge-red']
      case 'held': return ['Held', 'badge']
      case 'withdrawn': return ['Withdrawn', 'badge']
      case 'cancelled': return ['Cancelled', 'badge']
      default: return [status || '—', 'badge']
    }
  }
  function statusBadge(status) {
    const [label, cls] = statusInfo(status)
    return `<span class="badge ${cls}">${esc(label)}</span>`
  }
  function bulkBadge(status) {
    switch (status) {
      case 'pending_review': return '<span class="badge badge-amber">Waiting for review</span>'
      case 'approved': return '<span class="badge badge-green">Approved</span>'
      case 'rejected': return '<span class="badge badge-red">Rejected</span>'
      case 'submitting': return '<span class="badge badge-amber">Sending…</span>'
      case 'failed': return '<span class="badge badge-red">Failed</span>'
      default: return `<span class="badge">${esc(status)}</span>`
    }
  }
  function aiBadge(n) {
    if (!n || n.ai_score == null || !n.ai_decision) return '<span class="muted small">—</span>'
    const dec = n.ai_decision
    const cls = dec === 'approved' ? 'badge-green' : dec === 'rejected' ? 'badge-red' : dec === 'returned' ? 'badge' : 'badge-blue'
    const label = dec === 'approved' ? 'auto-approved' : dec === 'rejected' ? 'auto-rejected' : dec === 'returned' ? 'returned' : 'flagged'
    return `<span class="badge badge-ai" title="${esc(n.ai_note || '')}">🤖 Hack Club AI ${esc(n.ai_score)}/10 · ${esc(label)}</span>`
  }
  function noteAi(n) {
    if (!n || n.ai_score == null) return null
    return n
  }
  function bulkAi(data, gid) {
    const n = (data.notes || []).find((x) => x.bulk_group === gid && x.ai_score != null)
    return n || null
  }

  function toast(msg, isError) {
    const rootEl = document.getElementById('toast-root')
    const el = document.createElement('div')
    el.className = 'toast' + (isError ? ' error' : '')
    el.textContent = msg
    rootEl.appendChild(el)
    setTimeout(() => el.remove(), 3200)
  }

  async function api(url, opts) {
    const res = await fetch(url, { credentials: 'same-origin', ...opts })
    if (res.redirected && new URL(res.url).pathname !== '/admin') {
      window.location.href = '/login?next=/admin'
      throw new Error('Not signed in')
    }
    if (res.status === 401) {
      window.location.href = '/login?next=/admin'
      throw new Error('Not signed in')
    }
    const data = await res.json().catch(() => ({}))
    if (!res.ok || data.ok === false) throw new Error(data.error || 'Request failed (' + res.status + ')')
    return data
  }
  async function post(url, body) {
    return api(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    })
  }

  const modalRoot = document.getElementById('modal-root')
  function closeModal() {
    modalRoot.classList.add('hidden')
    modalRoot.innerHTML = ''
  }
  function openModal(opts) {
    const actions = (opts.actions || [])
      .map((a, i) => `<button type="button" class="btn ${a.cls || 'btn-secondary'}" data-modal-action="${i}">${esc(a.label)}</button>`)
      .join('')
    modalRoot.innerHTML = `<div class="modal-card" role="document">
      <div class="modal-head"><h2>${esc(opts.title || '')}</h2><button type="button" class="modal-close" data-modal-close aria-label="Close">×</button></div>
      <div class="modal-body">${opts.html || ''}</div>
      ${actions ? `<div class="modal-actions">${actions}</div>` : ''}
    </div>`
    modalRoot.classList.remove('hidden')
    const card = modalRoot.querySelector('.modal-card')
    modalRoot.querySelectorAll('[data-modal-close]').forEach((b) => b.addEventListener('click', closeModal))
    ;(opts.actions || []).forEach((a, i) => {
      const btn = card.querySelector(`[data-modal-action="${i}"]`)
      if (btn) btn.addEventListener('click', () => a.onClick && a.onClick(card))
    })
    modalRoot.onclick = (e) => { if (e.target === modalRoot) closeModal() }
    if (opts.onMount) opts.onMount(card)
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal() })

  async function loadData() {
    try {
      const res = await fetch('/admin/api/data', { credentials: 'same-origin', cache: 'no-store' })
      if (res.redirected && new URL(res.url).pathname !== '/admin') {
        window.location.href = '/login?next=/admin'
        return false
      }
      if (!res.ok) throw new Error('http ' + res.status)
      state.data = await res.json()
      render()
      return true
    } catch (err) {
      document.getElementById('content').innerHTML = `<div class="card panel"><h2>Couldn't load the dashboard</h2><p class="muted">${esc(err.message || String(err))}</p><button class="btn btn-secondary" id="reload-btn" type="button">Try again</button></div>`
      // No inline handler: the page's content security policy blocks them.
      document.getElementById('reload-btn').addEventListener('click', () => location.reload())
      return false
    }
  }
  async function reload() {
    await loadData()
  }

  function renderHeader() {
    const [title, desc] = SECTION_META[state.section] || SECTION_META.overview
    document.getElementById('section-title').textContent = title
    document.getElementById('section-desc').textContent = desc
    document.querySelectorAll('#side-nav .nav-item').forEach((b) => {
      b.classList.toggle('active', b.dataset.section === state.section)
    })
    if (state.data && state.data.user) {
      const u = state.data.user
      const baseRole = u.isOwner ? 'Owner' : 'Admin'
      const avatar = document.getElementById('user-avatar')
      if (avatar && u.userId) {
        avatar.classList.remove('broken')
        if (avatar.getAttribute('src') !== avatarUrl(u.userId)) avatar.src = avatarUrl(u.userId)
      }
      document.getElementById('user-name').textContent = u.label || u.userId
      document.getElementById('user-role').textContent = baseRole
      loadProfile(u.userId).then((p) => {
        if (!p || !state.data || !state.data.user || state.data.user.userId !== u.userId) return
        const nameEl = document.getElementById('user-name')
        const roleEl = document.getElementById('user-role')
        if (nameEl) nameEl.textContent = profileName(p, u.label || u.userId)
        if (roleEl) roleEl.textContent = [p.pronouns, baseRole].filter(Boolean).join(' · ')
      })
    }
  }

  function render() {
    renderHeader()
    const c = document.getElementById('content')
    const d = state.data
    if (!d) return
    if (state.section === 'overview') c.innerHTML = viewOverview(d)
    else if (state.section === 'notes') { c.innerHTML = viewNotes(d); bindNotes() }
    else if (state.section === 'deliveries') { c.innerHTML = viewDeliveries(d); bindDeliveries() }
    else if (state.section === 'cards') c.innerHTML = viewCards(d)
    else if (state.section === 'bulk') { c.innerHTML = viewBulk(d); bindBulk() }
    else if (state.section === 'people') { c.innerHTML = viewPeople(d); bindPeople() }
    else if (state.section === 'settings') { c.innerHTML = viewSettings(d); bindSettings() }
    else if (state.section === 'activity') c.innerHTML = viewActivity(d)
    else if (state.section === 'backups') c.innerHTML = viewBackups(d)
    else if (state.section === 'orchard') c.innerHTML = viewOrchard(d)
    hydrateVisibleProfiles()
  }

  function viewOverview(d) {
    const s = d.stats
    const counts = s.counts || {}
    const ai = (d.notes || []).filter((n) => n.ai_score != null)
    const aiApproved = ai.filter((n) => n.ai_decision === 'approved').length
    const aiFlagged = ai.filter((n) => n.ai_decision === 'flagged').length
    const aiRejected = ai.filter((n) => n.ai_decision === 'rejected').length
    const o = d.orchard
    const dl = d.deliveries || { sent: 0, sentToday: 0, waiting: 0, overdue: 0, thanks: 0, failed24h: 0, recent: [] }
    return `
      <div class="grid-4">
        <div class="card stat-card"><div class="stat-label">Notes written</div><div class="stat-value">${num(s.total)}</div><div class="stat-sub">${num(s.senders)} senders · ${num(s.recipients)} recipients</div></div>
        <div class="card stat-card"><div class="stat-label">Waiting for review</div><div class="stat-value">${num(counts.pending || 0)}</div><div class="stat-sub">${num(d.bulkGroups.filter((g) => g.status === 'pending_review').length)} bulk groups waiting</div></div>
        <div class="card stat-card"><div class="stat-label">Approved / ready</div><div class="stat-value">${num(s.approved)}</div><div class="stat-sub">${num(counts.approved || 0)} approved · ${num(counts.sent || 0)} delivered</div></div>
        <div class="card stat-card"><div class="stat-label">Rejected</div><div class="stat-value">${num(counts.rejected || 0)}</div><div class="stat-sub">${num(counts.withdrawn || 0)} withdrawn · ${num(counts.held || 0)} held</div></div>
      </div>
      <div class="grid-2" style="margin-top:12px">
        <div class="card panel">
          <div class="panel-head"><div><h2>Event</h2><p class="muted small">Schedule and quick actions</p></div><span class="badge ${s.schedule.phase === 'open' ? 'badge-green' : s.schedule.phase === 'paused' ? 'badge-amber' : 'badge'}">${esc(s.schedule.phase)}</span></div>
          <div class="kv-list">
            <div class="k">Submissions open</div><div class="v">${esc(fmtDate(s.schedule.submissionsOpen))}</div>
            <div class="k">Submissions close</div><div class="v">${esc(fmtDate(s.schedule.submissionsClose))}</div>
            <div class="k">Admins close</div><div class="v">${s.schedule.adminClose ? esc(fmtDate(s.schedule.adminClose)) : '<span class="muted">with everyone</span>'}</div>
            <div class="k">Review closes</div><div class="v">${esc(fmtDate(s.schedule.reviewClose))}</div>
            <div class="k">Delivery</div><div class="v">25 December · local midnight</div>
            <div class="k">Bulk private access</div><div class="v">${esc((d.settings.bulk_access || '').split(/[\s,]+/).filter(Boolean).length)} people</div>
          </div>
          <div class="panel-actions">
            <button class="btn btn-secondary btn-sm" id="ov-cron">Run cron now</button>
            <button class="btn btn-secondary btn-sm" id="ov-notes">Open notes</button>
            <button class="btn btn-secondary btn-sm" id="ov-settings">Settings</button>
          </div>
        </div>
        <div class="card panel">
          <div class="panel-head"><div><h2>Hack Club AI first pass</h2><p class="muted small">Model: ${esc(d.settings.ai_model || '—')} · ${d.settings.ai_review_enabled === '1' ? 'enabled' : 'disabled'}</p></div><span class="badge badge-ai">🤖</span></div>
          <div class="kv-list">
            <div class="k">Reviewed by AI</div><div class="v">${num(ai.length)}</div>
            <div class="k">Auto-approved (≤ ${esc(d.settings.ai_auto_approve_max || '4')})</div><div class="v">${num(aiApproved)}</div>
            <div class="k">Flagged for a human</div><div class="v">${num(aiFlagged)}</div>
            <div class="k">Auto-rejected (≥ ${esc(d.settings.ai_auto_reject_min || '9')})</div><div class="v">${num(aiRejected)}</div>
          </div>
        </div>
      </div>
      <div class="card panel" style="margin-top:12px">
        <div class="panel-head"><div><h2>Deliveries</h2><p class="muted small">The Christmas Day send: what has landed and what is stuck</p></div><span class="badge ${d.deliveries && d.deliveries.overdue > 0 ? 'badge-amber' : 'badge-green'}">${d.deliveries && d.deliveries.overdue > 0 ? num(d.deliveries.overdue) + ' overdue' : 'on track'}</span></div>
        <div class="grid-4">
          <div class="mini-stat"><span class="mini-label">Delivered</span><span class="mini-value">${num(dl.sent)}</span><span class="mini-sub">${num(dl.sentToday)} today</span></div>
          <div class="mini-stat"><span class="mini-label">Waiting to send</span><span class="mini-value">${num(dl.waiting)}</span><span class="mini-sub">${num(dl.overdue)} past their send time</span></div>
          <div class="mini-stat"><span class="mini-label">Thank-yous</span><span class="mini-value">${num(dl.thanks)}</span><span class="mini-sub">recipients pressed the button</span></div>
          <div class="mini-stat"><span class="mini-label">Send failures</span><span class="mini-value">${num(dl.failed24h)}</span><span class="mini-sub">in the last 24 hours</span></div>
        </div>
        ${dl.recent.length === 0 ? '<div class="empty-state">Nothing delivered yet.</div>' : `<div class="table-wrap"><table class="data"><thead><tr><th>#</th><th>To</th><th>From</th><th>Delivered</th><th>Thanks</th></tr></thead><tbody>${dl.recent.map((n) => `<tr data-note="${esc(n.id)}"><td>${esc(n.id)}</td><td>${personLine(n.recipient_id, n.recipient_label)}</td><td>${n.anonymous ? '<span class="muted">someone</span>' : personLine(n.sender_id, n.sender_label)}</td><td>${esc(fmtDate(n.sent_at))}</td><td>${n.thanked_at ? '💜 ' + esc(fmtDate(n.thanked_at)) : '—'}</td></tr>`).join('')}</tbody></table></div>`}
      </div>
      <div class="card panel" style="margin-top:12px">
        <div class="panel-head"><div><h2>Orchard runtime</h2><p class="muted small">${esc(o.deployment)} · ${esc(o.buildTag)} · ${esc(o.pod)}</p></div><span class="badge badge-green">${esc(o.status)}</span></div>
        <div class="grid-4">
          <div class="mini-stat"><span class="mini-label">Memory</span><span class="mini-value">${o.memoryMB} / ${o.memoryLimitMB} MB</span><span class="mini-sub">${o.memoryPct}% of limit</span></div>
          <div class="mini-stat"><span class="mini-label">CPU</span><span class="mini-value">${o.cpuPct}%</span><span class="mini-sub">100m request</span></div>
          <div class="mini-stat"><span class="mini-label">Postgres</span><span class="mini-value">${o.dbSizeMB} MB</span><span class="mini-sub">${o.dbLatencyMs} ms query</span></div>
          <div class="mini-stat"><span class="mini-label">Uptime</span><span class="mini-value">${fmtUptime(o.uptimeSeconds)}</span><span class="mini-sub">${esc(o.node)}</span></div>
        </div>
      </div>`
  }

  function attachOverview() {
    const cron = document.getElementById('ov-cron')
    if (cron) cron.addEventListener('click', async () => {
      cron.disabled = true; cron.textContent = 'Running cron…'
      try { await post('/admin/api/cron'); toast('Cron run finished'); await reload() }
      catch (err) { toast(err.message, true); cron.disabled = false; cron.textContent = 'Run cron now' }
    })
    const n = document.getElementById('ov-notes')
    if (n) n.addEventListener('click', () => { state.section = 'notes'; render() })
    const st = document.getElementById('ov-settings')
    if (st) st.addEventListener('click', () => { state.section = 'settings'; render() })
    document.querySelectorAll('#content tr[data-note]').forEach((tr) => tr.addEventListener('click', () => {
      const n = (state.data.notes || []).find((x) => String(x.id) === tr.dataset.note)
      if (n) openNoteModal(n)
    }))
  }

  function viewDeliveries(d) {
    const dl = d.deliveries || { sent: 0, sentToday: 0, waiting: 0, overdue: 0, thanks: 0, failed24h: 0, daily: [], recent: [] }
    const daily = dl.daily || []
    const maxDay = Math.max(1, ...daily.map((x) => x.n))
    return `
      <div class="grid-4">
        <div class="card stat-card"><div class="stat-label">Delivered</div><div class="stat-value">${num(dl.sent)}</div><div class="stat-sub">${num(dl.sentToday)} today</div></div>
        <div class="card stat-card"><div class="stat-label">Waiting to send</div><div class="stat-value">${num(dl.waiting)}</div><div class="stat-sub">${num(dl.overdue)} overdue</div></div>
        <div class="card stat-card"><div class="stat-label">Thank-yous</div><div class="stat-value">${num(dl.thanks)}</div><div class="stat-sub">recipients pressed the button</div></div>
        <div class="card stat-card"><div class="stat-label">Send failures</div><div class="stat-value">${num(dl.failed24h)}</div><div class="stat-sub">in the last 24 hours</div></div>
      </div>
      ${daily.length === 0 ? '' : `<div class="card panel" style="margin-top:12px"><div class="panel-head"><div><h2>Delivered per day</h2><p class="muted small">Last seven days, UTC days.</p></div></div><div class="table-wrap"><table class="data"><thead><tr><th>Day</th><th>Delivered</th><th></th></tr></thead><tbody>${daily.map((x) => `<tr><td>${esc(x.day)}</td><td>${num(x.n)}</td><td><div style="background:var(--accent,#4ade80);height:8px;border-radius:4px;min-width:2px;width:${Math.round((x.n / maxDay) * 100)}%"></div></td></tr>`).join('')}</tbody></table></div></div>`}
      <div class="card panel" style="margin-top:12px">
        <div class="panel-head"><div><h2>Recent deliveries</h2><p class="muted small">Newest first</p></div></div>
        ${dl.recent.length === 0 ? '<div class="empty-state">Nothing delivered yet.</div>' : `<div class="table-wrap"><table class="data"><thead><tr><th>#</th><th>To</th><th>From</th><th>Delivered</th><th>Thanks</th></tr></thead><tbody>${dl.recent.map((n) => `<tr data-note="${esc(n.id)}"><td>${esc(n.id)}</td><td>${personLine(n.recipient_id, n.recipient_label)}</td><td>${n.anonymous ? '<span class="muted">someone</span>' : personLine(n.sender_id, n.sender_label)}</td><td>${esc(fmtDate(n.sent_at))}</td><td>${n.thanked_at ? '💜 ' + esc(fmtDate(n.thanked_at)) : '—'}</td></tr>`).join('')}</tbody></table></div>`}
      </div>
      <div class="card panel" style="margin-top:12px">
        <div class="panel-head"><div><h2>Send failures</h2><p class="muted small">Cron delivery errors, newest first</p></div></div>
        ${(d.debug || []).filter((r) => r.what === 'deliver failed').length === 0 ? '<div class="empty-state">No delivery failures logged.</div>' : (d.debug || []).filter((r) => r.what === 'deliver failed').map((r) => `<div class="log-line"><div class="log-head"><span class="mono">${esc(r.at ? String(r.at).slice(0, 19).replace('T', ' ') : '')}</span><strong>${esc(r.what)}</strong></div><div class="log-detail">${esc(r.detail || '')}</div></div>`).join('')}
      </div>`
  }

  function bindDeliveries() {
    document.querySelectorAll('#content tr[data-note]').forEach((tr) => tr.addEventListener('click', () => {
      const n = (state.data.notes || []).find((x) => String(x.id) === tr.dataset.note)
      if (n) openNoteModal(n)
    }))
  }

  function viewCards(d) {
    const c = d.cards || { generations: 0, makers: 0, recent: [] }
    return `
      <div class="grid-4">
        <div class="card stat-card"><div class="stat-label">Cards generated</div><div class="stat-value">${num(c.generations)}</div><div class="stat-sub">public PDFs from the card maker</div></div>
        <div class="card stat-card"><div class="stat-label">People making cards</div><div class="stat-value">${num(c.makers)}</div><div class="stat-sub">signed in to the card maker</div></div>
      </div>
      <div class="card panel" style="margin-top:12px">
        <div class="panel-head"><div><h2>Recent generations</h2><p class="muted small">Newest first</p></div></div>
        ${c.recent.length === 0 ? '<div class="empty-state">No cards generated yet.</div>' : `<div class="table-wrap"><table class="data"><thead><tr><th>#</th><th>Maker</th><th>To</th><th>Options</th><th>Generated</th></tr></thead><tbody>${c.recent.map((g) => `<tr><td>${esc(g.id)}</td><td>${personLine(g.user_id, g.user_label)}</td><td>${esc(g.to_name || '—')}</td><td><span class="muted small">${esc(optionsLine(g.options))}</span></td><td>${esc(fmtDate(g.created_at))}</td></tr>`).join('')}</tbody></table></div>`}
      </div>`
  }

  function optionsLine(options) {
    if (!options || typeof options !== 'object') return ''
    const parts = []
    if (options.paper) parts.push(String(options.paper).toUpperCase())
    if (options.style) parts.push(String(options.style) + ' style')
    if (options.noteStyle) parts.push(String(options.noteStyle) + ' notes')
    if (options.textSize && options.textSize !== 'auto') parts.push(String(options.textSize) + ' text')
    if (options.resolution) parts.push(String(options.resolution) + ' DPI')
    return parts.join(' · ')
  }

  function filteredNotes(d) {
    const q = state.notesQuery.trim().toLowerCase()
    return (d.notes || []).filter((n) => {
      if (state.notesStatus && n.status !== state.notesStatus) return false
      if (!q) return true
      return [n.id, n.sender_label, n.sender_id, n.recipient_label, n.recipient_id, n.body, n.status, n.ai_note]
        .filter(Boolean).join(' ').toLowerCase().includes(q)
    })
  }

  function personLine(id, label, cls) {
    const fallback = label || id || ''
    return `<span class="person-line"><img class="avatar-img ${cls || 'sm'}" src="${esc(avatarUrl(id))}" alt="" loading="lazy"><span><span class="person-name" data-pname="${esc(id)}" data-fallback="${esc(fallback)}">${esc(fallback)}</span><span class="person-meta" data-pmeta="${esc(id)}">${esc(id)}</span></span></span>`
  }

  function noteRow(n) {
    const bulk = n.bulk_group ? `<span class="badge badge-gold">Bulk #${esc(n.bulk_group)}</span>` : ''
    const sender = n.sender_label || n.sender_id
    const recipient = n.recipient_label || n.recipient_id
    return `<tr data-note="${esc(n.id)}" class="clickable">
      <td class="cell-nowrap mono muted">#${esc(n.id)}</td>
      <td><div class="person-cell"><img class="avatar-img sm" src="${esc(avatarUrl(n.sender_id))}" alt="" loading="lazy"><div class="person-text"><div><span class="person-name" data-pname="${esc(n.sender_id)}" data-fallback="${esc(sender)}">${esc(sender)}</span>${n.anonymous ? ' <span class="badge">anon</span>' : ''}</div><div class="muted small">→ <span data-pname="${esc(n.recipient_id)}" data-fallback="${esc(recipient)}">${esc(recipient)}</span></div></div></div></td>
      <td><div class="cell-body">${esc(n.body || '')}</div>${bulk}</td>
      <td>${statusBadge(n.status)}</td>
      <td>${aiBadge(n)}</td>
      <td class="cell-nowrap muted small">${esc(fmtDate(n.created_at))}</td>
    </tr>`
  }

  function viewNotes(d) {
    const rows = filteredNotes(d)
    return `
      <div class="toolbar">
        <input class="input" id="notes-search" placeholder="Search notes, people, ids…" value="${esc(state.notesQuery)}">
        <select class="input" id="notes-status" style="max-width:180px">
          ${['', 'pending', 'approved', 'sent', 'rejected', 'held', 'withdrawn', 'cancelled'].map((s) => `<option value="${s}" ${state.notesStatus === s ? 'selected' : ''}>${s ? statusInfo(s)[0] : 'All statuses'}</option>`).join('')}
        </select>
        <span class="muted small">${num(rows.length)} of ${num(d.notes.length)} notes</span>
      </div>
      <div class="table-wrap">
        ${rows.length === 0 ? '<div class="empty-state">No notes match that filter.</div>' : `<table class="data"><thead><tr><th>#</th><th>From → to</th><th>Note</th><th>Status</th><th>Hack Club AI</th><th>Created</th></tr></thead><tbody>${rows.map(noteRow).join('')}</tbody></table>`}
      </div>`
  }

  function bindNotes() {
    const search = document.getElementById('notes-search')
    if (search) search.addEventListener('input', () => { state.notesQuery = search.value; const c = document.getElementById('content'); c.innerHTML = viewNotes(state.data); bindNotes(); hydrateVisibleProfiles(); const el = document.getElementById('notes-search'); el.focus(); el.setSelectionRange(el.value.length, el.value.length) })
    const sel = document.getElementById('notes-status')
    if (sel) sel.addEventListener('change', () => { state.notesStatus = sel.value; render() })
    document.querySelectorAll('#content tr[data-note]').forEach((tr) => tr.addEventListener('click', () => {
      const n = state.data.notes.find((x) => String(x.id) === tr.dataset.note)
      if (n) openNoteModal(n)
    }))
  }

  function openNoteModal(n) {
    const isBulk = Boolean(n.bulk_group)
    const actions = []
    if (!isBulk) {
      if (n.status === 'pending') {
        actions.push({ label: 'Approve', cls: 'btn-primary', onClick: () => doNoteAction(n.id, 'approve') })
        actions.push({ label: 'Reject…', cls: 'btn-danger', onClick: () => openRejectModal(n, 'note') })
      }
      if (n.status === 'approved') actions.push({ label: 'Retract…', cls: 'btn-danger', onClick: () => openRetractModal(n) })
    } else {
      actions.push({ label: `Open bulk group #${n.bulk_group}`, cls: 'btn-secondary', onClick: () => { closeModal(); state.section = 'bulk'; render() } })
    }
    actions.push({ label: 'Close', cls: 'btn-ghost', onClick: closeModal })
    openModal({
      title: `Note #${n.id}`,
      html: `
        <div class="tag-row" style="margin-bottom:10px">${statusBadge(n.status)} ${n.anonymous ? '<span class="badge">anonymous</span>' : ''} ${n.bulk_group ? `<span class="badge badge-gold">bulk #${esc(n.bulk_group)}</span>` : ''} ${aiBadge(n)}</div>
        <div class="note-detail-body">${esc(n.body || '')}</div>
        <div class="kv-list">
          <div class="k">From</div><div class="v">${personLine(n.sender_id, n.sender_label)}</div>
          <div class="k">To</div><div class="v">${personLine(n.recipient_id, n.recipient_label)}</div>
          <div class="k">Created</div><div class="v">${esc(fmtDate(n.created_at))}</div>
          <div class="k">Reviewed</div><div class="v">${esc(n.reviewed_by || '—')} ${n.reviewed_at ? '· ' + esc(fmtDate(n.reviewed_at)) : ''}</div>
          ${n.reject_reason ? `<div class="k">Reject reason</div><div class="v">${esc(n.reject_reason)}${n.reject_detail ? ' — ' + esc(n.reject_detail) : ''}</div>` : ''}
          ${n.ai_score != null ? `<div class="k">Hack Club AI review</div><div class="v">badness ${esc(n.ai_score)}/10 (${esc(n.ai_decision)})${n.ai_note ? ' — ' + esc(n.ai_note) : ''}<div class="muted small">${esc(n.ai_model || '')}</div></div>` : ''}
          ${n.sent_at ? `<div class="k">Delivered</div><div class="v">${esc(fmtDate(n.sent_at))}</div>` : ''}
        </div>`,
      actions,
    })
    loadProfiles([n.sender_id, n.recipient_id])
  }

  async function doNoteAction(id, action, body) {
    try {
      await post(`/admin/api/notes/${id}/${action}`, body || {})
      closeModal()
      toast('Saved')
      await reload()
    } catch (err) { toast(err.message, true) }
  }
  function openRejectModal(target, kind) {
    openModal({
      title: kind === 'bulk' ? 'Reject bulk group' : 'Reject note',
      html: `<div class="form-stack">
        <label class="field"><span>Reason</span>
          <select class="input" id="reject-reason">
            <option value="unkind">Unkind</option>
            <option value="spam">Spam</option>
            <option value="other">Other</option>
          </select>
        </label>
        <label class="field"><span>Detail (shown to the sender)</span><textarea class="input" id="reject-detail" placeholder="Why is this being rejected?"></textarea></label>
      </div>`,
      actions: [
        { label: 'Cancel', cls: 'btn-ghost', onClick: closeModal },
        { label: 'Reject', cls: 'btn-danger', onClick: async () => {
          const reason = document.getElementById('reject-reason').value
          const detail = document.getElementById('reject-detail').value.trim()
          if (reason === 'other' && !detail) return toast('Write a short reason.', true)
          try {
            if (kind === 'bulk') await post(`/admin/api/bulk/${target.id}/reject`, { reason, detail })
            else await post(`/admin/api/notes/${target.id}/reject`, { reason, detail })
            closeModal(); toast('Rejected'); await reload()
          } catch (err) { toast(err.message, true) }
        } },
      ],
    })
  }
  function openRetractModal(n) {
    openModal({
      title: 'Retract approval',
      html: `<p class="muted">Sends the note back to pending and removes its public feed line.</p>
        <label class="field" style="margin-top:10px"><span>Reason</span><textarea class="input" id="retract-reason" placeholder="Why is this being retracted?"></textarea></label>`,
      actions: [
        { label: 'Cancel', cls: 'btn-ghost', onClick: closeModal },
        { label: 'Retract', cls: 'btn-danger', onClick: async () => {
          const reason = document.getElementById('retract-reason').value.trim()
          if (!reason) return toast('Write a short reason.', true)
          try { await post(`/admin/api/notes/${n.id}/retract`, { reason }); closeModal(); toast('Retracted'); await reload() }
          catch (err) { toast(err.message, true) }
        } },
      ],
    })
  }

  function viewBulk(d) {
    const groups = d.bulkGroups || []
    if (!groups.length) return '<div class="card panel"><div class="empty-state">No bulk notes yet.</div></div>'
    return groups.map((g) => {
      const notes = (d.notes || []).filter((n) => n.bulk_group === g.id)
      const ai = bulkAi(d, g.id)
      const senderLabel = (notes[0] && notes[0].sender_label) || g.sender_id
      const recipients = notes.map((n) => `<span class="badge">${esc(n.recipient_label || n.recipient_id)}</span>`).join('')
      const actions = []
      if (g.status === 'pending_review') {
        actions.push(`<button class="btn btn-primary btn-sm" data-bulk-approve="${g.id}">Approve all ${g.note_count}</button>`)
        actions.push(`<button class="btn btn-danger btn-sm" data-bulk-reject="${g.id}">Reject all ${g.note_count}</button>`)
      }
      return `<div class="card bulk-card">
        <div class="bulk-head">
          <div class="tag-row">${bulkBadge(g.status)} <span class="badge">${esc(g.note_count)} notes</span> ${ai ? aiBadge(ai) : ''}</div>
          <span class="muted small">${esc(fmtDate(g.created_at))}</span>
        </div>
        <div class="bulk-meta"><span>From</span>${personLine(g.sender_id, senderLabel)}${g.anonymous === 1 ? '<span>· anonymous publicly</span>' : ''}${g.approved_by ? `<span>· decided by ${esc(g.approved_by === 'ai' ? 'AI' : g.approved_by)}</span>` : ''}</div>
        <div class="bulk-body">${esc(g.body)}</div>
        <div class="recipient-list">${recipients}</div>
        ${ai && ai.ai_note ? `<p class="muted small" style="margin:10px 0 0">🤖 Hack Club AI note: ${esc(ai.ai_note)}</p>` : ''}
        ${g.reject_reason ? `<p class="muted small" style="margin:10px 0 0">Rejected: ${esc(g.reject_reason)}${g.reject_detail ? ' — ' + esc(g.reject_detail) : ''}</p>` : ''}
        ${actions.length ? `<div class="panel-actions">${actions.join('')}</div>` : ''}
      </div>`
    }).join('')
  }

  function bindBulk() {
    document.querySelectorAll('[data-bulk-approve]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true
      try { await post(`/admin/api/bulk/${b.dataset.bulkApprove}/approve`); toast('Approved all notes in the group'); await reload() }
      catch (err) { toast(err.message, true); b.disabled = false }
    }))
    document.querySelectorAll('[data-bulk-reject]').forEach((b) => b.addEventListener('click', () => {
      const g = state.data.bulkGroups.find((x) => String(x.id) === b.dataset.bulkReject)
      if (g) openRejectModal(g, 'bulk')
    }))
  }

  function filteredPeople(d) {
    const q = state.peopleQuery.trim().toLowerCase()
    if (!q) return d.people || []
    return (d.people || []).filter((p) => [p.label, p.user_id, p.banned_reason].filter(Boolean).join(' ').toLowerCase().includes(q))
  }
  function viewPeople(d) {
    const owner = d.user && d.user.isOwner ? null : null
    const rows = filteredPeople(d)
    return `
      <div class="toolbar">
        <input class="input" id="people-search" placeholder="Search people or ids…" value="${esc(state.peopleQuery)}">
        <span class="muted small">${num(rows.length)} of ${num(d.people.length)} people</span>
      </div>
      <div class="table-wrap">
        ${rows.length === 0 ? '<div class="empty-state">Nobody matches that search.</div>' : `<table class="data"><thead><tr><th>Person</th><th>Flags</th><th>First seen</th><th>Actions</th></tr></thead><tbody>${rows.map((p) => {
          const owner = p.user_id === 'U0AEYDUCLKF'
          const flags = [
            p.is_admin ? '<span class="badge badge-green">Admin</span>' : '',
            owner ? '<span class="badge badge-gold">Owner</span>' : '',
            p.opted_out ? '<span class="badge badge-amber">Opted out</span>' : '',
            p.banned ? `<span class="badge badge-red" title="${esc(p.banned_reason || '')}">Banned</span>` : '',
            p.demo ? '<span class="badge badge-blue">Demo</span>' : '',
          ].filter(Boolean).join(' ')
          const acts = []
          if (!owner) {
            if (p.banned) acts.push(`<button class="btn btn-secondary btn-sm" data-person="unban" data-id="${esc(p.user_id)}">Unban</button>`)
            else acts.push(`<button class="btn btn-secondary btn-sm" data-person="ban" data-id="${esc(p.user_id)}">Ban…</button>`)
            acts.push(p.is_admin
              ? `<button class="btn btn-secondary btn-sm" data-person="remove_admin" data-id="${esc(p.user_id)}">Remove admin</button>`
              : `<button class="btn btn-secondary btn-sm" data-person="make_admin" data-id="${esc(p.user_id)}">Make admin</button>`)
            acts.push(p.opted_out
              ? `<button class="btn btn-secondary btn-sm" data-person="opt_in" data-id="${esc(p.user_id)}">Opt in</button>`
              : `<button class="btn btn-secondary btn-sm" data-person="opt_out" data-id="${esc(p.user_id)}">Opt out</button>`)
          }
          const label = p.label || p.user_id
          return `<tr><td><div class="person-cell"><img class="avatar-img" src="${esc(avatarUrl(p.user_id))}" alt="" loading="lazy"><div class="person-text"><div class="person-name" data-pname="${esc(p.user_id)}" data-fallback="${esc(label)}">${esc(label)}</div><div class="person-meta" data-pmeta="${esc(p.user_id)}">${esc(p.user_id)}</div>${p.banned && p.banned_reason ? `<div class="muted small">Reason: ${esc(p.banned_reason)}</div>` : ''}</div></div></td><td><div class="tag-row">${flags || '<span class="muted small">—</span>'}</div></td><td class="muted small cell-nowrap">${esc(fmtDay(p.first_seen))}</td><td><div class="cell-actions">${acts.join('') || '<span class="muted small">—</span>'}</div></td></tr>`
        }).join('')}</tbody></table>`}
      </div>`
  }
  function bindPeople() {
    const search = document.getElementById('people-search')
    if (search) search.addEventListener('input', () => { state.peopleQuery = search.value; document.getElementById('content').innerHTML = viewPeople(state.data); bindPeople(); hydrateVisibleProfiles(); const el = document.getElementById('people-search'); el.focus(); el.setSelectionRange(el.value.length, el.value.length) })
    document.querySelectorAll('[data-person]').forEach((b) => b.addEventListener('click', () => {
      const action = b.dataset.person
      const id = b.dataset.id
      if (action === 'ban') {
        openModal({
          title: 'Ban person',
          html: `<p class="muted">Banning rejects their active notes and stops them sending.</p><label class="field" style="margin-top:10px"><span>Reason (they see it)</span><input class="input" id="ban-reason" placeholder="Why are they being banned?"></label>`,
          actions: [
            { label: 'Cancel', cls: 'btn-ghost', onClick: closeModal },
            { label: 'Ban', cls: 'btn-danger', onClick: async () => {
              const reason = document.getElementById('ban-reason').value.trim()
              if (!reason) return toast('Write a reason.', true)
              try { await post(`/admin/api/people/${id}/ban`, { reason }); closeModal(); toast('Banned'); await reload() }
              catch (err) { toast(err.message, true) }
            } },
          ],
        })
      } else {
        b.disabled = true
        post(`/admin/api/people/${id}/${action}`).then(async () => { toast('Saved'); await reload() }).catch((err) => { toast(err.message, true); b.disabled = false })
      }
    }))
  }

  function viewSettings(d) {
    const s = d.settings || {}
    const people = d.people || []
    const bulkIds = (s.bulk_access || '').split(/[\s,]+/).filter(Boolean)
    const bulkNames = bulkIds.map((id) => {
      const p = people.find((x) => x.user_id === id)
      return `<span class="badge badge-gold">${esc(p ? p.label : id)}</span>`
    }).join('')
    const check = (name, label, hint) => `<label class="check-row"><input type="checkbox" name="${name}" ${s[name] === '1' ? 'checked' : ''}><span>${esc(label)}${hint ? `<small>${esc(hint)}</small>` : ''}</span></label>`
    return `
      <form id="settings-form">
        <div class="card panel">
          <div class="panel-head"><div><h2>Schedule</h2><p class="muted small">Shown in your local timezone.</p></div></div>
          <div class="settings-grid">
            <label class="field"><span>Submissions open</span><input class="input" type="datetime-local" name="submissions_open" value="${esc(isoToLocalInput(s.submissions_open))}"></label>
            <label class="field"><span>Submissions close</span><input class="input" type="datetime-local" name="submissions_close" value="${esc(isoToLocalInput(s.submissions_close))}"></label>
            <label class="field"><span>Admin submissions close</span><input class="input" type="datetime-local" name="admin_close" value="${esc(isoToLocalInput(s.admin_close))}"><small class="hint">Optional: admins can keep submitting until this later time. Empty = admins stop with everyone.</small></label>
            <label class="field"><span>Review closes</span><input class="input" type="datetime-local" name="review_close" value="${esc(isoToLocalInput(s.review_close))}"></label>
            <label class="field"><span>Heads-up at</span><input class="input" type="datetime-local" name="heads_up_at" value="${esc(isoToLocalInput(s.heads_up_at))}"></label>
          </div>
        </div>
        <div class="card panel">
          <div class="panel-head"><div><h2>What people can do</h2><p class="muted small">Private access only controls who sees the Bulk tab.</p></div></div>
          <div class="settings-grid">
            <div style="display:flex;flex-direction:column;gap:8px">
              ${check('submissions_paused', 'Pause submissions')}
              ${check('allow_anonymous', 'Allow anonymous notes')}
              ${check('allow_withdraw', 'Allow withdrawing after approval')}
              ${check('allow_edit', 'Allow editing a note after sending it in')}
              ${check('queue_nudge', 'Nudge the review channel when notes wait too long')}
              ${check('demo_on', 'Demo mode')}
            </div>
            <div style="display:flex;flex-direction:column;gap:14px">
              <label class="field"><span>Who may send notes (Slack IDs)</span><input class="input" name="sender_allowlist" value="${esc(s.sender_allowlist || '')}" placeholder="Empty = everyone"><small class="hint">Space or comma separated member IDs.</small></label>
              <label class="field"><span>Bulk notes — private access (Slack IDs)</span><input class="input" name="bulk_access" value="${esc(s.bulk_access || '')}" placeholder="Add member IDs here"><small class="hint">Normal members never see the Bulk tab unless they are listed here.</small>
                <div class="people-chips">${bulkNames || '<span class="muted small">Nobody has private access yet.</span>'}</div>
              </label>
            </div>
          </div>
        </div>
        <div class="card panel">
          <div class="panel-head"><div><h2>Limits</h2><p class="muted small">Active notes (pending, approved, sent) per cap.</p></div></div>
          <div class="settings-grid">
            <label class="field"><span>Per sender → recipient pair</span><input class="input" type="number" min="1" name="cap_pair" value="${esc(s.cap_pair || '')}"></label>
            <label class="field"><span>Per sender</span><input class="input" type="number" min="1" name="cap_sender" value="${esc(s.cap_sender || '')}"></label>
            <label class="field"><span>Per recipient</span><input class="input" type="number" min="1" name="cap_recipient" value="${esc(s.cap_recipient || '')}"></label>
          </div>
        </div>
        <div class="card panel">
          <div class="panel-head"><div><h2>Hack Club AI review</h2><p class="muted small">Hack Club AI first pass. Auto-approve at or below, auto-reject at or above.</p></div><span class="badge badge-ai">🤖</span></div>
          <div class="settings-grid">
            ${check('ai_review_enabled', 'Enable AI first-pass review', 'Requires the HACKCLUB_AI_API_KEY secret on Orchard.')}
            <label class="field"><span>Model</span><input class="input mono" name="ai_model" value="${esc(s.ai_model || 'mistralai/mistral-nemo')}"></label>
            <label class="field"><span>Auto-approve max badness (1–10)</span><input class="input" type="number" min="1" max="10" name="ai_auto_approve_max" value="${esc(s.ai_auto_approve_max || '4')}"></label>
            <label class="field"><span>Auto-reject min badness (1–10)</span><input class="input" type="number" min="1" max="10" name="ai_auto_reject_min" value="${esc(s.ai_auto_reject_min || '9')}"></label>
          </div>
        </div>
        <div class="card panel">
          <div class="panel-head"><div><h2>Channel ping</h2><p class="muted small">How the bot pings the #xmas-notes channel when you send one from here or the app home.</p></div></div>
          <div class="settings-grid">
            <label class="field"><span>Ping</span><select class="input" name="ping_mention">
              <option value=""${s.ping_mention === '' ? ' selected' : ''}>no @ping — message only</option>
              <option value="channel"${s.ping_mention !== '' && s.ping_mention !== 'here' ? ' selected' : ''}>@channel — everyone in the channel</option>
              <option value="here"${s.ping_mention === 'here' ? ' selected' : ''}>@here — active members only</option>
            </select></label>
            <label class="field"><span>Ping style</span><select class="input" name="ping_style">
              <option value="inline"${s.ping_style !== 'separate' ? ' selected' : ''}>built into the message text</option>
              <option value="separate"${s.ping_style === 'separate' ? ' selected' : ''}>a separate @ping after the message</option>
            </select></label>
            <label class="check-row"><input type="checkbox" name="ping_thread_emoji" ${s.ping_thread_emoji === '1' ? 'checked' : ''}><span>send a :thread: emoji line after the message</span></label>
          </div>
          <div class="form-actions"><button class="btn btn-secondary" type="button" id="send-ping-btn">Send a ping…</button></div>
        </div>
        <div class="form-actions"><button class="btn btn-primary" type="submit">Save settings</button></div>
      </form>`
  }

  function bindSettings() {
    const form = document.getElementById('settings-form')
    if (!form) return
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      const fd = new FormData(form)
      const body = {}
      for (const key of ['submissions_open', 'submissions_close', 'review_close', 'heads_up_at']) {
        const v = String(fd.get(key) || '')
        if (!v) return toast('Fill in all schedule times.', true)
        body[key] = new Date(v).toISOString()
      }
      const adminClose = String(fd.get('admin_close') || '')
      body.admin_close = adminClose ? new Date(adminClose).toISOString() : ''
      for (const key of ['submissions_paused', 'allow_anonymous', 'allow_withdraw', 'allow_edit', 'queue_nudge', 'demo_on', 'ai_review_enabled']) {
        body[key] = fd.get(key) ? '1' : '0'
      }
      body.sender_allowlist = String(fd.get('sender_allowlist') || '')
      body.bulk_access = String(fd.get('bulk_access') || '')
      for (const key of ['cap_pair', 'cap_sender', 'cap_recipient', 'ai_auto_approve_max', 'ai_auto_reject_min']) {
        body[key] = Number(fd.get(key))
      }
      body.ai_model = String(fd.get('ai_model') || '')
      body.ping_mention = String(fd.get('ping_mention') || '')
      body.ping_style = String(fd.get('ping_style') || 'inline')
      body.ping_thread_emoji = fd.get('ping_thread_emoji') ? '1' : '0'
      const btn = form.querySelector('button[type=submit]')
      btn.disabled = true; btn.textContent = 'Saving…'
      try { await post('/admin/api/settings', body); toast('Settings saved'); await reload() }
      catch (err) { toast(err.message, true); btn.disabled = false; btn.textContent = 'Save settings' }
    })
    const pingBtn = document.getElementById('send-ping-btn')
    if (pingBtn) {
      pingBtn.addEventListener('click', () => {
        // The test ping uses the format exactly as set on this page, saved or not.
        const mention = form.querySelector('[name="ping_mention"]').value
        const style = form.querySelector('[name="ping_style"]').value
        const threadEmoji = form.querySelector('[name="ping_thread_emoji"]').checked
        openModal({
          title: 'Send a ping to #xmas-notes',
          html: `<label class="field"><span>Message</span><textarea class="input" id="ping-message" rows="5" maxlength="2000" placeholder="what should the channel hear?"></textarea><small class="hint">posted as the bot, exactly as written. the ping format follows the settings on this page.</small></label>`,
          actions: [
            {
              label: 'Send ping',
              cls: 'btn-primary',
              onClick: async (card) => {
                const btn = card.querySelector('[data-modal-action="0"]')
                const text = String(card.querySelector('#ping-message').value || '').trim()
                if (!text) { toast('Write a message to send.', true); return }
                btn.disabled = true; btn.textContent = 'Sending…'
                try {
                  const r = await post('/admin/api/ping', { message: text, mention, style, threadEmoji })
                  toast(r.messages > 1 ? `Ping sent — ${r.messages} messages in #xmas-notes` : 'Ping sent to #xmas-notes')
                  closeModal()
                } catch (err) {
                  toast(err.message, true)
                  btn.disabled = false; btn.textContent = 'Send ping'
                }
              },
            },
          ],
          onMount(card) { card.querySelector('#ping-message').focus() },
        })
      })
    }
  }

  function viewActivity(d) {
    const audit = d.audit || []
    const debug = d.debug || []
    return `<div class="grid-2">
      <div class="card panel">
        <div class="panel-head"><div><h2>Audit log</h2><p class="muted small">Admin actions, newest first</p></div></div>
        ${audit.length === 0 ? '<div class="empty-state">Nothing logged yet.</div>' : audit.map((r) => `<div class="audit-row"><span class="audit-time">${esc(fmtDate(r.created_at))}</span><span><span class="audit-actor"><img class="avatar-img sm" src="${esc(avatarUrl(r.actor_id))}" alt="" loading="lazy"><strong data-pname="${esc(r.actor_id || '')}" data-fallback="${esc(r.actor_id || '')}">${esc(r.actor_id)}</strong></span> ${esc(r.action)} ${r.target ? `<span class="mono">${esc(r.target)}</span>` : ''}${r.detail ? ` <span class="muted">${esc(r.detail)}</span>` : ''}</span></div>`).join('')}
      </div>
      <div class="card panel">
        <div class="panel-head"><div><h2>Debug log</h2><p class="muted small">Latest bot diagnostics</p></div></div>
        ${debug.length === 0 ? '<div class="empty-state">No debug entries.</div>' : debug.map((r) => `<div class="log-line"><div class="log-head"><span class="mono">${esc(r.at ? String(r.at).slice(0, 19).replace('T', ' ') : '')}</span><strong>${esc(r.what)}</strong></div><div class="log-detail">${esc(r.detail || '')}</div></div>`).join('')}
      </div>
    </div>`
  }

  function viewBackups() {
    return `<div class="grid-2">
      <div class="card panel">
        <div class="panel-head"><div><h2>Download a backup</h2><p class="muted small">Full JSONL export of every app table, including notes and people.</p></div><span class="badge badge-green">Admin only</span></div>
        <div class="panel-actions">
          <a class="btn btn-primary" href="/admin/api/backup">Download full backup (JSONL)</a>
        </div>
      </div>
      <div class="card panel">
        <div class="panel-head"><div><h2>CSV exports</h2><p class="muted small">Quick slices for spreadsheets.</p></div></div>
        <div class="panel-actions">
          <a class="btn btn-secondary" href="/admin/api/export.csv?table=notes">Notes CSV</a>
          <a class="btn btn-secondary" href="/admin/api/export.csv?table=people">People CSV</a>
          <a class="btn btn-secondary" href="/admin/api/export.csv?table=bulk_groups">Bulk groups CSV</a>
        </div>
      </div>
    </div>
    <div class="card panel" style="margin-top:12px">
      <div class="panel-head"><div><h2>Orchard backups</h2></div></div>
      <p class="muted">Orchard's managed Postgres also takes a daily backup around 03:20 UTC. This page's download is an app-level snapshot you can take at any time.</p>
    </div>`
  }

  function viewOrchard(d) {
    const o = d.orchard
    return `<div class="grid-4">
      <div class="card stat-card"><div class="stat-label">Deployment</div><div class="stat-value" style="font-size:20px">${esc(o.status)}</div><div class="stat-sub">${esc(o.deployment)}</div></div>
      <div class="card stat-card"><div class="stat-label">Memory</div><div class="stat-value" style="font-size:20px">${o.memoryMB} / ${o.memoryLimitMB} MB</div><div class="meter"><span style="width:${Math.min(100, o.memoryPct)}%"></span></div><div class="stat-sub">${o.memoryPct}% of limit</div></div>
      <div class="card stat-card"><div class="stat-label">CPU</div><div class="stat-value" style="font-size:20px">${o.cpuPct}%</div><div class="stat-sub">request ${o.cpuRequestMilli}m</div></div>
      <div class="card stat-card"><div class="stat-label">Postgres</div><div class="stat-value" style="font-size:20px">${o.dbSizeMB} MB</div><div class="stat-sub">${o.dbLatencyMs} ms query</div></div>
    </div>
    <div class="card panel" style="margin-top:12px">
      <div class="panel-head"><div><h2>Orchard runtime</h2><p class="muted small">Live from this container</p></div><span class="badge badge-green">${esc(o.status)}</span></div>
      <div class="kv-list">
        <div class="k">Build tag</div><div class="v mono">${esc(o.buildTag)}</div>
        <div class="k">Pod</div><div class="v mono">${esc(o.pod)}</div>
        <div class="k">Node</div><div class="v mono">${esc(o.node)}</div>
        <div class="k">Uptime (process)</div><div class="v">${esc(fmtUptime(o.uptimeSeconds))}</div>
        <div class="k">Requests since start</div><div class="v tabular">${num(o.requestsSinceStart)}</div>
        <div class="k">Database size</div><div class="v tabular">${o.dbSizeMB} MB</div>
        <div class="k">Health endpoint</div><div class="v"><a href="/status.json" target="_blank" rel="noopener">/status.json ↗</a></div>
      </div>
      <div class="panel-actions"><button class="btn btn-secondary btn-sm" id="orchard-refresh">Refresh stats</button></div>
    </div>`
  }

  // bind overview buttons after insertion too
  const originalRender = render
  window.addEventListener('DOMContentLoaded', () => {})
  document.addEventListener('click', (e) => {
    if (e.target && e.target.id === 'orchard-refresh') reload()
  })

  // nav + global buttons
  document.querySelectorAll('#side-nav .nav-item').forEach((b) => {
    b.addEventListener('click', () => { state.section = b.dataset.section; render(); if (state.section === 'overview') attachOverview() })
  })
  document.getElementById('refresh-btn').addEventListener('click', async () => { await reload(); toast('Refreshed') })
  document.getElementById('logout-btn').addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {})
    window.location.href = '/login'
  })

  // Hook overview bindings whenever overview renders
  const contentEl = document.getElementById('content')
  const observer = new MutationObserver(() => { if (state.section === 'overview') attachOverview() })
  observer.observe(contentEl, { childList: true })

  loadData()
})()
