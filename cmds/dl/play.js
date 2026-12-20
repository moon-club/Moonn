import axios from 'axios'
import fs from 'node:fs/promises'
import path from 'node:path'
import yts from 'yt-search'
import http from 'node:http'
import https from 'node:https'

const BASE = () => String(global.APIs?.evogb?.url || 'https://api.evogb.org').replace(/\/$/, '')
const KEY = () => global.APIs?.evogb?.key || 'Apex-Predator2010'

const MAX_SECONDS = 60 * 60
const AUDIO_MAX_SECONDS = 30 * 60
const COOLDOWN_MS = 15 * 1000
const API_TIMEOUT = 30000
const SEARCH_TIMEOUT = 9000
const INFO_GRACE = 4000
const STAGGER_MS = 5000
const MAX_BUFFER = 64 * 1024 * 1024
const CNV = 'https://cnv.cx/v2'
const FRAME = 'https://frame.y2meta-uk.com'
const UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36'
const CNV_HEADERS = { 'user-agent': UA, referer: `${FRAME}/`, origin: FRAME }

const CACHE_DIR = path.join(process.cwd(), 'tmp', 'play-cache')
const CACHE_TTL = 15 * 60 * 1000
const CACHE_MAX_BYTES = 1024 * 1024 * 1024
const CACHE_MAX_FILE = 30 * 1024 * 1024
const SWEEP_EVERY = 60 * 1000
const DOC_CMDS = new Set(['playdoc', 'mp3doc'])
const cooldowns = new Map()
let lastSweep = 0

const http_ = axios.create({
  httpAgent: new http.Agent({ keepAlive: true, maxSockets: 16 }),
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 16 }),
  headers: { 'user-agent': 'Mozilla/5.0' }
})

const userError = (m, raw = false) => Object.assign(new Error(m), { user: true, raw })
const withTimeout = (p, ms) => {
  let t
  const timeout = new Promise((r) => { t = setTimeout(() => r(null), ms) })
  return Promise.race([p, timeout]).finally(() => clearTimeout(t))
}
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
const watchUrl = (id) => `https://www.youtube.com/watch?v=${id}`
const thumbUrl = (id) => `https://i.ytimg.com/vi/${id}/hqdefault.jpg`
const noQuote = (chatId) => String(chatId).endsWith('@newsletter')
const clean = (t = '') => String(t).replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80)
const tooLong = (secs, title) => userError(
  `♫₊˚｡･:*:･ﾟ★ 𝗟𝗜𝗠𝗜𝗧𝗘 ★ﾟ･:*:･｡˚₊♬\n\n` +
  (title ? `♬˚₊‧⋆｡˚ *${title}* ˚｡⋆‧₊˚♬\n` : '') +
  `✦⋆˚₊‧ Supera el límite de duración\n\n` +
  `ⴵ⋆˚₊‧✧ ᴅᴜʀᴀ ⟢ \`${fmtTime(secs)}\`\n` +
  `❖⋆˚₊‧✧ ʟíᴍɪᴛᴇ ⟢ \`${fmtTime(MAX_SECONDS)}\`\n\n` +
  `> ✧ _Prueba con una canción más corta._`,
  true
)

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

const extractVideoId = (input) => {
  const m = String(input).match(/(?:youtu\.be[/]|youtube\.com[/](?:watch\?(?:[^\s]*&)?v=|embed[/]|shorts[/]|live[/]|v[/]))([A-Za-z0-9_-]{11})/i)
  return m ? m[1] : null
}

const track = (promise) => {
  const box = { promise, value: null }
  promise.then((v) => { box.value = v }, () => {})
  return box
}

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

const validId = (id) => /^[A-Za-z0-9_-]{11}$/.test(String(id))

async function readCache(videoId) {
  if (!validId(videoId)) return null
  const file = path.join(CACHE_DIR, `${videoId}.mp3`)
  try {
    const st = await fs.stat(file)
    if (Date.now() - st.mtimeMs > CACHE_TTL) {
      fs.rm(file, { force: true }).catch(() => {})
      return null
    }
    return await fs.readFile(file)
  } catch {
    return null
  }
}

async function writeCache(videoId, buf) {
  if (!validId(videoId) || !buf?.length || buf.length > CACHE_MAX_FILE) return
  try {
    await fs.mkdir(CACHE_DIR, { recursive: true })
    await fs.writeFile(path.join(CACHE_DIR, `${videoId}.mp3`), buf)
  } catch {}
}

