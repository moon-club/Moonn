import axios from 'axios'
import yts from 'yt-search'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawn } from 'child_process'
import { pipeline } from 'stream/promises'

const BASE = () => String(global.APIs?.evogb?.url || 'https://api.evogb.org').replace(/\/$/, '')
const KEY = () => global.APIs?.evogb?.key || 'Apex-Predator2010'
const QUALITIES = ['144p', '240p', '360p', '480p', '720p', '1080p']
const DEFAULT_QUALITY = '480p'
const MAX_SECONDS = 2 * 60 * 60
const DOC_AFTER_SECONDS = 30 * 60
const MAX_BYTES = 1024 * 1024 * 1024
const API_TIMEOUT = 45000
const SEARCH_TIMEOUT = 9000
const INFO_GRACE = 4000
const DL_TIMEOUT = 25 * 60 * 1000
const COPY_TIMEOUT = 10 * 60 * 1000
const ENCODE_TIMEOUT = 15 * 60 * 1000
const HEDGE_MS = 8000
const CNV_DELAY = 3000
const MAX_ACTIVE = 3
const COOLDOWN_MS = 15 * 1000
const CACHE_DIR = path.join(process.cwd(), 'tmp', 'mp4-cache')
const CACHE_TTL = 15 * 60 * 1000
const CACHE_MAX_BYTES = 1024 * 1024 * 1024
const CACHE_MAX_FILE = 60 * 1024 * 1024
const SWEEP_EVERY = 60 * 1000
const DOC_CMDS = new Set(['mp4doc', 'ytvdoc', 'videodoc'])
const CNV = 'https://cnv.cx/v2'
const FRAME = 'https://frame.y2meta-uk.com'
const UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36'
const CNV_HEADERS = { 'user-agent': UA, referer: `${FRAME}/`, origin: FRAME }

const tmpDir = './tmp'
if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true })

const fsp = fs.promises
const cooldowns = new Map()
let active = 0
let lastSweep = 0

const isYT = (t) => /(?:youtube\.com|youtu\.be)[/]/i.test(t)

const userError = (m, raw = false) => Object.assign(new Error(m), { user: true, raw })

const rm = (f) => {
  try { if (f && fs.existsSync(f)) fs.unlinkSync(f) } catch {}
}

const withTimeout = (p, ms) => {
  let t
  const timeout = new Promise((r) => { t = setTimeout(() => r(null), ms) })
  return Promise.race([p, timeout]).finally(() => clearTimeout(t))
}

const track = (promise) => {
  const box = { promise, value: null }
  promise.then((v) => { box.value = v }, () => {})
  return box
}

const toSeconds = (d) => {
  if (d === undefined || d === null || d === '') return 0
  if (typeof d === 'number') return d
  const s = String(d).trim()
  if (/^\d+$/.test(s)) return Number(s)
  const p = s.split(':').map(Number)
  if (p.some(isNaN)) return 0
  return p.reduce((a, v) => a * 60 + v, 0)
}

