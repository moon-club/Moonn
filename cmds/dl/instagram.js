const API_TIMEOUT = 15000
const MAX_RESULTS = 15
const COOLDOWN_MS = 10 * 1000

const cooldowns = new Map()

const head = (t) => `♫₊˚｡･:*:･ﾟ★ ${t} ★ﾟ･:*:･｡˚₊♬`
const row = (sym, label, value) => `${sym}⋆˚₊‧✧ ${label} ⟢ \`${value}\``
const box = (title, text) => `${head(title)}\n\n✦⋆˚₊‧ ${text}`
const clip = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n)
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '')
const fmt = (v) => (typeof v === 'number' ? v.toLocaleString() : clip(v, 20))
const has = (v) => v !== undefined && v !== null && v !== '' && v !== 0
const isIgLink = (u) => /^https?:\/\/(?:www\.)?instagram\.com\//i.test(u)
const isVideoFile = (u) => /\.(mp4|mov|webm)(\?|$)/i.test(u)

const pickList = (json) => {
  const named = [json?.data, json?.result, json?.results, json?.resultados, json?.data?.results, json?.data?.resultados, json?.data?.items]
  return named.find(Array.isArray) || Object.values(json || {}).find(Array.isArray) || []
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

function parseItem(x) {
  if (!x || typeof x !== 'object') return null
  const fields = [x.dl, x.download, x.video, x.video_url, x.play].map(str)
  const direct = fields.find((u) => /^https?:/i.test(u) && !isIgLink(u)) || [str(x.url)].find(isVideoFile) || ''
  const link = [x.link, x.enlace, x.permalink, x.post_url, x.url, x.dl, x.download].map(str).find(isIgLink) || ''
  if (!direct && !link) return null
  const a = x.author ?? x.autor ?? x.user ?? x.owner
  const author = str(typeof a === 'string' ? a : a?.username || a?.nickname || a?.fullname || a?.name) || str(x.username)
  const likes = x.stats?.likes ?? x.likes ?? x.like ?? x.like_count
  const views = x.stats?.views ?? x.views ?? x.vistas ?? x.play_count ?? x.view_count
  return {
    title: clip(str(x.title) || str(x.titulo) || str(x.caption) || str(x.description) || str(x.descripcion) || str(x.text), 70),
    author: clip(author, 40),
    duration: x.duration ?? x.duracion,
    likes,
    views,
    url: link || direct
  }
}

async function searchInstagram(query) {
  const base = String(global.APIs?.evogb?.url || 'https://api.evogb.org').replace(/\/$/, '')
  const key = global.APIs?.evogb?.key
  if (!key) return { items: [], error: 'config' }
  try {
    const res = await fetch(`${base}/search/instagram?${new URLSearchParams({ query, key })}`, {
      signal: AbortSignal.timeout(API_TIMEOUT),
      headers: { 'user-agent': 'Mozilla/5.0' }
    })
    if (!res.ok) return { items: [], error: 'api' }
    const json = await res.json()
    const raw = pickList(json)
    const items = raw.map(parseItem).filter(Boolean)
    if (!items.length) {
      console.error('[igsearch] sin campos reconocibles. claves de respuesta:', Object.keys(json || {}).join(', '), '| claves del primer resultado:', Object.keys(raw[0] || {}).join(', '))
    }
    return { items, error: null }
  } catch (e) {
    console.error('[igsearch]', e?.message || e)
    return { items: [], error: 'api' }
  }
}

export default {
  command: ['igsearch', 'ig', 'instasearch', 'instagram', 'Instagram'],
  category: 'downloads',
  description: 'Buscar videos en Instagram.',
  run: async ({ msg, sock, args, usedPrefix, command, isOwner, isDev, isStaff }) => {
    const chatId = msg.chat
    const react = (emoji) => sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }).catch(() => {})
    const prefix = usedPrefix || '#'

    const query = (args || []).join(' ').trim()
    if (!query) {
      return msg.reply(
        `${head('𝗜𝗡𝗦𝗧𝗔𝗚𝗥𝗔𝗠')}\n\n` +
        `✦⋆˚₊‧ Busca videos y reels de Instagram\n\n` +
        `${row('❖', 'ᴜsᴏ', `${prefix}${command} <búsqueda>`)}\n` +
        `${row('ⴵ', 'ᴇᴊᴇᴍᴘʟᴏ', `${prefix}${command} hatsune miku`)}\n` +
        `${row('♫', 'ʀᴇsᴜʟᴛᴀᴅᴏs', `hasta ${MAX_RESULTS}`)}`
      )
    }

    if (!(isOwner || isDev || isStaff)) {
      const wait = onCooldown(msg.sender || msg.key?.participant || chatId)
      if (wait) {
        return msg.reply(`${head('𝗘𝗦𝗣𝗘𝗥𝗔')}\n\n✦⋆˚₊‧ Vas muy rápido, espera un momento\n\n${row('ⴵ', 'ᴠᴜᴇʟᴠᴇ ᴇɴ', `${wait}s`)}`)
      }
    }

    react('🕒')
    const { items, error } = await searchInstagram(query)
    const list = items.slice(0, MAX_RESULTS)
    if (!list.length) {
      react('❌')
      if (error === 'config') return msg.reply(box('𝗘𝗥𝗥𝗢𝗥', 'Falta la configuración de la API.'))
      if (error === 'api') return msg.reply(box('𝗘𝗥𝗥𝗢𝗥', 'No se pudo buscar en Instagram, inténtalo de nuevo en unos minutos.'))
      return msg.reply(box('𝗘𝗥𝗥𝗢𝗥', `No encontré resultados para *${clip(query, 60)}*.`))
    }

    const blocks = list.map((v, i) => [
      `♬˚₊‧⋆｡˚ *${i + 1}. ${v.title || 'Sin título'}* ˚｡⋆‧₊˚♬`,
      v.author ? row('❖', 'ᴀᴜᴛᴏʀ', v.author) : '',
      has(v.duration) ? row('ⴵ', 'ᴅᴜʀᴀᴄɪóɴ', fmt(v.duration)) : '',
      has(v.likes) ? row('❀', 'ʟɪᴋᴇs', fmt(v.likes)) : '',
      has(v.views) ? row('♫', 'ᴠɪsᴛᴀs', fmt(v.views)) : '',
      `➩⋆˚₊‧✧ ᴇɴʟᴀᴄᴇ ⟢ ${v.url}`
    ].filter(Boolean).join('\n'))

    const text = `${head('𝗜𝗡𝗦𝗧𝗔𝗚𝗥𝗔𝗠')}\n\n${blocks.join('\n\n')}`.trim()
    try {
      await sock.sendMessage(chatId, { text }, { quoted: msg })
      react('✅')
    } catch (e) {
      console.error('[igsearch]', e?.message || e)
      react('❌')
      msg.reply(box('𝗘𝗥𝗥𝗢𝗥', 'No se pudo enviar el resultado, intenta de nuevo.'))
    }
  },
}
