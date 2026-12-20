import axios from 'axios'
import http from 'node:http'
import https from 'node:https'

const BASE = () => String(global.APIs?.evogb?.url || 'https://api.evogb.org').replace(/\/$/, '')
const KEY = () => global.APIs?.evogb?.key || ''

const COOLDOWN_MS = 15 * 1000
const API_TIMEOUT = 30000
const SEARCH_TIMEOUT = 15000
const STAGGER_MS = 6000
const MAX_BUFFER = 64 * 1024 * 1024
const cooldowns = new Map()

const http_ = axios.create({
  httpAgent: new http.Agent({ keepAlive: true, maxSockets: 16 }),
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 16 }),
  headers: { 'user-agent': 'Mozilla/5.0' }
})

const userError = (m) => Object.assign(new Error(m), { user: true })
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
const noQuote = (chatId) => String(chatId).endsWith('@newsletter')
const clean = (t = '') => String(t).replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80)
const isSpotifyUrl = (t) => /open\.spotify\.com\/(?:intl-[a-z]+\/)?track\//i.test(t)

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

const pickDl = (d) => {
  const c = [d.dl, d.download, d.download_url, d.url, d.audio]
  return c.find((v) => typeof v === 'string' && /^https?:/i.test(v)) || null
}

const artistOf = (d) => {
  const a = d.artist ?? d.artists ?? d.author ?? d.channel
  if (Array.isArray(a)) return a.map((x) => str(x?.name ?? x)).filter(Boolean).join(', ') || null
  return str(a?.name ?? a)
}

const secondsOf = (d) => {
  const ms = Number(d.duration_ms ?? d.durationMs)
  if (ms > 0) return Math.round(ms / 1000)
  const n = toSeconds(d.seconds ?? d.duration ?? d.timestamp)
  return n > 10000 ? Math.round(n / 1000) : n
}

const normalize = (d, via) => {
  const dl = pickDl(d)
  if (!dl) return null
  return {
    dl,
    via,
    title: str(d.title) || str(d.name),
    artist: artistOf(d),
    album: str(d.album?.name ?? d.album),
    seconds: secondsOf(d),
    cover: str(d.coverHd) || str(d.cover) || str(d.image) || str(d.thumbnail),
    link: str(d.spotify_url) || str(d.spotifyUrl) || str(d.link)
  }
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
    return Array.isArray(d) ? d[0] || null : d
  } catch {
    return null
  }
}

async function searchTrack(q) {
  try {
    const res = await http_.get(`${BASE()}/search/spotify`, {
      params: { query: q, q, key: KEY() },
      timeout: SEARCH_TIMEOUT,
      headers: { accept: 'application/json' }
    })
    const body = res.data
    if (body?.status === false) return null
    const list = body?.result ?? body?.data
    const t = Array.isArray(list) ? list[0] : null
    if (!t) return null
    const link = str(t.link) || str(t.url) || str(t.spotify_url)
    if (!link) return null
    return {
      link,
      title: str(t.title) || str(t.name),
      artist: artistOf(t),
      cover: str(t.image) || str(t.cover) || str(t.thumbnail)
    }
  } catch {
    return null
  }
}

async function viaPlay(q) {
  const d = await callApi('/dl/spotifyplay', { query: q, q })
  return d ? normalize(d, 'spotifyplay') : null
}

async function viaUrl(url) {
  const d = await callApi('/dl/spotify', { url })
  const r = d ? normalize(d, 'dl') : null
  return r ? { ...r, link: r.link || url } : null
}