const fmtTime = (sec = 0) => {
  const s = Math.floor(Number(sec) || 0)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`
}

const watchUrl = (id) => `https://www.youtube.com/watch?v=${id}`
const thumbUrl = (id) => `https://i.ytimg.com/vi/${id}/hqdefault.jpg`
const validId = (id) => /^[A-Za-z0-9_-]{11}$/.test(String(id))

const extractVideoId = (input) => {
  const m = String(input).match(/(?:youtu\.be[/]|youtube\.com[/](?:watch\?(?:[^\s]*&)?v=|embed[/]|shorts[/]|live[/]|v[/]))([A-Za-z0-9_-]{11})/i)
  return m ? m[1] : null
}

const extractQuality = (parts) => {
  const last = String(parts[parts.length - 1] || '').toLowerCase()
  const m = last.match(/^(\d{3,4})p?$/)
  if (parts.length > 1 && m && QUALITIES.includes(`${m[1]}p`)) {
    parts.pop()
    return `${m[1]}p`
  }
  return DEFAULT_QUALITY
}

const ladder = (quality) => {
  const idx = QUALITIES.indexOf(quality)
  const order = [quality]
  for (const q of ['480p', '360p']) {
    if (QUALITIES.indexOf(q) < idx) order.push(q)
  }
  return order
}

const head = (t) => `♫₊˚｡･:*:･ﾟ★ ${t} ★ﾟ･:*:･｡˚₊♬`
const row = (sym, label, value) => `${sym}⋆˚₊‧✧ ${label} ⟢ \`${value}\``

const errorBox = (text) => `${head('𝗘𝗥𝗥𝗢𝗥')}\n\n✦⋆˚₊‧ ${text}`

const tooLong = (secs, title) => userError(
  `${head('𝗟𝗜𝗠𝗜𝗧𝗘')}\n\n` +
  (title ? `♬˚₊‧⋆｡˚ *${title}* ˚｡⋆‧₊˚♬\n` : '') +
  `✦⋆˚₊‧ Supera el límite de duración\n\n` +
  `${row('ⴵ', 'ᴅᴜʀᴀ', fmtTime(secs))}\n` +
  `${row('❖', 'ʟíᴍɪᴛᴇ', fmtTime(MAX_SECONDS))}\n\n` +
  `> ✧ _Prueba con un video más corto._`,
  true
)

function onCooldown(userId) {
  const now = Date.now()
  if (cooldowns.size > 500) {
    for (const [k, t] of cooldowns) {
      if (now - t >= COOLDOWN_MS) cooldowns.delete(k)
    }
  }
  const left = COOLDOWN_MS - (now - (cooldowns.get(userId) || 0))
  if (left > 0) return Math.ceil(left / 1000)
  cooldowns.set(userId, now)
  return 0
}

const cacheFile = (id, q) => path.join(CACHE_DIR, `${id}_${q}.mp4`)

async function readCache(id, q) {
  if (!validId(id)) return null
  const file = cacheFile(id, q)
  try {
    const st = await fsp.stat(file)
    if (Date.now() - st.mtimeMs > CACHE_TTL) {
      fsp.rm(file, { force: true }).catch(() => {})
      return null
    }
    return file
  } catch {
    return null
  }
}

async function writeCache(id, q, file) {
  if (!validId(id)) return
  try {
    const st = await fsp.stat(file)
    if (!st.size || st.size > CACHE_MAX_FILE) return
    await fsp.mkdir(CACHE_DIR, { recursive: true })
    await fsp.copyFile(file, cacheFile(id, q))
  } catch {}
}

async function sweepCache() {
  try {
    const names = await fsp.readdir(CACHE_DIR)
    const now = Date.now()
    const files = []
    for (const n of names) {
      const f = path.join(CACHE_DIR, n)
      const st = await fsp.stat(f).catch(() => null)
      if (!st?.isFile()) continue
      if (now - st.mtimeMs > CACHE_TTL) {
        await fsp.rm(f, { force: true })
        continue
      }
      files.push({ f, size: st.size, t: st.mtimeMs })
    }
    let total = files.reduce((a, x) => a + x.size, 0)
    files.sort((a, b) => a.t - b.t)
    for (const x of files) {
      if (total <= CACHE_MAX_BYTES) break
      await fsp.rm(x.f, { force: true })
      total -= x.size
    }
  } catch {}
}

function sweepSoon() {
  const now = Date.now()
  if (now - lastSweep < SWEEP_EVERY) return
  lastSweep = now
  sweepCache()
}

async function callApi(route, params) {
  try {
    const res = await axios.get(`${BASE()}${route}`, {
      params: { ...params, key: KEY() },
      timeout: API_TIMEOUT,
      headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' }
    })
    const d = res.data?.data || res.data?.result || null
    if (!d) return null
    const dl = d.dl || d.download || d.download_url || d.url || d.video
    if (!dl || typeof dl !== 'string') return null
    return {
      dl,
      title: d.title || d.name || null,
      quality: d.quality || d.calidad || params.quality,
      seconds: toSeconds(d.seconds ?? d.duration ?? d.timestamp ?? d.lengthSeconds),
      headers: null
    }
  } catch {
    return null
  }
}

async function callCnv(videoId, height) {
  try {
    const k = await axios.get(`${CNV}/sanity/key`, { params: { id: videoId }, timeout: 10000, headers: CNV_HEADERS })
    const key = k.data?.key
    if (!key) return null
    const body = new URLSearchParams({
      link: `https://youtu.be/${videoId}`,
      format: 'mp4',
      audioBitrate: '128',
      videoQuality: String(height),
      filenameStyle: 'pretty',
      vCodec: 'h264'
    }).toString()
    const res = await axios.post(`${CNV}/converter`, body, {
      timeout: 25000,
      headers: { ...CNV_HEADERS, 'content-type': 'application/x-www-form-urlencoded', accept: '*/*', key }
    })
    const dl = res.data?.url
    if (typeof dl !== 'string' || !/^https?:/i.test(dl)) return null
    return { dl, title: null, quality: `${height}p`, seconds: 0, headers: CNV_HEADERS }
  } catch {
    return null
  }
}

function race(tasks) {
  return new Promise((resolve) => {
    const pending = tasks.slice()
    const timers = []
    let running = 0
    let over = false
    const end = (v) => {
      if (over) return
      over = true
      timers.forEach(clearTimeout)
      resolve(v)
    }
    const settle = (v) => {
      running--
      if (over) return
      if (v) return end(v)
      if (running > 0) return
      if (pending.length) launch(pending[0])
      else end(null)
    }
    const launch = (t) => {
      const i = pending.indexOf(t)
      if (i < 0 || over) return
      pending.splice(i, 1)
      running++
      t.run().then(settle, () => settle(null))
    }
    for (const t of tasks) {
      if (t.delay > 0) timers.push(setTimeout(() => launch(t), t.delay))
      else launch(t)
    }
  })
}

function tasksFor(input, videoId, infoBox, quality) {
  const height = parseInt(quality, 10)
  const direct = (u) => callApi('/dl/ytmp4', { url: u, quality })
  const search = (s) => callApi('/dl/youtubeplay', { query: s, q: s, type: 'video', quality })
  const priv = (s) => callApi('/dl/youtubeplay-private', { query: s, q: s, type: 'video', quality })
  if (videoId) {
    const u = watchUrl(videoId)
    return [
      { name: 'private', delay: 0, run: () => priv(u) },
      { name: 'ytmp4', delay: 0, run: () => direct(u) },
      { name: 'cnv', delay: CNV_DELAY, run: () => callCnv(videoId, height) },
      { name: 'youtubeplay', delay: HEDGE_MS, run: () => search(u) }
    ]
  }
  if (isYT(input)) {
    return [
      { name: 'private', delay: 0, run: () => priv(input) },
      { name: 'ytmp4', delay: 0, run: () => direct(input) },
      { name: 'youtubeplay', delay: HEDGE_MS, run: () => search(input) }
    ]
  }
  return [
    { name: 'private', delay: 0, run: () => priv(input) },
    { name: 'youtubeplay', delay: 0, run: () => search(input) },
    {
      name: 'cnv',
      delay: CNV_DELAY,
      run: async () => {
        const info = await infoBox.promise
        return info?.videoId ? callCnv(info.videoId, height) : null
      }
    },
    {
      name: 'ytmp4',
      delay: HEDGE_MS,
      run: async () => {
        const info = await infoBox.promise
        return info?.url ? direct(info.url) : null
      }
    }
  ]
}

async function resolveVideo(input, videoId, infoBox, quality) {
  const t0 = Date.now()
  for (const q of ladder(quality)) {
    const tasks = tasksFor(input, videoId, infoBox, q)
    const wrap = (t) => async () => {
      const r = await t.run()
      return r ? { ...r, via: t.name } : null
    }
    const found = await race(tasks.map((t) => ({ delay: t.delay, run: wrap(t) })))
    if (found) {
      console.log(`[mp4] api ${found.via} ${q} ${Date.now() - t0}ms`)
      return { ...found, asked: quality, tried: q }
    }
  }
  return null
}

const fromYts = (v) => ({
  videoId: v.videoId,
  title: v.title || 'Sin título',
  channel: v.author?.name || 'Desconocido',
  seconds: Number(v.seconds) || toSeconds(v.timestamp),
  views: Number(v.views) || 0,
  thumbnail: v.thumbnail || thumbUrl(v.videoId),
  url: v.url || watchUrl(v.videoId)
})

async function searchInfo(query) {
  try {
    const r = await withTimeout(yts(query), SEARCH_TIMEOUT)
    const v = r?.videos?.[0]
    return v ? fromYts(v) : null
  } catch {
    return null
  }
}

async function idInfo(videoId) {
  try {
    const v = await withTimeout(yts({ videoId }), SEARCH_TIMEOUT)
    if (v?.title) return fromYts({ ...v, videoId })
  } catch {}
  const base = {
    videoId,
    title: 'Sin título',
    channel: 'Desconocido',
    seconds: 0,
    views: 0,
    thumbnail: thumbUrl(videoId),
    url: watchUrl(videoId)
  }
  try {
    const { data } = await axios.get('https://www.youtube.com/oembed', {
      params: { url: watchUrl(videoId), format: 'json' },
      timeout: 6000
    })
    return { ...base, title: data?.title || base.title, channel: data?.author_name || base.channel }
  } catch {
    return base
  }
}

const getInfo = (videoId, input) => (videoId ? idInfo(videoId) : searchInfo(input))

async function sendCard(sock, chatId, info, quality, options, asDoc) {
  const wait = asDoc
    ? '> ❒ _Preparando tu documento..._'
    : '> ✧ _Descargando tu video..._'
  const long = asDoc && info.seconds > DOC_AFTER_SECONDS ? '\n> ✦ Dura más de 30 min, por eso va como documento.' : ''
  const caption =
    `${head('𝗩𝗜𝗗𝗘𝗢')}\n\n` +
    `♬˚₊‧⋆｡˚ *${info.title}* ˚｡⋆‧₊˚♬\n\n` +
    `${row('❖', 'ᴄᴀɴᴀʟ', info.channel)}\n` +
    `${row('ⴵ', 'ᴅᴜʀᴀᴄɪóɴ', info.seconds ? fmtTime(info.seconds) : 'Desconocida')}\n` +
    `${row('❀', 'ᴠɪsᴛᴀs', info.views ? info.views.toLocaleString() : 'Desconocido')}\n` +
    `${row('♫', 'ᴄᴀʟɪᴅᴀᴅ', quality)}\n` +
    (asDoc ? `${row('❒', 'ꜰᴏʀᴍᴀᴛᴏ', 'Documento')}\n` : '') +
    `➩⋆˚₊‧✧ ʟɪɴᴋ ⟢ ${info.url}\n\n` +
    `${wait}${long}`
  if (info.thumbnail) {
    try {
      return await sock.sendMessage(chatId, { image: { url: info.thumbnail }, caption }, options)
    } catch {}
  }
  return sock.sendMessage(chatId, { text: caption }, options)
}

async function download(url, dest, headers) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), DL_TIMEOUT)
  try {
    const res = await axios.get(url, {
      responseType: 'stream',
      signal: ctrl.signal,
      timeout: API_TIMEOUT,
      maxRedirects: 5,
      headers: { 'user-agent': 'Mozilla/5.0', ...(headers || {}) }
    })
    const tooBig = () => userError('El archivo es demasiado pesado, prueba con una calidad menor.')
    const len = Number(res.headers['content-length'] || 0)
    if (len && len > MAX_BYTES) {
      res.data.destroy()
      throw tooBig()
    }
    let size = 0
    res.data.on('data', (c) => {
      size += c.length
      if (size > MAX_BYTES) res.data.destroy(tooBig())
    })
    await pipeline(res.data, fs.createWriteStream(dest, { highWaterMark: 1024 * 1024 }))
  } finally {
    clearTimeout(timer)
  }
}