async function sweepCache() {
  try {
    const names = await fs.readdir(CACHE_DIR)
    const now = Date.now()
    const files = []
    for (const n of names) {
      const f = path.join(CACHE_DIR, n)
      const st = await fs.stat(f).catch(() => null)
      if (!st?.isFile()) continue
      if (now - st.mtimeMs > CACHE_TTL) {
        await fs.rm(f, { force: true })
        continue
      }
      files.push({ f, size: st.size, t: st.mtimeMs })
    }
    let total = files.reduce((a, x) => a + x.size, 0)
    files.sort((a, b) => a.t - b.t)
    for (const x of files) {
      if (total <= CACHE_MAX_BYTES) break
      await fs.rm(x.f, { force: true })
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
    const res = await http_.get(`${BASE()}${route}`, {
      params: { ...params, key: KEY() },
      timeout: API_TIMEOUT,
      headers: { accept: 'application/json' }
    })
    const body = res.data
    if (body?.status === false) return null
    const d = body?.data || body?.result
    if (!d || typeof d !== 'object') return null
    const dl = d.dl || d.download || d.download_url || d.url || d.audio || d.video
    if (typeof dl !== 'string' || !/^https?:/i.test(dl)) return null
    return {
      dl,
      title: str(d.title) || str(d.name),
      quality: d.quality || d.calidad || null,
      seconds: toSeconds(d.seconds ?? d.duration ?? d.timestamp ?? d.lengthSeconds)
    }
  } catch {
    return null
  }
}

async function callCnv(videoId) {
  try {
    const k = await http_.get(`${CNV}/sanity/key`, { params: { id: videoId }, timeout: 10000, headers: CNV_HEADERS })
    const key = k.data?.key
    if (!key) return null
    const body = new URLSearchParams({
      link: `https://youtu.be/${videoId}`,
      format: 'mp3',
      audioBitrate: '128',
      videoQuality: '720',
      filenameStyle: 'pretty',
      vCodec: 'h264'
    }).toString()
    const res = await http_.post(`${CNV}/converter`, body, {
      timeout: 20000,
      headers: { ...CNV_HEADERS, 'content-type': 'application/x-www-form-urlencoded', accept: '*/*', key }
    })
    const dl = res.data?.url
    if (typeof dl !== 'string' || !/^https?:/i.test(dl)) return null
    return { dl, title: null, quality: '128kbps', seconds: 0 }
  } catch {
    return null
  }
}

function race(tasks) {
  return new Promise((resolve) => {
    const pending = tasks.slice()
    const timers = []
    let active = 0
    let over = false
    const end = (v) => {
      if (over) return
      over = true
      timers.forEach(clearTimeout)
      resolve(v)
    }
    const settle = (v) => {
      active--
      if (over) return
      if (v) return end(v)
      if (active > 0) return
      if (pending.length) launch(pending[0])
      else end(null)
    }
    const launch = (t) => {
      const i = pending.indexOf(t)
      if (i < 0 || over) return
      pending.splice(i, 1)
      active++
      t.run().then(settle, () => settle(null))
    }
    for (const t of tasks) {
      if (t.delay > 0) timers.push(setTimeout(() => launch(t), t.delay))
      else launch(t)
    }
  })
}

function tasksFor(input, videoId, infoBox) {
  const evoDirect = (u) => callApi('/dl/ytmp3', { url: u })
  const evoSearch = (q) => callApi('/dl/youtubeplay', { query: q, q, type: 'audio' })
  const evoPrivate = (q) => callApi('/dl/youtubeplay-private', { query: q, q, type: 'audio' })
  if (videoId) {
    const u = watchUrl(videoId)
    return [
      { name: 'private', delay: 0, run: () => evoPrivate(u) },
      { name: 'cnv', delay: 0, run: () => callCnv(videoId) },
      { name: 'ytmp3', delay: 0, run: () => evoDirect(u) },
      { name: 'youtubeplay', delay: STAGGER_MS, run: () => evoSearch(u) }
    ]
  }
  return [
    { name: 'private', delay: 0, run: () => evoPrivate(input) },
    { name: 'youtubeplay', delay: 0, run: () => evoSearch(input) },
    {
      name: 'cnv',
      delay: 0,
      run: async () => {
        const info = await infoBox.promise
        return info?.videoId ? callCnv(info.videoId) : null
      }
    },
    {
      name: 'ytmp3',
      delay: STAGGER_MS,
      run: async () => {
        const info = await infoBox.promise
        return info?.url ? evoDirect(info.url) : null
      }
    }
  ]
}

async function resolveMedia(input, videoId, infoBox) {
  const t0 = Date.now()
  const tasks = tasksFor(input, videoId, infoBox)
  const wrap = (t) => async () => {
    const r = await t.run()
    return r ? { ...r, via: t.name } : null
  }
  const found = await race(tasks.map((t) => ({ delay: t.delay, run: wrap(t) })))
  if (!found) return null
  console.log(`[play] audio api ${found.via} ${Date.now() - t0}ms`)
  const other = tasks.find((t) => t.name !== found.via) || tasks[0]
  return { ...found, fallback: wrap(other) }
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
    const { data } = await http_.get('https://www.youtube.com/oembed', {
      params: { url: watchUrl(videoId), format: 'json' },
      timeout: 6000
    })
    return { ...base, title: data?.title || base.title, channel: data?.author_name || base.channel }
  } catch {
    return base
  }
}

