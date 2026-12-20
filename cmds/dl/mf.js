import { execFile } from 'child_process'
import { promisify } from 'util'
import { createWriteStream } from 'fs'
import fs from 'fs/promises'
import path from 'path'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { fileURLToPath } from 'url'

const execFileAsync = promisify(execFile)
const TMP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../tmp')
const MAX_VIDEO = 60 * 1024 * 1024
const MAX_IMAGE = 15 * 1024 * 1024
const API_TIMEOUT = 15_000
const MEDIA_TIMEOUT = 60_000
const FFMPEG_TIMEOUT = 120_000
const HEADERS = { 'user-agent': 'Mozilla/5.0', referer: 'https://www.pinterest.com/' }

let lastSearchRoute = 0

const head = (t) => `♫₊˚｡･:*:･ﾟ★ ${t} ★ﾟ･:*:･｡˚₊♬`
const row = (sym, label, value) => `${sym}⋆˚₊‧✧ ${label} ⟢ \`${value}\``
const box = (title, text) => `${head(title)}\n\n✦⋆˚₊‧ ${text}`
const clip = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n)

export default {
  command: ['pinterest', 'pin'],
  category: 'downloads',
  description: 'Buscar y descarga imágenes y videos de Pinterest.',
  run: async ({ msg, sock, args, usedPrefix, command }) => {
    const text = args.join(' ').trim()
    const prefix = usedPrefix || '#'
    if (!text) {
      return msg.reply(
        `${head('𝗣𝗜𝗡𝗧𝗘𝗥𝗘𝗦𝗧')}\n\n` +
        `✦⋆˚₊‧ Busca imágenes o descarga un pin\n\n` +
        `${row('❖', 'ʙúsǫᴜᴇᴅᴀ', `${prefix}${command} gatos negros`)}\n` +
        `${row('ⴵ', 'ʟɪɴᴋ', `${prefix}${command} https://pin.it/xxxx`)}`
      )
    }
    const react = (emoji) => sock.sendMessage(msg.chat, { react: { text: emoji, key: msg.key } }).catch(() => {})
    const evogbUrl = (global.APIs?.evogb?.url || 'https://api.evogb.org').replace(/\/$/, '')
    const evogbKey = global.APIs?.evogb?.key
    const deliriusUrl = global.APIs?.delirius?.url?.replace(/\/$/, '')
    let dir
    try {
      react('🕒')
      await fs.mkdir(TMP_DIR, { recursive: true })
      dir = await fs.mkdtemp(path.join(TMP_DIR, 'pinterest-'))
      if (/^https?:\/\//i.test(text)) await sendLink({ msg, sock, text, dir, evogbUrl, evogbKey, deliriusUrl })
      else await sendSearch({ msg, sock, text, dir, evogbUrl, evogbKey })
      react('✅')
    } catch (e) {
      console.error('[pinterest]', e?.message || e)
      react('❌')
      await msg.reply(box('𝗘𝗥𝗥𝗢𝗥', 'No se pudo completar la descarga, intenta de nuevo.'))
    } finally {
      if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

async function sendLink({ msg, sock, text, dir, evogbUrl, evogbKey, deliriusUrl }) {
  const data = await pinterestDownload(text, evogbUrl, evogbKey, deliriusUrl)
  if (!data) return msg.reply(box('𝗘𝗥𝗥𝗢𝗥', 'No se pudo obtener el contenido del enlace.'))
  const line = (sym, label, value) => value ? `${row(sym, label, clip(value, 120))}\n` : ''
  const caption = `${head('𝗣𝗜𝗡𝗧𝗘𝗥𝗘𝗦𝗧')}\n\n${line('✎', 'ᴛíᴛᴜʟᴏ', data.title)}${line('❖', 'ᴀᴜᴛᴏʀ', data.author)}${line('✿', 'ᴜsᴜᴀʀɪᴏ', data.username)}${line('☆', 'ꜰᴇᴄʜᴀ', data.uploadDate)}➩⋆˚₊‧✧ ᴇɴʟᴀᴄᴇ ⟢ ${text}`
  const video = { caption, mimetype: 'video/mp4', fileName: 'pinterest.mp4' }

  if (/\.m3u8(\?|$)/i.test(data.url)) {
    const output = await toMp4(data.url, dir, 'hls')
    return sock.sendMessage(msg.chat, { video: { url: output }, ...video }, { quoted: msg })
  }

  const isVideo = data.type === 'video'
  const file = await download(data.url, path.join(dir, 'media'), isVideo ? MAX_VIDEO : MAX_IMAGE)
  const isGif = file.mime.includes('gif')

  if (isVideo || isGif || file.mime.startsWith('video/')) {
    let output = file.path
    try {
      output = await toMp4(file.path, dir, 'out')
    } catch (e) {
      if (isGif) throw e
    }
    return sock.sendMessage(msg.chat, { video: { url: output }, gifPlayback: isGif, ...video }, { quoted: msg })
  }

  return sock.sendMessage(msg.chat, { image: { url: file.path }, caption }, { quoted: msg })
}

async function sendSearch({ msg, sock, text, dir, evogbUrl, evogbKey }) {
  const results = await pinterestSearch(text, evogbUrl, evogbKey)
  if (!results.length) return msg.reply(box('𝗘𝗥𝗥𝗢𝗥', `No se encontraron resultados para *${clip(text, 60)}*.`))

  const unique = [...new Map(results.map(r => [r.image, r])).values()].slice(0, 15)
  const cached = await Promise.all(unique.map(async (r, i) => {
    try {
      const file = await download(r.image, path.join(dir, `${i}`), MAX_IMAGE)

      if (file.mime.includes('gif')) {
        return {
          type: 'video',
          path: await toMp4(file.path, dir, `${i}-gif`),
          gifPlayback: true,
          title: r.title
        }
      }

      if (!file.mime.startsWith('image/')) return null

      return { type: 'image', path: file.path, title: r.title }
    } catch {
      return null
    }
  }))

  const ready = cached.filter(Boolean)
  if (!ready.length) throw new Error('No se pudo descargar ningún resultado')

  // Un solo resultado: envío normal, sin texto descriptivo.
  if (ready.length === 1) {
    const media = ready[0]

    return sock.sendMessage(msg.chat, {
      [media.type]: { url: media.path },
      ...(media.gifPlayback ? { gifPlayback: true } : {})
    }, { quoted: msg })
  }

  // Contabilizar las imágenes y videos del álbum.
  const expectedImageCount = ready.filter(m => m.type === 'image').length
  const expectedVideoCount = ready.filter(m => m.type === 'video').length

  if (typeof sock.sendAlbumMessage === 'function') {
    const medias = ready.map(media => ({ type: media.type, data: { url: media.path } }))
    return sock.sendAlbumMessage(msg.chat, medias, { quoted: msg })
  }

  // Primera etapa: crear el contenedor del álbum.
  const album = await sock.sendMessage(msg.chat, {
    album: {
      expectedImageCount,
      expectedVideoCount
    }
  }, { quoted: msg })

  if (!album?.key) {
    throw new Error('Baileys no devolvió la clave del álbum')
  }

  // Segunda etapa: asociar cada archivo al contenedor.
  // No se envían captions ni textos descriptivos.
  for (const media of ready) {
    await sock.sendMessage(msg.chat, {
      [media.type]: { url: media.path },
      ...(media.gifPlayback ? { gifPlayback: true } : {}),
      albumParentKey: album.key
    })
  }
}

async function download(url, dest, maxBytes) {
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(MEDIA_TIMEOUT) })
  if (!res.ok) throw new Error(`Descarga fallida (HTTP ${res.status})`)
  let size = 0
  await pipeline(
    Readable.fromWeb(res.body),
    async function * (source) {
      for await (const chunk of source) {
        size += chunk.length
        if (size > maxBytes) throw new Error(`El archivo supera los ${maxBytes / 1024 / 1024} MB`)
        yield chunk
      }
    },
    createWriteStream(dest)
  )
  if (!size) throw new Error('El archivo llegó vacío')
  return { path: dest, mime: res.headers.get('content-type') || '' }
}

async function toMp4(input, dir, name) {
  const output = path.join(dir, `${name}.mp4`)
  await execFileAsync('ffmpeg', [
    '-y', '-loglevel', 'error', '-i', input,
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-movflags', '+faststart',
    '-fs', String(MAX_VIDEO), output
  ], { timeout: FFMPEG_TIMEOUT })
  const { size } = await fs.stat(output)
  if (size >= MAX_VIDEO) throw new Error('El video es demasiado pesado')
  return output
}

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(API_TIMEOUT) })
  if (!res.ok) return null
  return res.json()
}