function looksLikeMedia(file) {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(16)
      const n = fs.readSync(fd, buf, 0, 16, 0)
      if (n < 12) return false
      const box = buf.toString('latin1', 4, 8)
      if (['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(box)) return true
      return buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return false
  }
}

function needsRemux(file) {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const head16 = Buffer.alloc(16)
      let pos = 0
      let moov = false
      for (let i = 0; i < 24; i++) {
        const n = fs.readSync(fd, head16, 0, 16, pos)
        if (n < 8) return true
        let size = head16.readUInt32BE(0)
        const type = head16.toString('latin1', 4, 8)
        if (type === 'moof') return true
        if (type === 'mdat') return !moov
        if (type === 'moov') moov = true
        if (size === 1) {
          if (n < 16) return true
          size = Number(head16.readBigUInt64BE(8))
        }
        if (size < 8) return true
        pos += size
      }
      return true
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return true
  }
}

const ffmpegBin = () => {
  const local = path.join(process.cwd(), 'node_modules', '@ffmpeg-installer', 'linux-x64', 'ffmpeg')
  return fs.existsSync(local) ? local : 'ffmpeg'
}

function ffmpeg(args, timeoutMs) {
  return new Promise((resolve) => {
    let stderr = ''
    let done = false
    let timer
    const finish = (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code, stderr })
    }
    let child
    try {
      child = spawn(ffmpegBin(), ['-hide_banner', ...args], { stdio: ['ignore', 'ignore', 'pipe'] })
    } catch {
      return finish(-1)
    }
    try { os.setPriority(child.pid, 10) } catch {}
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-20000) })
    timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      finish(-1)
    }, timeoutMs)
    child.on('error', () => finish(-1))
    child.on('close', (code) => finish(code))
  })
}

