/**
 * DSH 语音输入 —— 通话模式
 *
 * 点一下进通话：麦克风一直开着，说的话在后台转成文字，不显示。
 * 听到「执行」「动手」这类确定话，才把攒下的内容一次性发出去。
 * 再点一下退出通话。
 */
(function () {
  'use strict'

  if (window.__dshVoiceInput) return
  window.__dshVoiceInput = true

  const ENDPOINT = '/dsh-voice-input/stt'
  const SAMPLE_RATE = 16000
  const TRIGGER = /(执行|动手|开始吧|开始干|就这么办|就这么定|照做|上吧|干吧|办了它|去办|开始执行|\bexecute\b|\bgo ahead\b|\bdo it\b|\brun it\b|\bsubmit\b)/i
  const MAX_BUFFER = 3000

  // 记下所有挂到页面上的监听与元素：脚本换新版本时要把旧的整段拆掉，不能留两份。
  const bound = []
  let painted = null

  function on(target, type, fn, opts) {
    target.addEventListener(type, fn, opts)
    bound.push([target, type, fn, opts])
  }

  /** 连续这么久没听见人声就自己退出通话。 */
  const IDLE_MS = 5 * 60 * 1000

  const state = {
    mode: 'idle', // idle | call
    stream: null,
    recorder: null,
    ctx: null,
    analyser: null,
    raf: 0,
    segments: 0,
    buffer: '',
    lastEditable: null,
    busy: false,
    hidden: false,
    lastVoiceAt: 0,
  }

  /* ---------- 样式 ---------- */

  const css = `
  .dvi-btn{width:28px;height:28px;flex:0 0 auto;border-radius:8px;
    border:1px solid rgba(127,127,127,.35);background:transparent;color:inherit;font-size:15px;
    display:inline-flex;align-items:center;justify-content:center;cursor:pointer;user-select:none;
    margin:0 4px;padding:0;line-height:1;transition:background .12s,border-color .12s}
  .dvi-btn:hover{background:rgba(127,127,127,.14)}
  .dvi-btn.call{background:#c0392b;border-color:#e74c3c;color:#fff}
  .dvi-btn.dvi-floating{position:fixed;right:22px;bottom:22px;width:46px;height:46px;border-radius:50%;
    border-color:rgba(255,255,255,.16);background:#1c1f26;color:#e8eaed;font-size:19px;
    box-shadow:0 6px 20px rgba(0,0,0,.35);z-index:2147483000;margin:0}
  .dvi-btn.dvi-floating:hover{transform:scale(1.05);background:#242833}
  .dvi-btn.dvi-floating.call{background:#c0392b;border-color:#e74c3c}
  .dvi-hint{position:fixed;right:22px;bottom:78px;max-width:280px;padding:7px 10px;border-radius:8px;
    background:rgba(20,22,28,.95);color:#dfe3e8;font:12px/1.5 system-ui,"Segoe UI",sans-serif;
    border:1px solid rgba(255,255,255,.12);z-index:2147483000;display:none}
  .dvi-hint.show{display:block}
  .dvi-dot{position:fixed;right:33px;bottom:33px;width:24px;height:24px;border-radius:50%;
    background:#e74c3c;z-index:2147482999;opacity:0;transition:opacity .2s;pointer-events:none}
  .dvi-dot.on{opacity:.5;animation:dviPulse 1.4s ease-in-out infinite}
  @keyframes dviPulse{0%,100%{transform:scale(.8)}50%{transform:scale(1.2)}}
  `

  function injectCss() {
    if (document.getElementById('dvi-style')) return
    const s = document.createElement('style')
    s.id = 'dvi-style'
    s.textContent = css
    document.head.appendChild(s)
  }

  /* ---------- 界面 ---------- */

  let btn, dot, hint, hintTimer, observer

  /** 找输入框那一行：优先挂在发送键左边，找不到就退到右下角浮着。 */
  function composerHost() {
    const card = document.querySelector('[data-composer-card]')
    if (!card) return null
    let send = card.querySelector('button[type="submit"]')
    if (!send) {
      const all = card.querySelectorAll('button')
      for (let i = all.length - 1; i >= 0; i--) {
        const b = all[i]
        const label = (b.getAttribute('aria-label') || b.title || b.textContent || '').trim()
        if (/(发送|send|提交|submit)/i.test(label)) { send = b; break }
      }
      if (!send && all.length) send = all[all.length - 1]
    }
    return { card, send }
  }

  /** 官方那个录音按钮：优先认 data-voice-activity，其次按文案认。 */
  function officialMic(card) {
    const scope = card || document
    const marked = scope.querySelector('[data-voice-activity]')
    if (marked) return marked
    const list = scope.querySelectorAll('button, [role="button"]')
    for (let i = 0; i < list.length; i++) {
      const b = list[i]
      const label = (b.getAttribute('aria-label') || b.title || '').trim()
      if (/(语音|录音|按住说话|voice|speech|mic)/i.test(label)) return b
    }
    return null
  }

  /** 官方录音按钮在不在，或者眼前这个点击是不是落在它身上。 */
  function officialMic(scope) {
    const s = scope || document
    const marked = s.querySelector('[data-voice-activity]')
    if (marked) return marked
    const list = s.querySelectorAll('button, [role="button"]')
    for (let i = 0; i < list.length; i++) {
      const b = list[i]
      const label = (b.getAttribute('aria-label') || b.title || '').trim()
      if (/(语音|录音|按住说话|voice|speech|mic)/i.test(label)) return b
    }
    return null
  }

  /** 通话中给官方按钮描一道红边；退出时把描边还回去。 */
  function paintOfficial() {
    const o = officialMic()
    if (painted && painted !== o) painted.style.boxShadow = ''
    if (!o) { painted = null; return }
    if (state.mode === 'call') {
      o.style.boxShadow = '0 0 0 2px #c0392b inset'
      painted = o
    } else {
      o.style.boxShadow = ''
      painted = null
    }
  }

  function toggleCall() {
    if (state.mode === 'call') stopCall()
    else startCall()
  }

  function mount() {
    if (!btn) return false
    const host = composerHost()

    // 有官方录音按钮就不添自己的按钮：这身本事挂到官方那个身上，界面只留一个。
    if (host && host.card) {
      const official = officialMic(host.card)
      if (official) {
        if (btn.style.display !== 'none') btn.style.display = 'none'
        btn.classList.remove('dvi-floating')
        paintOfficial()
        return true
      }
    }

    if (btn.style.display === 'none' && !state.hidden) btn.style.display = ''

    if (host && host.send && host.send.parentElement) {
      if (btn.parentElement !== host.send.parentElement) host.send.parentElement.insertBefore(btn, host.send)
      btn.classList.remove('dvi-floating')
      syncDot()
      return true
    }
    if (host && host.card) {
      if (btn.parentElement !== host.card) host.card.appendChild(btn)
      btn.classList.remove('dvi-floating')
      syncDot()
      return true
    }
    if (btn.parentElement !== document.body) document.body.appendChild(btn)
    btn.classList.add('dvi-floating')
    syncDot()
    return false
  }

  function buildUi() {
    injectCss()
    btn = document.createElement('div')
    btn.className = 'dvi-btn'
    btn.title = '点一下进通话 / 再点一下退出（Ctrl+Shift+9 收起）'
    btn.textContent = '🎙'
    on(btn, 'click', () => (state.mode === 'call' ? stopCall() : startCall()))
    on(btn, 'contextmenu', (e) => {
      e.preventDefault()
      btn.style.display = 'none'
      state.hidden = true
      flash('已隐藏，Ctrl+Shift+9 叫回来')
    })

    dot = document.createElement('div')
    dot.className = 'dvi-dot'
    document.body.appendChild(dot)

    hint = document.createElement('div')
    hint.className = 'dvi-hint'
    document.body.appendChild(hint)

    mount()

    // 输入框那一行会整块重建：按钮掉了就重挂，官方按钮被 React 重建出来就再藏一次
    if (window.MutationObserver) {
      let queued = false
      observer = new MutationObserver(() => {
        if (queued) return
        queued = true
        requestAnimationFrame(() => {
          queued = false
          if (!btn || btn.style.display === 'none') return
          mount()
        })
      })
      observer.observe(document.body, { childList: true, subtree: true })
    }
  }

  function syncDot() {
    if (!dot || !btn) return
    const on = state.mode === 'call' && btn.classList.contains('dvi-floating')
    dot.classList.toggle('on', !!on)
  }

  function flash(msg, ms) {
    if (!hint) return
    hint.textContent = msg
    hint.classList.add('show')
    clearTimeout(hintTimer)
    hintTimer = setTimeout(() => hint.classList.remove('show'), ms || 2600)
  }

  /* ---------- 录音 ---------- */

  function mimeType() {
    const list = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']
    for (const t of list) if (window.MediaRecorder && MediaRecorder.isTypeSupported(t)) return t
    return ''
  }

  async function startCall() {
    paintOfficial()
    state.lastVoiceAt = Date.now()
    if (state.mode === 'call') return
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
      state.stream = stream
      state.ctx = new (window.AudioContext || window.webkitAudioContext)()
      const src = state.ctx.createMediaStreamSource(stream)
      state.analyser = state.ctx.createAnalyser()
      state.analyser.fftSize = 1024
      state.analyser.smoothingTimeConstant = 0.2
      src.connect(state.analyser)

      state.mode = 'call'
      state.buffer = ''
      state.segments = 0
      btn.classList.add('call')
      btn.textContent = '■'
      syncDot()
      flash('通话中 v0.9.2。说完说「执行」或 execute 我才动手')
      listenLoop()
    } catch (err) {
      flash('麦克风打不开：' + (err && err.message ? err.message : err), 5000)
    }
  }

  function stopCall() {
    state.mode = 'idle'
    state.buffer = ''
    cancelAnimationFrame(state.raf)
    if (state.recorder && state.recorder.state !== 'inactive') {
      try { state.recorder.stop() } catch (e) { /* ignore */ }
    }
    state.recorder = null
    if (state.stream) state.stream.getTracks().forEach((t) => t.stop())
    state.stream = null
    if (state.ctx) { try { state.ctx.close() } catch (e) { /* ignore */ } }
    state.ctx = null
    if (btn) { btn.classList.remove('call'); btn.textContent = '🎙' }
    paintOfficial()
    syncDot()
  }

  function startSegment() {
    if (!state.stream) return
    const type = mimeType()
    const rec = type ? new MediaRecorder(state.stream, { mimeType: type }) : new MediaRecorder(state.stream)
    const chunks = []
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data) }
    rec.onstop = () => {
      const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' })
      if (blob.size > 1200) handleSegment(blob)
    }
    state.recorder = rec
    rec.start()
  }

  function endSegment() {
    const rec = state.recorder
    state.recorder = null
    if (rec && rec.state !== 'inactive') rec.stop()
  }

  /** 一直听：有声开始录，静下来 0.9 秒切一段。 */
  function listenLoop() {
    const buf = new Float32Array(state.analyser.fftSize)
    let speaking = false
    let quietSince = 0
    let segStart = 0
    let noise = 0
    let noiseSamples = 0

    const tick = () => {
      if (state.mode !== 'call') return
      state.raf = requestAnimationFrame(tick)

      if (Date.now() - state.lastVoiceAt > IDLE_MS) {
        stopCall()
        flash('五分钟没听见你说话，先退出通话了', 5000)
        return
      }

      state.analyser.getFloatTimeDomainData(buf)
      let sum = 0
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i]
      const rms = Math.sqrt(sum / buf.length)

      if (noiseSamples < 12) {
        noise = (noise * noiseSamples + rms) / (noiseSamples + 1)
        noiseSamples++
      }

      const threshold = Math.max(0.006, noise * 2.2)
      const now = performance.now()

      if (!speaking) {
        if (rms > threshold) {
          speaking = true
          quietSince = 0
          segStart = now
          startSegment()
        }
        return
      }

      if (rms > threshold) quietSince = 0
      else if (!quietSince) quietSince = now

      const tooLong = now - segStart > 20000
      const quietEnough = quietSince && now - quietSince > 900
      if (tooLong || quietEnough) {
        speaking = false
        quietSince = 0
        endSegment()
      }
    }

    state.raf = requestAnimationFrame(tick)
  }

  /* ---------- 转文字 ---------- */

  async function toWav(blob) {
    const raw = await blob.arrayBuffer()
    const ctx = state.ctx && state.ctx.state !== 'closed'
      ? state.ctx
      : new (window.AudioContext || window.webkitAudioContext)()
    const decoded = await ctx.decodeAudioData(raw)
    const frames = Math.max(1, Math.ceil(decoded.duration * SAMPLE_RATE))
    const off = new OfflineAudioContext(1, frames, SAMPLE_RATE)
    const src = off.createBufferSource()
    src.buffer = decoded
    src.connect(off.destination)
    src.start()
    const rendered = await off.startRendering()
    if (ctx !== state.ctx) { try { ctx.close() } catch (e) { /* ignore */ } }
    return encodeWav(rendered.getChannelData(0), SAMPLE_RATE)
  }

  function encodeWav(samples, rate) {
    const buf = new ArrayBuffer(44 + samples.length * 2)
    const view = new DataView(buf)
    const put = (off, str) => { for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i)) }
    put(0, 'RIFF')
    view.setUint32(4, 36 + samples.length * 2, true)
    put(8, 'WAVE')
    put(12, 'fmt ')
    view.setUint32(16, 16, true)
    view.setUint16(20, 1, true)
    view.setUint16(22, 1, true)
    view.setUint32(24, rate, true)
    view.setUint32(28, rate * 2, true)
    view.setUint16(32, 2, true)
    view.setUint16(34, 16, true)
    put(36, 'data')
    view.setUint32(40, samples.length * 2, true)
    let off = 44
    for (let i = 0; i < samples.length; i++, off += 2) {
      const s = Math.max(-1, Math.min(1, samples[i]))
      view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true)
    }
    return new Uint8Array(buf)
  }

  /** 每认出一段话，交给外面（本地扩展自己决定要不要存）。 */
  const segmentHooks = []
  function emitSegment(blob, text, exec) {
    for (let i = 0; i < segmentHooks.length; i++) {
      try { segmentHooks[i](blob, text, exec) } catch (e) {}
    }
    try { window.__DVI__ && typeof window.__DVI__.onSegment === 'function' && window.__DVI__.onSegment(blob, text, exec) } catch (e) {}
  }

  async function handleSegment(blob) {
    if (state.busy) return
    state.busy = true
    try {
      const wav = await toWav(blob)
      const res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: wav,
      })
      if (!res.ok) {
        const t = await res.text().catch(() => '')
        throw new Error('HTTP ' + res.status + ' ' + t.slice(0, 120))
      }
      const data = await res.json()
      const text = String(data.text || '').trim()
      // 只留真说出话的段：认不出字的就是环境噪音，不落盘。
      if (text.length < 2) return
      // 认出字才算"有人说话"，静默计时要看这个，不是看有没有声音
      state.lastVoiceAt = Date.now()
      const exec = TRIGGER.test(state.buffer + ' ' + text)
      emitSegment(blob, text, exec)
      state.segments++
      state.buffer = (state.buffer + ' ' + text).trim().slice(-MAX_BUFFER)
      maybeCommit()
    } catch (err) {
      flash('转写失败：' + (err && err.message ? err.message : err), 4000)
    } finally {
      state.busy = false
    }
  }

  function maybeCommit() {
    if (!TRIGGER.test(state.buffer)) return
    const text = state.buffer.trim()
    state.buffer = ''
    submit(text)
  }

  /* ---------- 发出去 ---------- */

  function editableNow() {
    const el = state.lastEditable
    if (el && el.isConnected && (el.tagName === 'TEXTAREA' || el.isContentEditable)) return el
    const list = document.querySelectorAll('textarea, [contenteditable="true"]')
    for (let i = list.length - 1; i >= 0; i--) {
      const node = list[i]
      if (node.offsetParent !== null) return node
    }
    return null
  }

  function setNativeValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
    setter.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }

  function draftText(el) {
    if (!el) return ''
    return el.isContentEditable ? (el.textContent || '').trim() : (el.value || '').trim()
  }

  /** 输入框那一行里真正的发送键：先 type=submit，再按文案/aria-label 找，找不到就 null。 */
  function sendButton() {
    const scope = document.querySelector('[data-composer-card]') || document
    const ok = (b) => b && !b.disabled && b.getAttribute('aria-disabled') !== 'true' && b.offsetParent !== null
    const submit = scope.querySelector('button[type="submit"]')
    if (ok(submit)) return submit
    const all = scope.querySelectorAll('button')
    for (let i = all.length - 1; i >= 0; i--) {
      const b = all[i]
      const label = (b.getAttribute('aria-label') || b.title || b.textContent || '').trim()
      if (ok(b) && /^(发送|send|提交|submit)$/i.test(label)) return b
    }
    return null
  }

  function pressEnter(el) {
    const opts = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
      composed: true,
    }
    el.focus()
    el.dispatchEvent(new KeyboardEvent('keydown', opts))
    el.dispatchEvent(new KeyboardEvent('keypress', opts))
    el.dispatchEvent(new KeyboardEvent('keyup', opts))
  }

  /**
   * 填字并试着发出去。
   * 草稿是先写进 React store 的，下一帧才见于提交逻辑里，所以不能「填完立刻回车」，
   * 要等它落定，再交替试「点发送键」和「回车」，直到输入框清空。
   */
  async function submit(text) {
    const el = editableNow()
    if (!el) {
      try { await navigator.clipboard.writeText(text) } catch (err) {}
      flash('找不到输入框，已复制到剪贴板')
      return
    }

    el.focus()
    if (el.isContentEditable) {
      document.execCommand('selectAll', false, null)
      document.execCommand('insertText', false, text)
    } else {
      setNativeValue(el, text)
    }

    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 130))
      if (!el.isConnected) return
      if (draftText(el) === '') return
      const b = sendButton()
      if (b) b.click()
      else pressEnter(el)
    }

    flash('话已经填进输入框，但没替我发出去，你按一下回车')
  }

  /* ---------- 记光标、快捷键 ---------- */

  on(document, 'focusin', (e) => {
    const el = e.target
    if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable)) state.lastEditable = el
  }, true)

  function onOfficialTarget(target) {
    const o = officialMic()
    if (!o || !target) return false
    return o === target || (typeof o.contains === 'function' && o.contains(target))
  }

  // 官方录音按钮被按：只走我们这一套，官方自己那套（单次录音）整段吃掉。
  const swallow = (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation()
  }
  on(document, 'pointerdown', (e) => {
    if (!onOfficialTarget(e.target)) return
    swallow(e)
    toggleCall()
  }, true)
  on(document, 'click', (e) => {
    if (onOfficialTarget(e.target)) swallow(e)
  }, true)

  on(document, 'keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && e.key === '9') {
      e.preventDefault()
      if (!btn) return
      // 有官方按钮时不显示自己的按钮，这个快捷键就没意义
      if (officialMic()) return
      state.hidden = false
      btn.style.display = btn.style.display === 'none' ? 'flex' : 'none'
    }
    if (e.key === 'Escape' && state.mode === 'call') stopCall()
  }, true)

  /** 把这一份插件从页面上整个拆掉：监听、元素、样式、观察器都收干净。 */
  function dispose() {
    try { if (state.mode === 'call') stopCall() } catch (e) {}
    if (painted) { try { painted.style.boxShadow = '' } catch (e) {} painted = null }
    for (const item of bound.splice(0)) {
      try { item[0].removeEventListener(item[1], item[2], item[3]) } catch (e) {}
    }
    if (observer) { try { observer.disconnect() } catch (e) {} observer = null }
    clearTimeout(hintTimer)
    const styleEl = document.getElementById('dvi-style')
    if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl)
    for (const el of [btn, dot, hint]) if (el && el.parentNode) el.parentNode.removeChild(el)
    btn = dot = hint = null
    state.hidden = false
    if (window.__DVI_DISPOSE__ === dispose) {
      try { delete window.__DVI_DISPOSE__ } catch (e) { window.__DVI_DISPOSE__ = null }
    }
  }

  window.__DVI_DISPOSE__ = dispose

  /* ---------- 自己换自己 ---------- */

  // 每 30 秒问一次宿主：现在跑的是哪一版。不一样就把自己拆掉、把新代码跑起来，
  // 不用再让人按 Ctrl+R。
  const MY_VERSION = window.__DVI_VER__ || ''
  let swapping = false

  async function selfUpdate() {
    if (!MY_VERSION || swapping) return
    try {
      const r = await fetch('/dsh-voice-input/version', { cache: 'no-store' })
      if (!r.ok) return
      const info = await r.json()
      if (!info || !info.version || info.version === MY_VERSION) return
      const src = await (await fetch('/dsh-voice-input/client.js', { cache: 'no-store' })).text()
      if (!src || src.length < 2000) return
      swapping = true
      window.__DVI_VER__ = info.version
      const wasCalling = state.mode === 'call'
      dispose()
      try {
        new Function(src)()
        if (wasCalling) {
          const fresh = document.querySelector('.dvi-btn')
          if (fresh) fresh.click()
        }
      } catch (err) {
        console.warn('[dsh-voice-input] 换新版本失败：' + ((err && err.message) || err))
      }
    } catch (e) {
      /* 没网、路由没起来都无所谓，下一轮再说 */
    } finally {
      swapping = false
    }
  }

  setTimeout(selfUpdate, 8000)
  setInterval(selfUpdate, 30000)

  if (document.readyState === 'loading') on(document, 'DOMContentLoaded', buildUi)
  else buildUi()

  // 给页面上的本地扩展留个挂点：每认出一段话会回调一次 (blob, text, exec)。
  try {
    window.__DVI__ = {
      onSegment: function (fn) {
        if (typeof fn === 'function') segmentHooks.push(fn)
      },
      version: VERSION,
    }
  } catch (e) {}
})()
