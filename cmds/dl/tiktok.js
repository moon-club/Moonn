const API_TIMEOUT = 15000
const MAX_RESULTS = 10
const COOLDOWN_MS = 15 * 1000

const cooldowns = new Map()

const head = (t) => `♫₊˚｡･:*:･ﾟ★ ${t} ★ﾟ･:*:･｡˚₊♬`
const row = (sym, label, value) => `${sym}⋆˚₊‧✧ ${label} ⟢ \`${value}\``
const box = (title, text) => `${head(title)}\n\n✦⋆˚₊‧ ${text}`
const num = (n) => Number(n || 0).toLocaleString()
const clip = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n)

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

const qs = (params) => new URLSearchParams(
  Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''))
).toString()

async function getJson(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(API_TIMEOUT), headers: { 'user-agent': 'Mozilla/5.0' } })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

async function tiktokDownload(url, evogbUrl, evogbKey, deliriusUrl) {
  if (evogbUrl) {
    const json = await getJson(`${evogbUrl}/dl/tiktok?${qs({ url, key: evogbKey })}`)
    const d = json?.data || json?.result || json
    if (d?.play || d?.dl || d?.video || d?.hd) {
      return {
        title: d.title || d.desc || null,
        author: d.author || { nickname: d.author_name || d.username, unique_id: d.username },
        duration: d.duration || null,
        stats: { likes: d.like || d.digg_count, comments: d.comment || d.comment_count, views: d.play_count || d.views, shares: d.share_count || d.share },
        created_at: d.create_time ? new Date(d.create_time * 1000).toLocaleString() : d.taken_at || d.uploadDate || 'N/A',
        type: d.images ? 'image' : 'video',
        dl: d.images || d.play || d.hd || d.video || d.dl,
        audio: d.music?.url || (typeof d.music === 'string' ? d.music : null) || d.music_info?.play || null
      }
    }
  }
  if (deliriusUrl) {
    const json = await getJson(`${deliriusUrl}/download/tiktok?${qs({ url })}`)
    const d = json?.data || json
    if (d && (d.hd || d.wm || d.play)) {
      return {
        title: d.title, author: d.author, duration: d.duration,
        stats: { likes: d.like, comments: d.comment, views: d.views, shares: d.share },
        created_at: d.created_at || 'N/A', type: d.type || 'video',
        dl: d.hd || d.wm || d.play, audio: d.music
      }
    }
  }
  const json = await getJson(`https://www.tikwm.com/api/?${qs({ url })}`)
  if (json?.code === 0 && json.data) {
    const data = json.data
    return {
      title: data.title, author: data.author, duration: data.duration,
      stats: { likes: data.digg_count, comments: data.comment_count, views: data.play_count, shares: data.share_count },
      created_at: data.create_time ? new Date(data.create_time * 1000).toLocaleString() : 'N/A',
      type: data.images ? 'image' : 'video', dl: data.images || data.play, audio: data.music || data.music_info?.play
    }
  }
  return null
}

async function tiktokSearch(query, evogbUrl, evogbKey, deliriusUrl) {
  if (evogbUrl) {
    const json = await getJson(`${evogbUrl}/search/tiktok?${qs({ query, key: evogbKey })}`)
    const raw = json?.data || []
    if (Array.isArray(raw) && raw.length) {
      const list = raw.map((x) => ({
        title: x.title,
        hd: x.dl || x.play || x.video,
        duration: x.duration || x.taken_at,
        like: x.stats?.likes || 0,
        coment: x.stats?.comments || 0,
        play: x.stats?.views || 0,
        share: x.stats?.shares || 0,
        author: { nickname: x.author?.nickname || x.author?.fullname, username: x.author?.nickname },
        music: { title: x.music?.title }
      })).filter((v) => v.hd)
      if (list.length) return list
    }
  }
  const fallbacks = []
  if (deliriusUrl) fallbacks.push(`${deliriusUrl}/search/tiktoksearch?${qs({ query })}`)
  fallbacks.push(`https://api.delirius.store/search/tiktoksearch?${qs({ query })}`)
  for (const endpoint of fallbacks) {
    const json = await getJson(endpoint)
    if (json?.status === 200 && Array.isArray(json.meta) && json.meta.length) return json.meta
  }
  return []
}