async function probe(file) {
  const { stderr } = await ffmpeg(['-i', file], 30000)
  const d = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
  const v = stderr.match(/Stream #[^\n]*Video:\s*([a-z0-9_]+)/i)
  const a = stderr.match(/Stream #[^\n]*Audio:\s*([a-z0-9_]+)/i)
  return {
    ok: /Input #0/.test(stderr),
    seconds: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0,
    video: v ? v[1].toLowerCase() : '',
    audio: a ? a[1].toLowerCase() : ''
  }
}

const isCompatible = (info) => info.video === 'h264' && (!info.audio || info.audio === 'aac')

async function normalize(input, output, info) {
  const copyable = isCompatible(info)
  const base = ['-y', '-v', 'error', '-i', input, '-map', '0:v:0', '-map', '0:a:0?']
  const args = copyable
    ? [...base, '-c', 'copy', '-movflags', '+faststart', output]
    : [
        ...base,
        '-c:v', 'libx264', '-profile:v', 'main', '-preset', 'veryfast', '-crf', '26',
        '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
        '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
        '-movflags', '+faststart', output
      ]
  const { code } = await ffmpeg(args, copyable ? COPY_TIMEOUT : ENCODE_TIMEOUT)
  const ok = code === 0 && fs.existsSync(output) && fs.statSync(output).size > 0 && fs.statSync(output).size <= MAX_BYTES
  if (!ok) rm(output)
  return ok
}

async function sendVideo(sock, chatId, file, content, options, asDoc) {
  if (asDoc) {
    await sock.sendMessage(chatId, { document: { url: file }, ...content }, options)
    return
  }
  try {
    await sock.sendMessage(chatId, { video: { url: file }, ...content }, options)
  } catch (e) {
    console.error('[mp4] envío como video:', e?.message || e)
    await sock.sendMessage(chatId, { document: { url: file }, ...content }, options)
  }
}

const videoCaption = (title, quality, seconds, note) =>
  `♬˚₊‧⋆｡˚ *${title}* ˚｡⋆‧₊˚♬\n` +
  row('♫', 'ᴄᴀʟɪᴅᴀᴅ', quality) +
  (seconds ? `\n${row('ⴵ', 'ᴅᴜʀᴀᴄɪóɴ', fmtTime(seconds))}` : '') +
  (note ? `\n> ✧ ${note}` : '')

export default {
  command: ['mp4', 'ytvideo', 'ytv', 'mp4doc', 'ytvdoc', 'videodoc'],
  category: 'downloads',
  description: 'descarga un video de youtube en mp4; mp4doc lo envía como documento.',
  run: async ({ msg, sock, args, text, usedPrefix, command, isOwner, isDev, isStaff }) => {
    const chatId = msg.chat || msg.key?.remoteJid
    const options = String(chatId).endsWith('@newsletter') ? undefined : { quoted: msg }
    const prefix = usedPrefix || '#'
    const react = (emoji) => sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }).catch(() => {})
    const forceDoc = DOC_CMDS.has(String(command).toLowerCase())

    const raw = String(text || (Array.isArray(args) ? args.join(' ') : '')).trim()
    const parts = raw.split(/\s+/).filter(Boolean)

    if (!parts.length) {
      return msg.reply(
        `${head('𝗩𝗜𝗗𝗘𝗢')}\n\n` +
        `✦⋆˚₊‧ Descarga un video de YouTube en mp4\n\n` +
        `${row('❖', 'ᴜsᴏ', `${prefix}${command} <url o búsqueda> [calidad]`)}\n` +
        `${row('ⴵ', 'ᴇᴊᴇᴍᴘʟᴏ', `${prefix}${command} https://youtu.be/dQw4w9WgXcQ 720p`)}\n` +
        `${row('❀', 'ᴄᴀʟɪᴅᴀᴅᴇs', QUALITIES.join(' · '))}\n` +
        `${row('♫', 'ᴘᴏʀ ᴅᴇꜰᴇᴄᴛᴏ', DEFAULT_QUALITY)}\n` +
        `${row('➩', 'ʟíᴍɪᴛᴇ', `${MAX_SECONDS / 3600} horas`)}\n` +
        `${row('❒', 'ᴅᴏᴄᴜᴍᴇɴᴛᴏ', `más de ${DOC_AFTER_SECONDS / 60} min o con ${prefix}mp4doc`)}`
      )
    }

    if (active >= MAX_ACTIVE) {
      return msg.reply(`${head('𝗢𝗖𝗨𝗣𝗔𝗗𝗢')}\n\n✦⋆˚₊‧ Hay descargas en curso, intenta en unos segundos.`)
    }

    if (!(isOwner || isDev || isStaff)) {
      const wait = onCooldown(msg.sender || msg.key?.participant || chatId)
      if (wait) {
        return msg.reply(`${head('𝗘𝗦𝗣𝗘𝗥𝗔')}\n\n✦⋆˚₊‧ Vas muy rápido, espera un momento\n\n${row('ⴵ', 'ᴠᴜᴇʟᴠᴇ ᴇɴ', `${wait}s`)}`)
      }
    }

    sweepSoon()

    const quality = extractQuality(parts)
    const input = parts.join(' ').trim()
    const videoId = extractVideoId(input)

    active++

    const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const tmpIn = path.join(tmpDir, `mp4_${stamp}_in.mp4`)
    const tmpOut = path.join(tmpDir, `mp4_${stamp}_out.mp4`)

    try {
      react('🕒')

      const infoBox = track(getInfo(videoId, input))
      let hit = videoId ? await readCache(videoId, quality) : null
      const mediaP = hit ? null : resolveVideo(input, videoId, infoBox, quality)
      if (mediaP) mediaP.catch(() => {})

      const info = await withTimeout(infoBox.promise, INFO_GRACE)
      if (info && info.seconds > MAX_SECONDS) throw tooLong(info.seconds, info.title)

      const cacheId = videoId || info?.videoId
      if (!hit && info?.videoId) hit = await readCache(info.videoId, quality)

      const docNow = forceDoc || (info?.seconds || 0) > DOC_AFTER_SECONDS

      if (info) await sendCard(sock, chatId, info, quality, options, docNow).catch(() => {})

      if (hit) {
        const caption = videoCaption(info?.title || 'Video', quality, info?.seconds || 0, '')
        const t0 = Date.now()
        await sendVideo(sock, chatId, hit, { mimetype: 'video/mp4', fileName: `${String(info?.title || 'video').replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 80) || 'video'}.mp4`, caption }, options, docNow)
        console.log(`[mp4] cache envio ${Date.now() - t0}ms`)
        react('✅')
        return
      }

      const data = await mediaP
      if (!data) throw userError('No se pudo obtener el video.')

      if (data.seconds && data.seconds > MAX_SECONDS) throw tooLong(data.seconds, info?.title || data.title)

      const t1 = Date.now()
      try {
        await download(data.dl, tmpIn, data.headers)
      } catch (e) {
        if (e?.user) throw e
        console.error('[mp4] descarga:', e?.message || e)
        throw userError('No se pudo descargar el video.')
      }
      console.log(`[mp4] descarga ${Date.now() - t1}ms ${(fs.statSync(tmpIn).size / 1048576).toFixed(1)}MB`)

      if (!looksLikeMedia(tmpIn)) throw userError('El enlace de descarga no devolvió un video válido.')

      const probed = await probe(tmpIn)
      if (probed.seconds && probed.seconds > MAX_SECONDS) throw tooLong(probed.seconds, info?.title || data.title)

      const seconds = probed.seconds || data.seconds || info?.seconds || 0
      const asDoc = forceDoc || seconds > DOC_AFTER_SECONDS
      const canFix = isCompatible(probed) || seconds <= DOC_AFTER_SECONDS

      let file = tmpIn
      if (probed.ok && (!isCompatible(probed) || needsRemux(tmpIn)) && canFix && await normalize(tmpIn, tmpOut, probed)) {
        file = tmpOut
      }

      const title = info?.title || data.title || 'video'
      const safeName = String(title).replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 80) || 'video'
      const fellBack = data.tried !== data.asked
      const shownQuality = fellBack ? data.tried : (data.quality || quality)
      const caption = videoCaption(title, shownQuality, seconds, fellBack ? `${data.asked} no disponible` : '')

      const t2 = Date.now()
      await sendVideo(sock, chatId, file, { mimetype: 'video/mp4', fileName: `${safeName}.mp4`, caption }, options, asDoc)
      console.log(`[mp4] envio ${asDoc ? 'documento' : 'video'} ${Date.now() - t2}ms`)

      if (!fellBack) await writeCache(cacheId, quality, file)

      react('✅')
    } catch (e) {
      console.error('[mp4]', e?.message || e)
      react('❌')
      await msg.reply(e?.user && e.raw ? e.message : errorBox(e?.user ? e.message : 'No se pudo completar la descarga, intenta de nuevo.'))
    } finally {
      rm(tmpIn)
      rm(tmpOut)
      active--
    }
  }
}
