// Public homepage stats + login page interactions.
(function () {
  const root = document.documentElement
  const saved = localStorage.getItem('xmas-theme')
  if (saved === 'light' || saved === 'dark') root.dataset.theme = saved
  const toggle = document.getElementById('theme-toggle')
  const icon = document.getElementById('theme-icon')
  function darkNow() {
    const theme = root.dataset.theme
    if (theme === 'dark') return true
    if (theme === 'light') return false
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  }
  function paintIcon() {
    if (icon) icon.textContent = darkNow() ? '☀' : '☾'
  }
  paintIcon()
  if (toggle) {
    toggle.addEventListener('click', () => {
      const next = darkNow() ? 'light' : 'dark'
      root.dataset.theme = next
      localStorage.setItem('xmas-theme', next)
      paintIcon()
    })
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  }
  function num(n) {
    return new Intl.NumberFormat('en-GB').format(Number(n || 0))
  }
  function fmtDay(iso) {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return '—'
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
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

  // --- homepage stats ---
  const hasStats = document.getElementById('m-total')
  if (hasStats) {
    const set = (id, v) => {
      const el = document.getElementById(id)
      if (el) el.textContent = v
    }
    function renderStats(data) {
      set('m-total', num(data.total))
      set('m-approved', num(data.approved))
      set('m-delivered', num(data.delivered))
      set('m-recipients', num(data.recipients))
      set('m-people-sub', num(data.senders) + ' senders · ' + num(data.recipients) + ' recipients')
      const phase = data.schedule && data.schedule.phase
      const row = document.getElementById('phase-row')
      const phaseText = document.getElementById('phase-text')
      const close = data.schedule && data.schedule.submissionsClose
      if (phaseText) {
        if (phase === 'paused') phaseText.textContent = 'Submissions are paused for a moment.'
        else if (phase === 'upcoming') phaseText.textContent = 'Submissions open ' + fmtDateTime(data.schedule.submissionsOpen)
        else if (phase === 'closed') phaseText.textContent = 'Submissions are closed — notes are being checked and delivered.'
        else phaseText.textContent = 'Submissions are open' + (close ? ' until ' + fmtDateTime(close) : '') + '.'
      }
      if (row) {
        const dot = row.querySelector('.dot')
        if (dot) dot.className = 'dot ' + (phase === 'closed' || phase === 'paused' ? 'dot-off' : 'dot-live')
      }
      const daily = data.daily || []
      const max = Math.max(1, ...daily.map((d) => d.n))
      const chart = document.getElementById('daily-chart')
      if (chart) {
        chart.innerHTML = daily
          .map((d) => {
            const pct = Math.max(3, Math.round((d.n / max) * 100))
            const date = new Date(d.day + 'T00:00:00Z')
            const label = date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
            return `<div class="bar-col" title="${esc(label)}: ${d.n} notes"><span class="bar-count">${d.n || ''}</span><div class="bar-track"><div class="bar" style="height:${pct}%"></div></div><span class="bar-label">${esc(label)}</span></div>`
          })
          .join('')
      }
      if (data.schedule) {
        set('tl-open', fmtDateTime(data.schedule.submissionsOpen))
        set('tl-close', fmtDateTime(data.schedule.submissionsClose))
        set('tl-review', fmtDateTime(data.schedule.reviewClose))
      }
      set('stats-updated', 'Updated ' + fmtDateTime(data.generatedAt))
      if (data.orchard) {
        const o = data.orchard
        set('orchard-status', o.status)
        set('orchard-build', o.buildTag + ' · ' + o.node)
        set('or-mem', o.memoryMB + ' / ' + o.memoryLimitMB + ' MB')
        set('or-mem-sub', o.memoryPct + '% of limit')
        set('or-cpu', o.cpuPct + '%')
        set('or-db', o.dbSizeMB + ' MB')
        set('or-db-sub', o.dbLatencyMs + ' ms query')
        set('or-uptime', fmtUptime(o.uptimeSeconds))
        set('or-pod', o.pod)
      }
    }
    async function load() {
      try {
        const res = await fetch('/api/public/stats', { cache: 'no-store' })
        if (!res.ok) throw new Error('http ' + res.status)
        renderStats(await res.json())
      } catch (err) {
        set('phase-text', 'Stats are having a nap. Try refreshing in a moment.')
      }
    }
    load()
    setInterval(load, 60000)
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
      btn.textContent = 'Sending…'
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
        showError('Could not send a code just now. Try again in a moment.')
      } finally {
        btn.disabled = false
        btn.textContent = 'Send code in Slack'
      }
    })
    verifyForm.addEventListener('submit', async (e) => {
      e.preventDefault()
      clearError()
      const code = document.getElementById('login-code').value.trim()
      if (!/^\d{6}$/.test(code)) return showError('Enter the 6-digit code from Slack.')
      const btn = document.getElementById('login-verify-btn')
      btn.disabled = true
      btn.textContent = 'Checking…'
      try {
        const res = await fetch('/api/auth/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ identity, code }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || !data.ok) throw new Error(data.error || 'That code did not work.')
        window.location.href = '/admin'
      } catch (err) {
        showError(err.message || 'That code did not work.')
        btn.disabled = false
        btn.textContent = 'Sign in'
      }
    })
    document.getElementById('login-back-btn').addEventListener('click', () => {
      clearError()
      verifyForm.classList.add('hidden')
      startForm.classList.remove('hidden')
      document.getElementById('login-identity').focus()
    })
  }
})()
