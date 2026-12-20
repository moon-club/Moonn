import fs from 'fs'
import os from 'os'
import path from 'path'
import { createHash } from 'crypto'
import { spawn } from 'child_process'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'

const API_TIMEOUT = 15000
const DL_TIMEOUT = 120000
const DL_RETRIES = 3
const DL_RETRY_DELAY = 3000
const ENCODE_TIMEOUT = 5 * 60 * 1000
const MAX_VIDEO = 100 * 1024 * 1024
const MAX_IMAGE = 20 * 1024 * 1024
const IMAGE_PARALLEL = 4
const MAX_ITEMS = 60
const MAX_SEARCH = 10
const SEARCH_PARALLEL = 3
const SAME_IMAGE_DIFF = 3
const COOLDOWN_MS = 10 * 1000
const RE_IG = /https?:\/\/(?:www\.)?instagram\.com\/(?:[\w.]+\/)?(?:p|reel|reels|share|tv|stories)\/\S+/i
const DL_HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  accept: '*/*',
  referer: 'https://www.instagram.com/'
}

const tmpDir = path.join(process.cwd(), 'tmp')
if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true })

const cooldowns = new Map()

const head = (t) => `♫₊˚｡･:*:･ﾟ★ ${t} ★ﾟ･:*:･｡˚₊♬`
const row = (sym, label, value) => `${sym}⋆˚₊‧✧ ${label} ⟢ \`${value}\``
const box = (title, text) => `${head(title)}\n\n✦⋆˚₊‧ ${text}`
const clip = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n)
const cleanUrl = (u) => String(u).replace(/&amp;/g, '&')
const hostOf = (u) => {
  try { return new URL(cleanUrl(u)).host } catch { return '?' }
}
const pathOf = (u) => {
  try { return new URL(cleanUrl(u)).pathname } catch { return '?' }
}
const isEvogb = (u) => /(^|\.)evogb\.org$/i.test(hostOf(u))
const dlHeaders = (u) => {
  if (!isEvogb(u)) return DL_HEADERS
  const key = global.APIs?.evogb?.key
  return {
    'user-agent': DL_HEADERS['user-agent'],
    accept: '*/*',
    ...(key ? { 'x-api-key': key } : {})
  }
}
const withKey = (u) => {
  const clean = cleanUrl(u)
  const key = global.APIs?.evogb?.key
  if (!key) return clean
  try {
    const parsed = new URL(clean)
    parsed.searchParams.set('key', key)
    return parsed.toString()
  } catch {
    return clean
  }
}
const pickList = (json) => {
  const named = [json?.data, json?.result, json?.results, json?.resultados, json?.data?.results, json?.data?.resultados, json?.data?.items]
  return named.find(Array.isArray) || Object.values(json || {}).find(Array.isArray) || []
}
const rm = (f) => {
  try { if (f && fs.existsSync(f)) fs.unlinkSync(f) } catch {}
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

const tooBig = () => Object.assign(new Error('El video es demasiado pesado.'), { user: true })

async function downloadTo(url, dest, useKey) {
  const target = useKey ? withKey(url) : cleanUrl(url)
  const res = await fetch(target, { signal: AbortSignal.timeout(DL_TIMEOUT), headers: dlHeaders(url) })
  if (!res.ok) {
    let snippet = ''
    try { snippet = clip(await res.text(), 200) } catch {}
    console.error(`[ig] cdn HTTP ${res.status} ruta=${pathOf(url)} tipo=${res.headers.get('content-type') || '?'} modo=${useKey ? 'con-key' : 'normal'} cuerpo=${snippet}`)
    throw new Error(`Descarga fallida (HTTP ${res.status}) host=${hostOf(url)}`)
  }
  if (Number(res.headers.get('content-length') || 0) > MAX_VIDEO) throw tooBig()
  let size = 0
  await pipeline(
    Readable.fromWeb(res.body),
    async function * (source) {
      for await (const chunk of source) {
        size += chunk.length
        if (size > MAX_VIDEO) throw tooBig()
        yield chunk
      }
    },
    fs.createWriteStream(dest)
  )
  if (!size) throw new Error('El archivo llegó vacío')
}

async function downloadWithRetry(url, dest) {
  let last
  for (let i = 0; i <= DL_RETRIES; i++) {
    try {
      await downloadTo(url, dest, isEvogb(url) && i % 2 === 1)
      return
    } catch (e) {
      last = e
      rm(dest)
      if (e?.user) throw e
      if (i < DL_RETRIES) await sleep(DL_RETRY_DELAY * (i + 1))
    }
  }
  throw last
}

let sharpModule
async function loadSharp() {
  if (sharpModule === undefined) {
    try { sharpModule = (await import('sharp')).default } catch { sharpModule = null }
  }
  return sharpModule
}

async function fetchImage(url) {
  const res = await fetch(cleanUrl(url), { signal: AbortSignal.timeout(DL_TIMEOUT), headers: dlHeaders(url) })
  if (!res.ok) throw new Error(`Descarga fallida (HTTP ${res.status}) host=${hostOf(url)}`)
  if (/^text\/|json/i.test(res.headers.get('content-type') || '')) throw new Error('La respuesta no es una imagen')
  if (Number(res.headers.get('content-length') || 0) > MAX_IMAGE) throw new Error('Imagen demasiado pesada')
  const chunks = []
  let size = 0
  for await (const chunk of Readable.fromWeb(res.body)) {
    size += chunk.length
    if (size > MAX_IMAGE) throw new Error('Imagen demasiado pesada')
    chunks.push(chunk)
  }
  if (!size) throw new Error('El archivo llegó vacío')
  return Buffer.concat(chunks)
}

async function fingerprint(buffer) {
  const hash = createHash('sha256').update(buffer).digest('hex')
  const sharp = await loadSharp()
  if (!sharp) return { hash }
  try {
    const { width, height } = await sharp(buffer).metadata()
    const pixels = await sharp(buffer).resize(32, 32, { fit: 'fill' }).removeAlpha().toColourspace('srgb').raw().toBuffer()
    return { hash, pixels, ratio: width / height, area: width * height }
  } catch {
    return { hash }
  }
}

function sameImage(a, b) {
  if (a.hash === b.hash) return true
  if (!a.pixels || !b.pixels || a.pixels.length !== b.pixels.length) return false
  if (Math.abs(a.ratio - b.ratio) > 0.02) return false
  let total = 0
  for (let i = 0; i < a.pixels.length; i++) total += Math.abs(a.pixels[i] - b.pixels[i])
  return total / a.pixels.length < SAME_IMAGE_DIFF
}

async function prepareMedias(medias) {
  const list = medias.slice(0, MAX_ITEMS)
  const loaded = new Array(list.length).fill(null)
  let next = 0
  const worker = async () => {
    while (next < list.length) {
      const i = next++
      const m = list[i]
      if (m.type === 'video') {
        loaded[i] = m
        continue
      }
      try {
        const buffer = await fetchImage(m.url)
        loaded[i] = { ...m, buffer, print: await fingerprint(buffer) }
      } catch (e) {
        console.error('[ig] imagen omitida:', e?.message || e)
      }
    }
  }
  await Promise.all(Array.from({ length: IMAGE_PARALLEL }, worker))
  const out = []
  for (const item of loaded) {
    if (!item) continue
    if (!item.print) {
      out.push(item)
      continue
    }
    const at = out.findIndex((o) => o.print && sameImage(o.print, item.print))
    if (at === -1) out.push(item)
    else if ((item.print.area || 0) > (out[at].print.area || 0)) out[at] = item
  }
  return out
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
  const v = stderr.match(/Stream #[^\n]*Video:\s*([a-z0-9_]+)/i)
  const a = stderr.match(/Stream #[^\n]*Audio:\s*([a-z0-9_]+)/i)
  return { ok: /Input #0/.test(stderr), video: v ? v[1].toLowerCase() : '', audio: a ? a[1].toLowerCase() : '' }
}

const isCompatible = (info) => info.video === 'h264' && (!info.audio || info.audio === 'aac')

async function encode(input, output) {
  const { code } = await ffmpeg([
    '-y', '-v', 'error', '-i', input, '-map', '0:v:0', '-map', '0:a:0?',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p',
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+faststart', output
  ], ENCODE_TIMEOUT)
  const ok = code === 0 && fs.existsSync(output) && fs.statSync(output).size > 0
  if (!ok) rm(output)
  return ok
}

const mediaKey = (url) => String(url)

function uniqueMedias(medias) {
  const seen = new Set()
  const out = []
  for (const m of medias) {
    if (!m?.url) continue
    const key = mediaKey(m.url)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(m)
  }
  return out
}

function parseEvogbMedias(item) {
  if (!item) return []
  const out = []
  const baseType = item.type === 'video' ? 'video' : 'image'
  const push = (url, type) => {
    if (typeof url !== 'string' || !/^https?:/i.test(url)) return
    out.push({ type: type === 'video' || /\.mp4(\?|$)/i.test(url) ? 'video' : 'image', url })
  }
  if (typeof item.url === 'string') push(item.url, baseType)
  else if (Array.isArray(item.url)) {
    for (const u of item.url) {
      if (typeof u === 'string') push(u, baseType)
      else if (u?.url) push(u.url, u.type === 'video' ? 'video' : baseType)
    }
  }
  return out
}

function instagramProviders(url) {
  const evogbUrl = String(global.APIs?.evogb?.url || 'https://api.evogb.org').replace(/\/$/, '')
  const evogbKey = global.APIs?.evogb?.key
  const yukiUrl = global.APIs?.yuki?.url
  const deliriusUrl = global.APIs?.delirius?.url
  const apis = []

  if (evogbKey) {
    apis.push({
      endpoint: `${evogbUrl}/dl/instagram?${new URLSearchParams({ url })}`,
      headers: { 'x-api-key': evogbKey, accept: 'application/json' },
      extractor: (res) => {
        const list = pickList(res)
        if (!res.status || !list.length) return null
        const medias = uniqueMedias(list.flatMap(parseEvogbMedias))
        if (!medias.length) return null
        return {
          meta: { format: medias[0].type === 'video' ? 'mp4' : 'jpg' },
          medias,
          audioUrl: null
        }
      }
    })
  }
  if (yukiUrl) {
    apis.push({
      endpoint: `${yukiUrl}/dl/instagram?${new URLSearchParams({ url, key: global.APIs?.yuki?.key || '' })}`,
      extractor: (res) => {
        if (!res.status || !res.data?.length) return null
        const medias = uniqueMedias(res.data.map((v) => ({ type: v.url?.includes('.mp4') ? 'video' : 'image', url: v.url })).filter((v) => v.url))
        if (!medias.length) return null
        return { meta: { format: 'mp4' }, medias, audioUrl: res.data[0]?.music || res.audio || null }
      }
    })
  }
  if (deliriusUrl) {
    apis.push({
      endpoint: `${deliriusUrl}/download/instagram?${new URLSearchParams({ url })}`,
      extractor: (res) => {
        if (!res.status || !res.data?.length) return null
        const medias = uniqueMedias(res.data.map((v) => ({ type: v.type || (v.url?.includes('.mp4') ? 'video' : 'image'), url: v.url })).filter((v) => v.url))
        if (!medias.length) return null
        return { meta: { format: medias[0]?.type === 'video' ? 'mp4' : 'jpg' }, medias, audioUrl: null }
      }
    })
  }
  return apis
}

async function * instagramCandidates(url) {
  for (const { endpoint, headers, extractor } of instagramProviders(url)) {
    let result = null
    try {
      const r = await fetch(endpoint, { signal: AbortSignal.timeout(API_TIMEOUT), headers })
      if (!r.ok) {
        console.error(`[ig] api HTTP ${r.status} host=${hostOf(endpoint)}`)
        continue
      }
      const json = await r.json()
      result = extractor(json)
      if (!result) console.error(`[ig] api sin medios host=${hostOf(endpoint)} claves=${Object.keys(json || {}).join(',')}`)
    } catch (e) {
      console.error(`[ig] api fallo host=${hostOf(endpoint)}:`, e?.message || e)
    }
    if (result?.medias?.length) {
      console.error(`[ig] medios host=${hostOf(endpoint)}:`, result.medias.map((m) => `${m.type} ${hostOf(m.url)}${pathOf(m.url)}`).join(' | '))
      yield result
    }
  }
}

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '')
const isIgLink = (u) => /^https?:\/\/(?:www\.)?instagram\.com\//i.test(u)
const isVideoFile = (u) => /\.(mp4|mov|webm)(\?|$)/i.test(u)

function parseSearchItem(x) {
  if (!x || typeof x !== 'object') return null
  const fields = [x.dl, x.download, x.video, x.video_url, x.play].map(str)
  const direct = fields.find((u) => /^https?:/i.test(u) && !isIgLink(u)) || [str(x.url)].find(isVideoFile) || ''
  const link = [x.link, x.enlace, x.permalink, x.post_url, x.url, x.dl, x.download].map(str).find(isIgLink) || ''
  if (!direct && !link) return null
  const a = x.author ?? x.autor ?? x.user ?? x.owner
  const author = str(typeof a === 'string' ? a : a?.username || a?.nickname || a?.fullname || a?.name) || str(x.username)
  return {
    direct,
    link,
    author: clip(author, 40),
    title: clip(str(x.title) || str(x.titulo) || str(x.caption) || str(x.description) || str(x.descripcion) || str(x.text), 140)
  }
}

async function searchInstagram(query) {
  const base = String(global.APIs?.evogb?.url || 'https://api.evogb.org').replace(/\/$/, '')
  const key = global.APIs?.evogb?.key
  if (!key) return []
  try {
    const res = await fetch(`${base}/search/instagram?${new URLSearchParams({ query, key })}`, {
      signal: AbortSignal.timeout(API_TIMEOUT),
      headers: { 'user-agent': 'Mozilla/5.0' }
    })
    if (!res.ok) return []
    const json = await res.json()
    const raw = pickList(json)
    const items = raw.map(parseSearchItem).filter(Boolean)
    if (!items.length) {
      console.error('[ig] búsqueda sin campos reconocibles. claves de respuesta:', Object.keys(json || {}).join(', '), '| claves del primer resultado:', Object.keys(raw[0] || {}).join(', '))
    }
    return items
  } catch (e) {
    console.error('[ig] búsqueda fallida:', e?.message || e)
    return []
  }
}

async function resolveVideo(item) {
  if (item.direct) return item.direct
  if (!item.link) return null
  for await (const candidate of instagramCandidates(item.link)) {
    const v = candidate.medias.find((m) => m.type === 'video')
    if (v) return v.url
  }
  return null
}

async function resolveVideos(items) {
  const out = new Array(items.length).fill(null)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      try { out[i] = await resolveVideo(items[i]) } catch {}
    }
  }
  await Promise.all(Array.from({ length: SEARCH_PARALLEL }, worker))
  return out
}

async function sendSearch({ msg, sock, chatId, options, query, react }) {
  const items = (await searchInstagram(query)).slice(0, MAX_SEARCH)
  if (!items.length) {
    react('❌')
    return msg.reply(box('𝗘𝗥𝗥𝗢𝗥', `No se encontraron resultados para *${clip(query, 60)}*.`))
  }
  const urls = await resolveVideos(items)
  const medias = items.map((it, i) => {
    if (!urls[i]) return null
    const lines = [
      it.title ? `♬˚₊‧⋆｡˚ *${it.title}* ˚｡⋆‧₊˚♬\n` : '',
      it.author ? row('❖', 'ᴀᴜᴛᴏʀ', it.author) : '',
      it.link ? `➩⋆˚₊‧✧ ᴇɴʟᴀᴄᴇ ⟢ ${it.link}` : ''
    ].filter(Boolean)
    return { type: 'video', data: { url: cleanUrl(urls[i]) }, caption: `${head('𝗜𝗡𝗦𝗧𝗔𝗚𝗥𝗔𝗠')}\n\n${lines.join('\n')}` }
  }).filter(Boolean)
  if (!medias.length) {
    react('❌')
    return msg.reply(box('𝗘𝗥𝗥𝗢𝗥', 'No se pudieron obtener los videos, intenta de nuevo.'))
  }
  if (medias.length === 1) {
    await sock.sendMessage(chatId, { video: { url: medias[0].data.url }, caption: medias[0].caption }, options)
  } else {
    await sock.sendAlbumMessage(chatId, medias, { quoted: msg })
  }
  react('✅')
}

export default {
  command: ['ig', 'instagram'],
  category: 'downloads',
  description: 'descarga fotos y videos de instagram.',
  run: async ({ msg, sock, args, usedPrefix, command, isOwner, isDev, isStaff }) => {
    const chatId = msg.chat
    const options = String(chatId).endsWith('@newsletter') ? undefined : { quoted: msg }
    const react = (emoji) => sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }).catch(() => {})
    const prefix = usedPrefix || '#'

    const raw = (args || []).join(' ').trim()
    if (!raw) {
      return msg.reply(
        `${head('𝗜𝗡𝗦𝗧𝗔𝗚𝗥𝗔𝗠')}\n\n` +
        `✦⋆˚₊‧ Descarga fotos, reels y videos de Instagram\n\n` +
        `${row('❖', 'ᴜsᴏ', `${prefix}${command} <enlace>`)}\n` +
        `${row('ⴵ', 'ᴇᴊᴇᴍᴘʟᴏ', `${prefix}${command} https://www.instagram.com/reel/xxxx`)}\n` +
        `${row('✿', 'ʙúsǫᴜᴇᴅᴀ', `${prefix}${command} <texto>`)}\n` +
        `${row('❀', 'ʀᴇsᴜʟᴛᴀᴅᴏs', `hasta ${MAX_SEARCH} videos`)}`
      )
    }
    const url = raw.match(RE_IG)?.[0]
    if (!url && /^https?:\/\//i.test(raw)) return msg.reply(box('𝗘𝗥𝗥𝗢𝗥', 'El enlace no parece *válido*.'))

    if (!(isOwner || isDev || isStaff)) {
      const wait = onCooldown(msg.sender || msg.key?.participant || chatId)
      if (wait) {
        return msg.reply(`${head('𝗘𝗦𝗣𝗘𝗥𝗔')}\n\n✦⋆˚₊‧ Vas muy rápido, espera un momento\n\n${row('ⴵ', 'ᴠᴜᴇʟᴠᴇ ᴇɴ', `${wait}s`)}`)
      }
    }

    const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const input = path.join(tmpDir, `ig_${stamp}_in.mp4`)
    const output = path.join(tmpDir, `ig_${stamp}_out.mp4`)

    try {
      react('🕒')

      if (!url) {
        await sendSearch({ msg, sock, chatId, options, query: raw, react })
        return
      }

      let data = null
      let lastError = null
      for await (const candidate of instagramCandidates(url)) {
        try {
          if (candidate.medias.length > 1) candidate.medias = await prepareMedias(candidate.medias)
          if (!candidate.medias.length) continue
          if (candidate.medias.length === 1 && candidate.medias[0].type === 'video') {
            await downloadWithRetry(candidate.medias[0].url, input)
          }
          data = candidate
          break
        } catch (e) {
          lastError = e
          rm(input)
          console.error('[ig] proveedor descartado:', e?.message || e)
        }
      }
      if (!data) {
        react('❌')
        return msg.reply(box('𝗘𝗥𝗥𝗢𝗥', lastError ? (lastError.user ? lastError.message : 'No se pudo completar la descarga, intenta de nuevo.') : 'No se pudo obtener el contenido.'))
      }

      const meta = data.meta || {}
      const lines = [
        meta.title ? row('❖', 'ᴜsᴜᴀʀɪᴏ', clip(meta.title, 60)) : '',
        meta.caption ? row('✎', 'ᴅᴇsᴄʀɪᴘᴄɪóɴ', clip(meta.caption, 300)) : '',
        meta.like ? row('❀', 'ʟɪᴋᴇs', meta.like) : '',
        meta.views ? row('♫', 'ᴠɪsᴛᴀs', meta.views) : '',
        meta.duration ? row('ⴵ', 'ᴅᴜʀᴀᴄɪóɴ', meta.duration) : '',
        data.medias.length > 1 ? row('✿', 'ᴀʀᴄʜɪᴠᴏs', data.medias.length) : '',
        meta.format ? row('☆', 'ꜰᴏʀᴍᴀᴛᴏ', meta.format) : '',
        `➩⋆˚₊‧✧ ᴇɴʟᴀᴄᴇ ⟢ ${url}`
      ].filter(Boolean)
      const caption = `${head('𝗜𝗡𝗦𝗧𝗔𝗚𝗥𝗔𝗠')}\n\n${lines.join('\n')}`

      if (data.medias.length > 1) {
        const albumMedias = data.medias.map((m, i) => ({
          type: m.type === 'video' ? 'video' : 'image',
          data: m.buffer || { url: cleanUrl(m.url) },
          caption: i === 0 ? caption : ''
        }))
        await sock.sendAlbumMessage(chatId, albumMedias, { quoted: msg })
        if (data.medias.every((m) => m.type !== 'video') && data.audioUrl) {
          await sock.sendMessage(chatId, { audio: { url: data.audioUrl }, mimetype: 'audio/mpeg', fileName: 'ig_audio.mp3' }, options).catch(() => {})
        }
        react('✅')
        return
      }

      const m = data.medias[0]
      if (m.type === 'video') {
        const info = await probe(input)
        let file = input
        if (info.ok && !isCompatible(info) && await encode(input, output)) file = output
        await sock.sendMessage(chatId, { video: { url: file }, caption, mimetype: 'video/mp4', fileName: 'ig.mp4' }, options)
      } else {
        await sock.sendMessage(chatId, { image: m.buffer || { url: cleanUrl(m.url) }, caption }, options)
        if (data.audioUrl) {
          await sock.sendMessage(chatId, { audio: { url: data.audioUrl }, mimetype: 'audio/mpeg' }, options).catch(() => {})
        }
      }
      react('✅')
    } catch (e) {
      console.error('[ig]', e?.message || e)
      react('❌')
      await msg.reply(box('𝗘𝗥𝗥𝗢𝗥', e?.user ? e.message : 'No se pudo completar la descarga, intenta de nuevo.'))
    } finally {
      rm(input)
      rm(output)
    }
  }
}
