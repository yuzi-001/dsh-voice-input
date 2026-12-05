import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_FILE = path.join(PACKAGE_ROOT, 'client', 'voice-input.js')

// 默认不连任何外部转写服务：只用 DSH 自带的 speechToText（本机 SenseVoice）。
// 真要接别的服务，显式设 DSH_VOICE_INPUT_URL=http://127.0.0.1:8770 才走。
const STT_BASE = String(process.env.DSH_VOICE_INPUT_URL || '').replace(/\/+$/, '')

const ROUTE_STT = '/dsh-voice-input/stt'
const ROUTE_CLIENT = '/dsh-voice-input/client.js'
const ROUTE_HEALTH = '/dsh-voice-input/health'
const ROUTE_VERSION = '/dsh-voice-input/version'


let cachedClient = null
let cachedMtime = 0

// 每次请求都看一眼文件的修改时间：改了前台脚本，刷一下网页就生效，不用重启 DSH。
function clientSource() {
  try {
    const st = fs.statSync(CLIENT_FILE)
    if (cachedClient == null || st.mtimeMs !== cachedMtime) {
      cachedClient = fs.readFileSync(CLIENT_FILE, 'utf8')
      cachedMtime = st.mtimeMs
    }
  } catch (err) {
    if (cachedClient == null) cachedClient = '/* dsh-voice-input: 客户端脚本没读到 */'
    try {
      console.warn('[dsh-voice-input] 读不到客户端脚本：' + String((err && err.message) || err))
    } catch (e2) {}
  }
  return cachedClient
}

function versionTag() {
  let v = '0'
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'))
    if (pkg && pkg.version) v = String(pkg.version)
  } catch (err) {}
  try {
    v += '-' + Math.round(fs.statSync(CLIENT_FILE).mtimeMs)
  } catch (err) {
    v += '-0'
  }
  return v
}

function json(res, code, payload) {
  try {
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(payload))
  } catch (err) {}
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('录音太大（上限 ' + Math.round(limit / 1024 / 1024) + 'MB）'))
        try { req.destroy() } catch (err) {}
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function pickText(result) {
  if (!result) return ''
  if (typeof result === 'string') return result
  if (typeof result.text === 'string') return result.text
  if (typeof result.transcript === 'string') return result.transcript
  if (Array.isArray(result.segments)) {
    return result.segments.map((s) => (s && (s.text || s.content)) || '').join('')
  }
  return ''
}

/* ---------- 把说的话录下来，存到独立文件夹 ---------- */

function two(n) {
  return String(n).padStart(2, '0')
}

// 识别语言：默认钉死中文。不传的话宿主用 auto，长段常被认成别的语言，出来一串乱字。
// auto / zh / en / yue / ja / ko —— sensevoice 支持的几种。默认 auto：说什么认什么。
function langOf(req) {
  try {
    const u = String((req && req.url) || '')
    const m = u.match(/[?&]lang=([a-z]{2,4})\b/)
    return m ? m[1] : ''
  } catch (err) {
    return ''
  }
}

const STT_LANGUAGE = process.env.DSH_VOICE_LANG || 'auto'

// 优先用宿主自带的 speechToText 服务（本机 SenseVoice，不联网）。
async function transcribeHost(ctx, audio, req) {
  const svc = ctx && ctx.speechToText
  if (!svc || typeof svc.resolve !== 'function' || typeof svc.transcribe !== 'function') return null
  const lang = langOf(req) || STT_LANGUAGE
  const spec = svc.resolve({ audio, language: lang })
  const controller = new AbortController()
  const result = await svc.transcribe(spec, controller.signal)
  return { text: pickText(result), provider: 'host' }
}

async function transcribeHttp(audio, contentType) {
  if (!STT_BASE) throw new Error('没配外部识别服务')
  const upstream = await fetch(STT_BASE + '/api/stt', {
    method: 'POST',
    headers: { 'content-type': contentType || 'application/octet-stream' },
    body: audio,
  })
  const body = await upstream.json()
  return { text: pickText(body), provider: 'http', status: upstream.status }
}

function makeSttHandler(getCtx) {
  return async function handleStt(req, res) {
    let audio
    try {
      audio = await readBody(req, 25 * 1024 * 1024)
    } catch (err) {
      json(res, 400, { ok: false, error: String((err && err.message) || err) })
      return
    }
    if (!audio || audio.length < 1024) {
      json(res, 400, { ok: false, error: '没收到音频' })
      return
    }

    const ctx = getCtx()

    try {
      const hosted = await transcribeHost(ctx, audio, req)
      if (hosted) {
        json(res, 200, { ok: true, text: hosted.text, provider: hosted.provider })
        return
      }
    } catch (err) {
      const hostErr = String((err && err.message) || err)
      try {
        console.warn('[dsh-voice-input] 宿主识别失败：' + hostErr)
      } catch (e2) {}
      try {
        const fallback = await transcribeHttp(audio, req.headers['content-type'])
        json(res, 200, { ok: true, text: fallback.text, provider: fallback.provider })
        return
      } catch (err2) {
        json(res, 502, {
          ok: false,
          error:
            '识别失败。' +
            (STT_BASE
              ? '宿主这边：' + hostErr + '；外部服务（' + STT_BASE + '）：' + String((err2 && err2.message) || err2)
              : '宿主识别器报错：' + hostErr),
          hostError: hostErr,
        })
        return
      }
    }

    try {
      const fallback = await transcribeHttp(audio, req.headers['content-type'])
      json(res, 200, { ok: true, text: fallback.text, provider: fallback.provider })
    } catch (err) {
      json(res, 502, {
        ok: false,
        error:
          '没有可用的识别器：宿主没挂 speechToText' +
          (STT_BASE ? '，外部服务（' + STT_BASE + '）也连不上' : '') + '。' +
          String((err && err.message) || err),
      })
    }
  }
}