const getInfo = (videoId, input) => (videoId ? idInfo(videoId) : searchInfo(input))

async function sendCard(sock, chatId, info, mode, options) {
  const doc = mode === 'documento'
  const wait = doc
    ? '> ❒ _Preparando tu documento..._'
    : '> ✧ _Descargando tu audio..._'
  const long = !doc ? '' : info.seconds > AUDIO_MAX_SECONDS ? '\n> ✦ Dura más de 30 min, por eso va como documento.' : ''
  const caption =
    `♫₊˚｡･:*:･ﾟ★ 𝗣𝗟𝗔𝗬 ★ﾟ･:*:･｡˚₊♬\n\n` +
    `♬˚₊‧⋆｡˚ *${info.title}* ˚｡⋆‧₊˚♬\n\n` +
    `❖⋆˚₊‧✧ ᴄᴀɴᴀʟ ⟢ \`${info.channel}\`\n` +
    `ⴵ⋆˚₊‧✧ ᴅᴜʀᴀᴄɪóɴ ⟢ \`${info.seconds ? fmtTime(info.seconds) : 'Desconocida'}\`\n` +
    `❀⋆˚₊‧✧ ᴠɪsᴛᴀs ⟢ \`${info.views ? info.views.toLocaleString() : 'Desconocido'}\`\n` +
    `♫⋆˚₊‧✧ ꜰᴏʀᴍᴀᴛᴏ ⟢ \`${doc ? 'Documento' : 'Audio'}\`\n` +
    `➩⋆˚₊‧✧ ʟɪɴᴋ ⟢ ${info.url}\n\n` +
    `${wait}${long}`
  if (info.thumbnail) {
    try {
      return await sock.sendMessage(chatId, { image: { url: info.thumbnail }, caption }, options)
    } catch {}
  }
  return sock.sendMessage(chatId, { text: caption }, options)
}

async function getBuffer(url, via) {
  const res = await http_.get(url, {
    headers: via === 'cnv' ? CNV_HEADERS : undefined,
    responseType: 'arraybuffer',
    timeout: 120000,
    maxContentLength: MAX_BUFFER,
    maxBodyLength: MAX_BUFFER
  })
  return Buffer.from(res.data)
}

async function sendMedia(sock, chatId, field, data, content, options) {
  try {
    await sock.sendMessage(chatId, { [field]: { url: data.dl }, ...content }, options)
    return
  } catch {}
  const buf = await getBuffer(data.dl, data.via)
  await sock.sendMessage(chatId, { [field]: buf, ...content }, options)
}