async function pinterestDownload(url, evogbUrl, evogbKey, deliriusUrl) {
  const query = encodeURIComponent(url)
  const endpoints = [`${evogbUrl}/dl/pinterest?url=${query}${evogbKey ? `&key=${evogbKey}` : ''}`]
  if (deliriusUrl) endpoints.push(`${deliriusUrl}/download/pinterestdl?url=${query}`)
  for (const endpoint of endpoints) {
    try {
      const res = await getJson(endpoint)
      if (!res?.status) continue
      const dlUrl = res.data?.dl || res.data?.download?.url
      if (!dlUrl) continue
      const rawType = res.data.dl ? res.data.type : res.data.download.type
      const isVideo = String(rawType).toLowerCase().includes('video') || /\.(mp4|mov|webm|m3u8)(\?|$)/i.test(dlUrl) || (dlUrl.includes('pinimg.com/videos') && !/\.(gif|jpe?g|png|webp)(\?|$)/i.test(dlUrl))
      const meta = res.data
      return { type: isVideo ? 'video' : 'image', url: dlUrl, title: meta.title, author: meta.author || meta.author_name, username: meta.username, uploadDate: meta.uploadDate || meta.upload }
    } catch {}
  }
  return null
}

async function pinterestSearch(query, evogbUrl, evogbKey) {
  const routes = [['pinterest', 'q'], ['pinterest', 'query'], ['pinterest', 'text'], ['pinterestv3', 'q'], ['pinterestv3', 'query']]
  const order = [lastSearchRoute, ...routes.keys()].filter((v, i, a) => a.indexOf(v) === i)
  let answered = false
  for (const index of order) {
    const [route, param] = routes[index]
    const params = new URLSearchParams({ [param]: query })
    if (evogbKey) params.set('key', evogbKey)
    try {
      const res = await getJson(`${evogbUrl}/search/${route}?${params}`)
      if (!res) continue
      answered = true
      if (!res.status) continue
      const list = Array.isArray(res.data) ? res.data : res.data?.images || []
      const out = list.map(p => ({
        image: p.hd || p.images?.orig || p.images?.['736x'] || p.images?.['474x'] || p.mini || p.image,
        title: p.title && p.title !== '-' ? p.title : query
      })).filter(p => typeof p.image === 'string')
      if (out.length) {
        lastSearchRoute = index
        return out
      }
    } catch {}
  }
  if (!answered) throw new Error('La API de búsqueda no responde')
  return []
}