function handleClient(req, res) {
  try {
    res.writeHead(200, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(clientSource())
  } catch (err) {}
}

// 页面里先只放一行版本号 + 一个 script 标签；轮到新版本了由脚本自己把自己换掉。
function versionPrefix() {
  return '<script>window.__DVI_VER__=' + JSON.stringify(versionTag()) + ';</script>'
}

function injectIntoHtml(html) {
  if (typeof html !== 'string') return html
  if (html.indexOf('__DVI_VER__') !== -1) return html
  const extra = overlay && typeof overlay.extraTags === 'function' ? String(overlay.extraTags() || '') : ''
  const tag = versionPrefix() + '<script id="dvi-script" src="' + ROUTE_CLIENT + '"></script>' + extra
  const at = html.lastIndexOf('</body>')
  if (at === -1) return html + tag
  return html.slice(0, at) + tag + html.slice(at)
}

// 本地私有扩展（lib/local.js）。仓库里没有这个文件，装上就只是普通插件。
let overlay = null
try {
  const url = new URL('./local.js', import.meta.url).href
  overlay = (await import(url)).default || null
} catch (err) {
  overlay = null
}

export default {
  name: 'dsh-voice-input',
  inject: ['webServer'],

  apply(ctx) {
    const disposers = []
    let live = ctx

    const route = (pathname, handler) => {
      try {
        const off = ctx.webServer.register({ kind: 'exact', path: pathname, handler })
        if (typeof off === 'function') disposers.push(off)
      } catch (err) {
        try {
          console.warn('[dsh-voice-input] 注册路由失败 ' + pathname + '：' + String((err && err.message) || err))
        } catch (e2) {}
      }
    }

    route(ROUTE_STT, makeSttHandler(() => live))
    route(ROUTE_CLIENT, handleClient)
    route(ROUTE_VERSION, async (req, res) => {
      json(res, 200, { version: versionTag() })
    })
    route(ROUTE_HEALTH, async (req, res) => {
      const svc = live && live.speechToText
      json(res, 200, {
        ok: true,
        host: !!(svc && typeof svc.transcribe === 'function'),
        external: STT_BASE,
      })
    })

    if (overlay && typeof overlay.setup === 'function') {
      try {
        overlay.setup({ route, json })
      } catch (err) {
        try { console.warn('[dsh-voice-input] 本地扩展没装上：' + String((err && err.message) || err)) } catch (e2) {}
      }
    }

    // speechToText 由另一个 bundle 插入，可能比我们晚到；等它出现再换引用。
    try {
      if (typeof ctx.inject === 'function') {
        ctx.inject(['speechToText'], (child) => {
          live = child
        })
      }
    } catch (err) {
      try { console.warn('[dsh-voice-input] 等 speechToText 失败：' + String((err && err.message) || err)) } catch (e2) {}
    }

    // 0.3.0 试过用客户端模块挂到输入框，结果整个界面起不来，退回注入方式。
    // 那条路的代码在 git 的 0.3.0 里。设 DSH_VOICE_INPUT_LEGACY=0 可关掉注入。
    if (process.env.DSH_VOICE_INPUT_LEGACY !== '0') {
      try {
        if (typeof ctx.webServer.tapIndex === 'function') {
          const off = ctx.webServer.tapIndex(injectIntoHtml)
          if (typeof off === 'function') disposers.push(off)
        }
      } catch (err) {
        try { console.warn('[dsh-voice-input] tapIndex 注入失败：' + String((err && err.message) || err)) } catch (e2) {}
      }

      try {
        const root = ctx.root || ctx
        if (root && typeof root.on === 'function') {
          const off = root.on('webserver/index-inject', (table) => {
            try {
              if (!Array.isArray(table)) return
              const already = table.some((row) => row && typeof row.text === 'string' && row.text.indexOf('__DVI_VER__') !== -1)
              if (already) return
              // 桌面端这里放的是要执行的 JS 源码，不能塞 <script> 标签，得用 createElement 拉。
              const extra = overlay
                ? "(function(){if(document.getElementById('dvi-local'))return;var s=document.createElement('script');s.id='dvi-local';s.src='/dsh-voice-input/local.js';document.body.appendChild(s)})();"
                : ''
              table.push({ kind: 'script', placement: 'body', text: 'window.__DVI_VER__=' + JSON.stringify(versionTag()) + ';\n' + clientSource() + '\n' + extra })
            } catch (err) {}
          })
          if (typeof off === 'function') disposers.push(off)
        }
      } catch (err) {
        try { console.warn('[dsh-voice-input] index-inject 订阅失败：' + String((err && err.message) || err)) } catch (e2) {}
      }
    }

    ctx.effect(() => () => {
      for (const d of disposers) {
        try { d() } catch (err) {}
      }
    })
  },
}
