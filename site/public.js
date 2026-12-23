// Public site: simple tabbed stats + admin login forms.
(function () {
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  }
  function num(n) {
    return new Intl.NumberFormat('en-GB').format(Number(n || 0))
  }
  function fmtDateTime(iso) {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return '—'
    return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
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

  // --- Cachet profiles for the leaderboard -------------------------------
  const CACHET_USERS = 'https://cachet.hackclub.com/users/'
  const CACHET_STORE = 'xmas-cachet-profiles'
  const CACHET_TTL_MS = 6 * 60 * 60 * 1000
  let cachetCache = null
  let cachetSaveTimer = null

  function cachetStore() {
    if (cachetCache) return cachetCache
    cachetCache = {}
    try {
      const raw = localStorage.getItem(CACHET_STORE)
      if (raw) {
        const saved = JSON.parse(raw)
        if (saved && saved.expires > Date.now() && saved.data) cachetCache = saved.data
      }
    } catch (err) {}
    return cachetCache
  }
  function saveCachetSoon() {
    if (cachetSaveTimer) return
    cachetSaveTimer = setTimeout(() => {
      cachetSaveTimer = null
      try {
        localStorage.setItem(
          CACHET_STORE,
          JSON.stringify({ expires: Date.now() + CACHET_TTL_MS, data: cachetStore() })
        )
      } catch (err) {}
    }, 400)
  }
  function applyCachetProfile(id, p) {
    document.querySelectorAll('[data-cachet-name="' + id + '"]').forEach((el) => {
      const name = (p && (p.displayName || p.realName)) || el.getAttribute('data-fallback') || id
      el.textContent = name
    })
  }
  function hydrateCachetProfiles() {
    const ids = [...new Set([...document.querySelectorAll('[data-cachet-id]')].map((el) => el.getAttribute('data-cachet-id')))]
    ids.forEach((id) => {
      if (!id) return
      const store = cachetStore()
      if (store[id]) {
        applyCachetProfile(id, store[id])
        return
      }
      fetch(CACHET_USERS + encodeURIComponent(id))
        .then((res) => (res.ok ? res.json() : null))
        .then((j) => {
          if (!j) return
          const p = {
            displayName: String(j.displayName || ''),
            realName: String(j.realName || ''),
            pronouns: String(j.pronouns || ''),
          }
          store[id] = p
          saveCachetSoon()
          applyCachetProfile(id, p)
        })
        .catch(() => {})
    })
  }
  document.addEventListener(
    'error',
    (e) => {
      const el = e.target
      if (el && el.tagName === 'IMG' && el.classList.contains('lb-avatar')) el.classList.add('broken')
    },
    true
  )

  // --- copy buttons ---
  document.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('[data-copy]') : null
    if (!btn) return
    const text = btn.getAttribute('data-copy') || ''
    const done = () => {
      btn.classList.add('copied')
      setTimeout(() => btn.classList.remove('copied'), 1400)
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => {})
    }
  })

  // --- public tabs ---
  const viewHome = document.getElementById('view-home')
  const viewCard = document.getElementById('view-card')
  const viewStat = document.getElementById('view-stat')
  const TAB_IDS = ['home', 'card', 'notes', 'approved', 'delivered', 'people', 'leaderboard', 'daily', 'schedule', 'orchard']
  function isDataTab(id) {
    return id !== 'home' && id !== 'card'
  }
  let stats = null
  let loading = false
  let leaderboardView = 'reviewers'
  try {
    const savedView = localStorage.getItem('xmas-leaderboard-view')
    if (savedView === 'reviewers' || savedView === 'senders') leaderboardView = savedView
  } catch (err) {}

  function row(k, v) {
    return `<div class="row"><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></div>`
  }
  function statBig(kicker, value, note) {
    return `<p class="kicker">${esc(kicker)}</p><div class="stat-number">${esc(value)}</div>${note ? `<p class="stat-note">${esc(note)}</p>` : ''}`
  }
  function renderStat(id) {
    if (!stats) return '<p class="loading">loading…</p>'
    const d = stats
    if (id === 'notes') return statBig('notes written', num(d.total), `${num(d.senders)} people have written one.`)
    if (id === 'approved') return statBig('approved', num(d.approved), 'checked and ready for Christmas Day.')
    if (id === 'delivered') return statBig('delivered', num(d.delivered), 'arrived at local midnight on 25 December.')
    if (id === 'people') return statBig('people getting notes', num(d.recipients), `written by ${num(d.senders)} people so far.`)
    if (id === 'leaderboard') {
      const isSenders = leaderboardView === 'senders'
      const board = (isSenders ? d.senderLeaderboard : d.leaderboard) || []
      const fallbackLabel = isSenders ? 'a sender' : 'a reviewer'
      const totalLabel = isSenders ? 'notes' : 'reviewed'
      const toggle = `<div class="lb-toggle" role="tablist" aria-label="Leaderboard"><button type="button" class="lb-toggle-btn${isSenders ? '' : ' active'}" data-lb-view="reviewers" role="tab" aria-selected="${!isSenders}">reviewers</button><button type="button" class="lb-toggle-btn${isSenders ? ' active' : ''}" data-lb-view="senders" role="tab" aria-selected="${isSenders}">senders</button></div>`
      if (board.length === 0) {
        return `<p class="kicker">leaderboard</p>${toggle}<p class="stat-note">${isSenders ? 'no notes yet.' : 'no reviews yet.'}</p>`
      }
      const rows = board
        .map((r, i) => {
          const userId = String(r.userId || '')
          const fallback = String(r.name || userId || fallbackLabel)
          const initial = (fallback.trim()[0] || '?').toUpperCase()
          const rank = i + 1
          const sub = isSenders
            ? [
                r.approved ? `${num(r.approved)} approved` : '',
                r.pending ? `${num(r.pending)} waiting` : '',
                r.sent ? `${num(r.sent)} sent` : '',
              ]
                .filter(Boolean)
                .join(' · ') || 'no live notes'
            : `${num(r.approved)} approved · ${num(r.rejected)} rejected`
          return `<div class="lb-row"><span class="lb-rank${rank <= 3 ? ' top' : ''}">${rank}</span><span class="lb-avatar-wrap"><span class="lb-initial">${esc(initial)}</span><img class="lb-avatar" src="${esc(CACHET_USERS + encodeURIComponent(userId) + '/r')}" alt="" loading="lazy"></span><span class="lb-person" data-cachet-id="${esc(userId)}"><span class="lb-name" data-cachet-name="${esc(userId)}" data-fallback="${esc(fallback)}">${esc(fallback)}</span><span class="lb-sub">${sub}</span></span><span class="lb-total">${num(r.total)}<span class="lb-total-label">${totalLabel}</span></span></div>`
        })
        .join('')
      const total = board.reduce((n, r) => n + Number(r.total || 0), 0)
      const note = isSenders
        ? `${num(total)} named notes from ${num(board.length)} senders. anonymous notes don't count.`
        : `${num(total)} human reviews by ${num(board.length)} reviewers. anonymous notes count.`
      return `<p class="kicker">leaderboard</p>${toggle}<div class="lb">${rows}</div><p class="stat-note">${note}</p>`
    }
    if (id === 'daily') {
      const daily = d.daily || []
      const max = Math.max(1, ...daily.map((x) => x.n))
      const rows = daily
        .map((x) => {
          const date = new Date(x.day + 'T00:00:00Z')
          const label = date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
          const pct = Math.max(2, Math.round((x.n / max) * 100))
          return `<div class="daily-row"><span class="daily-day">${esc(label)}</span><div class="daily-track"><div class="daily-bar" style="width:${pct}%"></div></div><span class="daily-count">${num(x.n)}</span></div>`
        })
        .join('')
      return `<p class="kicker">notes written per day</p><div class="daily">${rows}</div>`
    }
    if (id === 'schedule') {
      const s = d.schedule || {}
      const phaseText =
        s.phase === 'paused'
          ? 'submissions are paused for a moment.'
          : s.phase === 'upcoming'
            ? 'submissions are not open yet.'
            : s.phase === 'closed'
              ? 'submissions are closed. notes are being checked and delivered.'
              : 'submissions are open.'
      return `<p class="kicker">schedule</p><p class="stat-note">${esc(phaseText)}</p><div class="rows">${[
        row('submissions open', fmtDateTime(s.submissionsOpen)),
        row('submissions close', fmtDateTime(s.submissionsClose)),
        row('review closes', fmtDateTime(s.reviewClose)),
        row('notes arrive', '25 Dec · local midnight'),
      ].join('')}</div>`
    }
    if (id === 'orchard') {
      const o = d.orchard || {}
      return `<p class="kicker">orchard stats</p><div class="rows">${[
        row('status', o.status || '—'),
        row('deployment', o.deployment || 'xmas-notes'),
        row('build', o.buildTag || '—'),
        row('memory', `${o.memoryMB ?? '—'} / ${o.memoryLimitMB ?? '—'} MB`),
        row('cpu', `${o.cpuPct ?? '—'}%`),
        row('postgres', `${o.dbSizeMB ?? '—'} MB`),
        row('db query', `${o.dbLatencyMs ?? '—'} ms`),
        row('uptime', fmtUptime(o.uptimeSeconds)),
      ].join('')}</div>`
    }
    return ''
  }

  function activeTab() {
    const id = (location.hash || '#home').slice(1)
    return TAB_IDS.includes(id) ? id : 'home'
  }

  function paint() {
    const id = activeTab()
    document.querySelectorAll('[data-tab]').forEach((a) => {
      const on = a.getAttribute('data-tab') === id
      a.classList.toggle('active', on)
      if (on) a.setAttribute('aria-current', 'page')
      else a.removeAttribute('aria-current')
    })
    if (viewHome && viewStat) {
      const isHome = id === 'home'
      const isCard = id === 'card'
      viewHome.classList.toggle('hidden', !isHome)
      if (viewCard) viewCard.classList.toggle('hidden', !isCard)
      viewStat.classList.toggle('hidden', isHome || isCard)
      if (isDataTab(id)) {
        viewStat.innerHTML = renderStat(id)
        hydrateCachetProfiles()
      }
    }
  }

  async function loadStats(force) {
    if (!viewStat) return
    if (loading) return
    if (stats && !force) {
      if (isDataTab(activeTab())) {
        viewStat.innerHTML = renderStat(activeTab())
        hydrateCachetProfiles()
      }
      return
    }
    loading = true
    if (isDataTab(activeTab()) && !stats) viewStat.innerHTML = '<p class="loading">loading…</p>'
    try {
      const res = await fetch('/api/public/stats', { cache: 'no-store' })
      if (!res.ok) throw new Error('http ' + res.status)
      stats = await res.json()
      if (isDataTab(activeTab())) {
        viewStat.innerHTML = renderStat(activeTab())
        hydrateCachetProfiles()
      }
    } catch (err) {
      if (isDataTab(activeTab())) viewStat.innerHTML = '<p class="loading">could not load stats right now.</p>'
    } finally {
      loading = false
    }
  }

  function showTab(id) {
    if (!TAB_IDS.includes(id)) return
    if (location.hash !== '#' + id) {
      location.hash = id
    }
    paint()
    if (isDataTab(id)) loadStats()
    window.scrollTo(0, 0)
  }
  document.addEventListener('click', (e) => {
    const a = e.target && e.target.closest ? e.target.closest('a[data-tab]') : null
    if (!a) return
    const id = a.getAttribute('data-tab')
    if (!id || !TAB_IDS.includes(id)) return
    e.preventDefault()
    showTab(id)
  })
  document.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('[data-lb-view]') : null
    if (!btn) return
    const view = btn.getAttribute('data-lb-view')
    if (view !== 'reviewers' && view !== 'senders') return
    leaderboardView = view
    try {
      localStorage.setItem('xmas-leaderboard-view', view)
    } catch (err) {}
    if (viewStat && activeTab() === 'leaderboard') {
      viewStat.innerHTML = renderStat('leaderboard')
      hydrateCachetProfiles()
    }
  })
  if (viewHome && viewStat) {
    paint()
    loadStats()
    window.addEventListener('hashchange', () => showTab(activeTab()))
    window.addEventListener('popstate', () => showTab(activeTab()))
    setInterval(() => loadStats(true), 60000)
  }

  // --- login page ---
  const startForm = document.getElementById('login-start-form')
  const verifyForm = document.getElementById('login-verify-form')
  const errBox = document.getElementById('login-error')
  if (startForm && verifyForm) {
    let identity = ''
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
      identity = document.getElementById('login-identity').value.trim()
      if (!identity) return
      const btn = document.getElementById('login-start-btn')
      btn.disabled = true
      btn.textContent = 'sending…'
      try {
        const res = await fetch('/api/auth/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ identity }),
        })
        if (!res.ok) throw new Error('http ' + res.status)
        startForm.classList.add('hidden')
        verifyForm.classList.remove('hidden')
        document.getElementById('login-code').focus()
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
      const code = document.getElementById('login-code').value.trim()
      if (!/^\d{6}$/.test(code)) return showError('enter the 6-digit code from Slack.')
      const btn = document.getElementById('login-verify-btn')
      btn.disabled = true
      btn.textContent = 'checking…'
      try {
        const res = await fetch('/api/auth/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ identity, code }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || !data.ok) throw new Error(data.error || 'that code did not work.')
        window.location.href = '/admin'
      } catch (err) {
        showError(err.message || 'that code did not work.')
        btn.disabled = false
        btn.textContent = 'sign in'
      }
    })
    document.getElementById('login-back-btn').addEventListener('click', () => {
      clearError()
      verifyForm.classList.add('hidden')
      startForm.classList.remove('hidden')
      document.getElementById('login-identity').focus()
    })
    const slackToggle = document.getElementById('login-slack-toggle')
    if (slackToggle) {
      slackToggle.addEventListener('click', () => {
        clearError()
        startForm.classList.remove('hidden')
        slackToggle.classList.add('hidden')
        document.getElementById('login-identity').focus()
      })
    }
  }
})()