export default {
  command: ['tiktok', 'tt', 'tiktoksearch', 'ttsearch', 'tts'],
  category: 'downloader',
  description: 'descarga videos de tiktok o busca por término.',
  run: async ({ msg, sock, args, usedPrefix, command, isOwner, isDev, isStaff }) => {
    const chatId = msg.chat
    const options = String(chatId).endsWith('@newsletter') ? undefined : { quoted: msg }
    const react = (emoji) => sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }).catch(() => {})
    const prefix = usedPrefix || '#'

    const text = (args || []).join(' ').trim()
    if (!text) {
      return msg.reply(
        `${head('𝗧𝗜𝗞𝗧𝗢𝗞')}\n\n` +
        `✦⋆˚₊‧ Descarga un TikTok o busca videos\n\n` +
        `${row('❖', 'ʟɪɴᴋ', `${prefix}${command} https://vm.tiktok.com/xxxx`)}\n` +
        `${row('ⴵ', 'ʙúsǫᴜᴇᴅᴀ', `${prefix}${command} bailes virales`)}\n` +
        `${row('❀', 'ʀᴇsᴜʟᴛᴀᴅᴏs', `hasta ${MAX_RESULTS} videos`)}`
      )
    }

    if (!(isOwner || isDev || isStaff)) {
      const wait = onCooldown(msg.sender || msg.key?.participant || chatId)
      if (wait) {
        return msg.reply(`${head('𝗘𝗦𝗣𝗘𝗥𝗔')}\n\n✦⋆˚₊‧ Vas muy rápido, espera un momento\n\n${row('ⴵ', 'ᴠᴜᴇʟᴠᴇ ᴇɴ', `${wait}s`)}`)
      }
    }

    const evogbUrl = (global.APIs?.evogb?.url || global.links?.api || '').replace(/\/$/, '')
    const evogbKey = global.APIs?.evogb?.key
    const deliriusUrl = global.APIs?.delirius?.url?.replace(/\/$/, '')
    const found = text.match(/(?:https?:\/\/)?[\w.-]*tiktok\.com\/\S+/i)

    try {
      react('🕒')

      if (found) {
        const url = /^https?:\/\//i.test(found[0]) ? found[0] : `https://${found[0]}`
        const data = await tiktokDownload(url, evogbUrl, evogbKey, deliriusUrl)
        if (!data) {
          react('❌')
          return msg.reply(box('𝗘𝗥𝗥𝗢𝗥', 'No se encontró contenido válido o el video es privado.'))
        }
        const dl = data.dl
        if (!dl || (Array.isArray(dl) && dl.length === 0)) {
          react('❌')
          return msg.reply(box('𝗘𝗥𝗥𝗢𝗥', 'Enlace inválido o sin contenido descargable.'))
        }

        const stats = data.stats || {}
        const author = data.author?.nickname || data.author?.unique_id || (typeof data.author === 'string' ? data.author : null) || 'Desconocido'
        const caption =
          `${head('𝗧𝗜𝗞𝗧𝗢𝗞')}\n\n` +
          `♬˚₊‧⋆｡˚ *${clip(data.title, 180) || 'Sin título'}* ˚｡⋆‧₊˚♬\n\n` +
          `${row('❖', 'ᴀᴜᴛᴏʀ', author)}\n` +
          `${row('ⴵ', 'ᴅᴜʀᴀᴄɪóɴ', data.duration ? data.duration : 'N/A')}\n` +
          `${row('❀', 'ʟɪᴋᴇs', num(stats.likes))}\n` +
          `${row('✎', 'ᴄᴏᴍᴇɴᴛᴀʀɪᴏs', num(stats.comments))}\n` +
          `${row('♫', 'ᴠɪsᴛᴀs', num(stats.views))}\n` +
          `${row('✿', 'ᴄᴏᴍᴘᴀʀᴛɪᴅᴏs', num(stats.shares))}\n` +
          `${row('☆', 'ꜰᴇᴄʜᴀ', data.created_at || 'N/A')}`

        if (data.type === 'image') {
          const urls = Array.isArray(dl) ? dl : [dl]
          if (urls.length === 1) {
            await sock.sendMessage(chatId, { image: { url: urls[0] }, caption }, options)
          } else {
            const medias = urls.map((url, i) => ({ type: 'image', data: { url }, caption: i === 0 ? caption : '' }))
            await sock.sendAlbumMessage(chatId, medias, { quoted: msg })
          }
          if (data.audio) {
            await sock.sendMessage(chatId, { audio: { url: data.audio }, mimetype: 'audio/mp4' }, options).catch(() => {})
          }
        } else {
          const videoUrl = Array.isArray(dl) ? dl[0] : dl
          await sock.sendMessage(chatId, { video: { url: videoUrl }, caption }, options)
        }
        react('✅')
        return
      }

      const results = await tiktokSearch(text, evogbUrl, evogbKey, deliriusUrl)
      const valid = (results || []).filter((v) => v && v.hd).slice(0, MAX_RESULTS)
      if (!valid.length) {
        react('❌')
        return msg.reply(box('𝗘𝗥𝗥𝗢𝗥', `No se encontraron resultados para *${clip(text, 60)}*.`))
      }

      const medias = valid.map((v) => ({
        type: 'video',
        data: { url: v.hd },
        caption:
          `${head('𝗧𝗜𝗞𝗧𝗢𝗞')}\n\n` +
          `♬˚₊‧⋆｡˚ *${clip(v.title, 140) || 'Sin título'}* ˚｡⋆‧₊˚♬\n\n` +
          `${row('❖', 'ᴀᴜᴛᴏʀ', `${v.author?.nickname || 'Desconocido'}${v.author?.username ? ` @${v.author.username}` : ''}`)}\n` +
          `${row('ⴵ', 'ᴅᴜʀᴀᴄɪóɴ', v.duration || 'N/A')}\n` +
          `${row('❀', 'ʟɪᴋᴇs', num(v.like))}\n` +
          `${row('♫', 'ᴠɪsᴛᴀs', num(v.play))}\n` +
          `${row('✿', 'ᴀᴜᴅɪᴏ', clip(v.music?.title, 60) || 'Sonido original')}`
      }))

      if (medias.length === 1) {
        await sock.sendMessage(chatId, { video: { url: medias[0].data.url }, caption: medias[0].caption }, options)
      } else {
        await sock.sendAlbumMessage(chatId, medias, { quoted: msg })
      }
      react('✅')
    } catch (e) {
      console.error('[tiktok]', e?.message || e)
      react('❌')
      await msg.reply(box('𝗘𝗥𝗥𝗢𝗥', 'No se pudo completar la descarga, intenta de nuevo.'))
    }
  },
}