async function viaSearch(q) {
  const t = await searchTrack(q)
  if (!t) return null
  const r = await viaUrl(t.link)
  if (!r) return null
  return {
    ...r,
    via: 'search+dl',
    title: r.title || t.title,
    artist: r.artist || t.artist,
    cover: r.cover || t.cover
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

async function resolveTrack(input) {
  const t0 = Date.now()
  const tasks = isSpotifyUrl(input)
    ? [{ name: 'dl', delay: 0, run: () => viaUrl(input) }]
    : [
        { name: 'spotifyplay', delay: 0, run: () => viaPlay(input) },
        { name: 'search+dl', delay: STAGGER_MS, run: () => viaSearch(input) }
      ]
  const found = await race(tasks)
  if (!found) return null
  console.log(`[spotify] api ${found.via} ${Date.now() - t0}ms`)
  const other = tasks.find((t) => t.name !== found.via)
  return { ...found, fallback: other ? other.run : null }
}

async function sendCard(sock, chatId, track, options) {
  const lines = [
    `♫₊˚｡･:*:･ﾟ★ 𝗦𝗣𝗢𝗧𝗜𝗙𝗬 ★ﾟ･:*:･｡˚₊♬`,
    ``,
    `♬˚₊‧⋆｡˚ *${track.title || 'Sin título'}* ˚｡⋆‧₊˚♬`,
    ``,
    `❖⋆˚₊‧✧ ᴀʀᴛɪsᴛᴀ ⟢ \`${track.artist || 'Desconocido'}\``
  ]
  if (track.album) lines.push(`❀⋆˚₊‧✧ ᴀʟʙᴜᴍ ⟢ \`${track.album}\``)
  if (track.seconds) lines.push(`ⴵ⋆˚₊‧✧ ᴅᴜʀᴀᴄɪóɴ ⟢ \`${fmtTime(track.seconds)}\``)
  lines.push(`♫⋆˚₊‧✧ ꜰᴏʀᴍᴀᴛᴏ ⟢ \`Audio\``)
  if (track.link) lines.push(`➩⋆˚₊‧✧ ʟɪɴᴋ ⟢ ${track.link}`)
  lines.push(``, `> ✧ _Descargando tu audio..._`)
  const caption = lines.join('\n')
  if (track.cover) {
    try {
      return await sock.sendMessage(chatId, { image: { url: track.cover }, caption }, options)
    } catch {}
  }
  return sock.sendMessage(chatId, { text: caption }, options)
}

async function getBuffer(url) {
  const res = await http_.get(url, {
    responseType: 'arraybuffer',
    timeout: 120000,
    maxContentLength: MAX_BUFFER,
    maxBodyLength: MAX_BUFFER
  })
  return Buffer.from(res.data)
}

async function deliver({ sock, chatId, track, options }) {
  const name = clean([track.artist, track.title].filter(Boolean).join(' - ')) || 'spotify'
  const content = { mimetype: 'audio/mpeg', fileName: `${name}.mp3` }
  const cardP = sendCard(sock, chatId, track, options).catch(() => {})
  const sendBuffer = async (d) => {
    const buf = await getBuffer(d.dl)
    await cardP
    await sock.sendMessage(chatId, { audio: buf, ...content }, options)
  }
  const sendUrl = async (d) => {
    await cardP
    await sock.sendMessage(chatId, { audio: { url: d.dl }, ...content }, options)
  }
  const t0 = Date.now()
  try {
    await sendBuffer(track)
  } catch (e1) {
    console.error('[spotify] envío buffer:', e1?.message || e1)
    try {
      await sendUrl(track)
    } catch (e2) {
      console.error('[spotify] envío url:', e2?.message || e2)
      const alt = track.fallback ? await track.fallback() : null
      if (!alt) throw e2
      await sendBuffer(alt)
    }
  }
  console.log(`[spotify] envio ${Date.now() - t0}ms`)
}

export default {
  command: ['spotify', 'spotifyplay', 'spot', 'sp', 'spt', 'spoti', 'spotifydl', 'spotifymp3'],
  category: 'downloader',
  description: 'busca y descarga una canción de spotify por nombre o link.',
  run: async ({ sock, msg, text, args, usedPrefix, command, isOwner, isDev, isStaff }) => {
    const chatId = msg.chat || msg.key?.remoteJid
    const options = noQuote(chatId) ? undefined : { quoted: msg }
    const prefix = usedPrefix || '#'
    const react = (emoji) => sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }).catch(() => {})
    const say = (t) => sock.sendMessage(chatId, { text: t }, options).catch(() => {})

    const raw = String(text || (Array.isArray(args) ? args.join(' ') : '')).trim()
    const input = raw.split(/\s+/).filter(Boolean).join(' ')
    if (!input) {
      return say(
        `♫₊˚｡･:*:･ﾟ★ 𝗦𝗣𝗢𝗧𝗜𝗙𝗬 ★ﾟ･:*:･｡˚₊♬\n\n` +
        `> ✧ _Descarga canciones de Spotify._\n\n` +
        `❖⋆˚₊‧✧ ᴜsᴏ ⟢ \`${prefix}${command} <nombre o link>\`\n` +
        `❀⋆˚₊‧✧ ᴇᴊᴇᴍᴘʟᴏ ⟢ \`${prefix}${command} Bad Bunny Un Verano Sin Ti\``
      )
    }

    if (!(isOwner || isDev || isStaff)) {
      const wait = onCooldown(msg.sender || msg.key?.participant || chatId)
      if (wait) return say(`《✧》Espera *${wait}s* para volver a usar este comando.`)
    }

    react('🕒')

    try {
      const track = await resolveTrack(input)
      if (!track) throw userError('No se pudo obtener la canción, intenta de nuevo.')
      await deliver({ sock, chatId, track, options })
      react('✅')
    } catch (e) {
      console.error('[spotify]', e?.message || e)
      react('❌')
      say(e?.user ? `《✧》${e.message}` : 'No se pudo completar la descarga, intenta de nuevo.')
    }
  }
}