async function sendResolved({ sock, chatId, info, resolved, options, forceDoc, cached, cacheId }) {
  const secs = Number(info?.seconds) || resolved?.seconds || 0
  const title = info?.title || resolved?.title || 'Sin título'
  if (secs > MAX_SECONDS) throw tooLong(secs, title)
  const name = clean(title) || 'audio'
  const field = forceDoc || secs > AUDIO_MAX_SECONDS ? 'document' : 'audio'
  const content = { mimetype: 'audio/mpeg', fileName: `${name}.mp3` }
  const t0 = Date.now()
  if (cached) {
    await sock.sendMessage(chatId, { [field]: cached, ...content }, options)
    console.log(`[play] ${field} cache envio ${Date.now() - t0}ms`)
    return
  }
  const buffered = secs <= AUDIO_MAX_SECONDS
  const sendBuffered = async (d) => {
    const t1 = Date.now()
    const buf = await getBuffer(d.dl, d.via)
    console.log(`[play] descarga ${Date.now() - t1}ms ${(buf.length / 1048576).toFixed(1)}MB`)
    await sock.sendMessage(chatId, { [field]: buf, ...content }, options)
    writeCache(cacheId, buf)
  }
  const push = (d) => (buffered ? sendBuffered(d) : sendMedia(sock, chatId, field, d, content, options))
  try {
    await push(resolved)
    console.log(`[play] ${field} envio ${Date.now() - t0}ms`)
  } catch (e) {
    console.error(`[play] envío ${field} (${resolved.via}):`, e?.message || e)
    const alt = await resolved.fallback()
    if (!alt) throw e
    await push(alt)
  }
}

async function playDirect({ sock, chatId, input, videoId, options, forceDoc }) {
  const infoBox = track(getInfo(videoId, input))
  let hit = videoId ? await readCache(videoId) : null
  const mediaP = hit ? null : resolveMedia(input, videoId, infoBox)
  if (mediaP) mediaP.catch(() => {})
  const info = await withTimeout(infoBox.promise, INFO_GRACE)
  if (info && info.seconds > MAX_SECONDS) throw tooLong(info.seconds, info.title)
  const cacheId = videoId || info?.videoId
  if (!hit && info?.videoId) hit = await readCache(info.videoId)
  if (info) {
    const mode = forceDoc || info.seconds > AUDIO_MAX_SECONDS ? 'documento' : 'audio'
    await sendCard(sock, chatId, info, mode, options).catch(() => {})
  }
  const finalInfo = info || infoBox.value
  if (hit) return sendResolved({ sock, chatId, info: finalInfo, options, forceDoc, cached: hit, cacheId })
  const resolved = await mediaP
  if (!resolved) throw userError('No se pudo obtener el audio, intenta de nuevo.')
  await sendResolved({ sock, chatId, info: finalInfo, resolved, options, forceDoc, cacheId })
}

export default {
  command: ['play', 'mp3', 'ytaudio', 'yta', 'playaudio', 'playdoc', 'mp3doc'],
  category: 'downloader',
  description: 'busca y descarga audio de youtube; playdoc lo envía como documento.',
  run: async ({ sock, msg, text, args, usedPrefix, command, isOwner, isDev, isStaff }) => {
    const chatId = msg.chat || msg.key?.remoteJid
    const options = noQuote(chatId) ? undefined : { quoted: msg }
    const prefix = usedPrefix || '#'
    const react = (emoji) => sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }).catch(() => {})
    const say = (t) => sock.sendMessage(chatId, { text: t }, options).catch(() => {})

    const raw = String(text || (Array.isArray(args) ? args.join(' ') : '')).trim()
    const parts = raw.split(/\s+/).filter(Boolean)
    if (!parts.length) {
      return say(
        `♫₊˚｡･:*:･ﾟ★ 𝗣𝗟𝗔𝗬 ★ﾟ･:*:･｡˚₊♬\n\n` +
        `> ✧ _Busca y descarga audio de YouTube._\n\n` +
        `❖⋆˚₊‧✧ ɴᴏᴍʙʀᴇ ⟢ \`${prefix}${command} <canción>\`\n` +
        `➩⋆˚₊‧✧ ʟɪɴᴋ ⟢ \`${prefix}${command} <link de YouTube>\`\n` +
        `❀⋆˚₊‧✧ ᴇᴊᴇᴍᴘʟᴏ ⟢ \`${prefix}${command} Bad Bunny Monaco\``
      )
    }

    if (!(isOwner || isDev || isStaff)) {
      const wait = onCooldown(msg.sender || msg.key?.participant || chatId)
      if (wait) return say(`《✧》Espera *${wait}s* para volver a usar este comando.`)
    }

    sweepSoon()

    const input = parts.join(' ')
    const videoId = extractVideoId(input)

    react('🕒')

    try {
      await playDirect({ sock, chatId, input, videoId, options, forceDoc: DOC_CMDS.has(String(command).toLowerCase()) })
      react('✅')
    } catch (e) {
      console.error('[play]', e?.message || e)
      react('❌')
      say(e?.user ? (e.raw ? e.message : `《✧》${e.message}`) : 'No se pudo completar la descarga, intenta de nuevo.')
    }
  }
}
