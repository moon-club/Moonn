import axios from 'axios';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';

const RE_URL = /(?:https?:\/\/)?(?:www\.|m\.|web\.|l\.)?facebook\.com\/[^\s<>"']+|fb\.watch\/[^\s<>"']+/i;
const RE_ID = /\/reel\/(\d+)|\/share\/(?:v|r|p)\/([a-zA-Z0-9_-]+)|[?&]v=(\d+)|\/videos\/(\d+)/;
const RE_SHORT = /\/share\/(?:v|r|p)\/|fb\.watch\//;
const RE_VIDEO_LINK = /\/reels?\/|\/share\/[rv]\/|\/videos?\/|\/watch\/?\?|\/stories\/|fb\.watch\/|[?&]v=\d+/i;
const RE_PAGE = /^https?:\/\/(?:(?:www|m|web|l)\.)?facebook\.com\/|^https?:\/\/fb\.watch\//i;
const COOLDOWN_MS = 15 * 1000;
const MAX_ITEMS = 10;
const MAX_BUFFER = 800 * 1024 * 1024;
const DOC_LIMIT = 100 * 1024 * 1024;
const DOC_CMDS = new Set(['fbdoc']);
const TMP_DIR = path.join(process.cwd(), 'tmp', 'fb-tmp');
const TMP_TTL = 60 * 60 * 1000;
const DOWNLOAD_TOTAL_MS = 10 * 60 * 1000;
const MIME_IMG = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };

const HDR = {
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'accept-language': 'es-ES,es;q=0.9,en;q=0.8',
  'cache-control': 'no-cache',
  pragma: 'no-cache',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
  'sec-fetch-user': '?1',
  'upgrade-insecure-requests': '1',
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36'
};

const ENDPOINTS = [
  { path: '/dl/v3/facebook', timeout: 25000 },
  { path: '/dl/v2/facebook', timeout: 15000 },
  { path: '/dl/facebook', timeout: 15000 }
];

const LIST_KEYS = ['media', 'medias', 'items', 'images', 'photos', 'fotos', 'imagenes', 'videos', 'carousel', 'attachments', 'album', 'files', 'urls', 'results'];

const cooldowns = new Map();

const head = (t) => `♫₊˚｡･:*:･ﾟ★ ${t} ★ﾟ･:*:･｡˚₊♬`;
const row = (sym, label, value) => `${sym}⋆˚₊‧✧ ${label} ⟢ \`${value}\``;
const box = (title, text) => `${head(title)}\n\n✦⋆˚₊‧ ${text}`;
const clip = (t, n) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, n);

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function onCooldown(userId) {
  const now = Date.now();
  if (cooldowns.size > 500) {
    for (const [k, t] of cooldowns) {
      if (now - t >= COOLDOWN_MS) cooldowns.delete(k);
    }
  }
  const left = COOLDOWN_MS - (now - (cooldowns.get(userId) || 0));
  if (left > 0) return Math.ceil(left / 1000);
  cooldowns.set(userId, now);
  return 0;
}

const unesc = s => String(s || '')
  .replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
  .replace(/\\\//g, '/');

const decodeHtml = s => String(s || '')
  .replace(/&amp;/g, '&')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
  .replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'")
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&nbsp;/g, ' ')
  .trim();

const fbRequest = async (url, { headers = {}, timeout = 15000 } = {}) => {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { ...HDR, ...headers },
    signal: AbortSignal.timeout(timeout)
  });
  const body = await res.text();
  return { status: res.status, url: res.url, body };
};

const parseVideo = (h, id) => {
  const c = id && h.includes(`"id":"${id}"`)
    ? h.slice(h.indexOf(`"id":"${id}"`), h.indexOf(`"id":"${id}"`) + 25000)
    : h;

  const m = re => (c.match(re) || h.match(re))?.[1];

  return decodeHtml(unesc(
    m(/"browser_native_hd_url":"((?:\\.|[^"\\])+)"/) ||
    m(/"browser_native_sd_url":"((?:\\.|[^"\\])+)"/) ||
    ''
  ));
};

const resolveUrl = async (inputUrl) => {
  let currentUrl = inputUrl.startsWith('http') ? inputUrl : `https://${inputUrl}`;
  if (RE_SHORT.test(currentUrl)) {
    try {
      const res = await fbRequest(currentUrl);
      if (res?.url) currentUrl = res.url;
    } catch {}
  }
  return currentUrl;
};

const getFromScraper = async (url) => {
  try {
    const realUrl = await resolveUrl(url);
    const idMatch = realUrl.match(RE_ID);
    const id = idMatch ? idMatch.slice(1).find(Boolean) : null;

    const res = await fbRequest(realUrl);
    if (!res?.body) return null;

    const videoUrl = parseVideo(res.body, id);
    if (!videoUrl) return null;

    const ogTitle = res.body.match(/property="og:title" content="([^"]+)"/i)?.[1];
    const ogDesc = res.body.match(/property="og:description" content="([^"]+)"/i)?.[1];

    return {
      type: 'video',
      url: videoUrl,
      title: decodeHtml(ogDesc || ogTitle || 'Facebook Video'),
      resolution: res.body.includes('browser_native_hd_url') ? 'HD' : 'SD',
      format: 'mp4'
    };
  } catch {
    return null;
  }
};

const isMedia = (v) => typeof v === 'string' && /^https?:\/\//i.test(v) && !RE_PAGE.test(v);
const isImageUrl = (u) => /\.(jpe?g|png|webp|gif)(\?|$)/i.test(u);
const isVideoUrl = (u) => /\.(mp4|mov|webm|m4v)(\?|$)/i.test(u);

const typeOf = (kind, u) => {
  if (/video|reel|story|mp4/.test(kind)) return 'video';
  if (/image|photo|foto|imagen|jpe?g|png|webp/.test(kind)) return 'image';
  if (isImageUrl(u)) return 'image';
  if (isVideoUrl(u)) return 'video';
  return 'video';
};

const toItem = (x) => {
  if (isMedia(x)) return { type: typeOf('', x), url: x, resolution: '', format: '' };
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  const url = [x.hd, x.url, x.download, x.dl, x.video, x.image, x.src, x.link, x.media, x.sd].find(isMedia);
  if (!url) return null;
  const kind = String(x.type || x.kind || x.mimetype || x.mime || '').toLowerCase();
  const type = typeOf(kind, url);
  return {
    type,
    url,
    resolution: type === 'video' ? (x.hd ? 'HD' : (x.sd ? 'SD' : (x.quality || x.resolution || ''))) : '',
    format: x.format || ''
  };
};

const gather = (node, out, depth = 0) => {
  const push = (x) => {
    const it = toItem(x);
    if (it && !out.some(o => o.url === it.url)) out.push(it);
  };
  if (Array.isArray(node)) {
    node.forEach(push);
    return;
  }
  if (!node || typeof node !== 'object') return;
  if (depth < 2) {
    for (const k of LIST_KEYS) {
      if (node[k] && typeof node[k] === 'object') gather(node[k], out, depth + 1);
    }
  }
  if (!out.length) push(node);
};

const getFromApi = async (url) => {
  const apiUrl = String(global.APIs?.evogb?.url || 'https://api.evogb.org').replace(/\/$/, '');
  const apiKey = global.APIs?.evogb?.key;
  if (!apiKey) return null;

  const realUrl = await resolveUrl(url);

  for (const endpoint of ENDPOINTS) {
    let attempts = 0;
    while (attempts < 3) {
      try {
        const { data } = await axios.get(`${apiUrl}${endpoint.path}`, {
          params: { url: realUrl, key: apiKey },
          timeout: endpoint.timeout
        });

        if (data?.status === false) break;

        const res = data.result || data.data || data.resultados || data;
        const all = [];
        gather(res, all);

        if (all.length) {
          const info = Array.isArray(res) ? {} : res;
          const single = RE_VIDEO_LINK.test(url) || RE_VIDEO_LINK.test(realUrl);
          const list = single ? [all.find((i) => i.type === 'video') || all[0]] : all;
          if (single && all.length > 1) console.log(`[fb] ${endpoint.path} devolvió ${all.length} archivos para un enlace de video, se envía solo el primero`);
          return {
            items: list.slice(0, MAX_ITEMS),
            total: list.length,
            title: info.title || info.caption || info.descripcion || info.description || info.text || '',
            duration: info.duration || info.duracion || null
          };
        }
        break;
      } catch (e) {
        if (e.response?.status === 429) {
          attempts++;
          await delay((Number(e.response.headers['retry-after']) || 3) * 1000);
        } else {
          break;
        }
      }
    }
  }
  return null;
};

const clean = (t = '') => String(t).replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);

const extOf = (item) => {
  if (item.type === 'video') return 'mp4';
  const m = item.url.match(/\.(jpe?g|png|webp|gif)(?:\?|$)/i);
  return m ? m[1].toLowerCase().replace('jpeg', 'jpg') : 'jpg';
};

const probeSize = async (url) => {
  try {
    const res = await fetch(url, { method: 'HEAD', headers: { 'user-agent': HDR['user-agent'] }, signal: AbortSignal.timeout(6000) });
    const n = Number(res.headers.get('content-length'));
    if (res.ok && n > 0) return n;
  } catch {}
  try {
    const res = await fetch(url, { headers: { 'user-agent': HDR['user-agent'], range: 'bytes=0-0' }, signal: AbortSignal.timeout(6000) });
    const total = Number(String(res.headers.get('content-range') || '').split('/')[1]);
    try { await res.body?.cancel(); } catch {}
    if (total > 0) return total;
  } catch {}
  return null;
};

const fetchBuffer = async (url, limit = MAX_BUFFER, timeout = 120000) => {
  const res = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout,
    maxContentLength: limit,
    maxBodyLength: limit,
    headers: { 'user-agent': HDR['user-agent'] }
  });
  return Buffer.from(res.data);
};

let lastSweep = 0;

const sweepTmp = async () => {
  const now = Date.now();
  if (now - lastSweep < 60000) return;
  lastSweep = now;
  try {
    for (const n of await fsp.readdir(TMP_DIR)) {
      const f = path.join(TMP_DIR, n);
      const st = await fsp.stat(f).catch(() => null);
      if (st?.isFile() && now - st.mtimeMs > TMP_TTL) await fsp.rm(f, { force: true });
    }
  } catch {}
};

const downloadToFile = async (url, ext, limit = MAX_BUFFER) => {
  await fsp.mkdir(TMP_DIR, { recursive: true });
  const file = path.join(TMP_DIR, `${Date.now()}-${randomBytes(4).toString('hex')}.${ext}`);
  const res = await axios.get(url, {
    responseType: 'stream',
    timeout: 30000,
    signal: AbortSignal.timeout(DOWNLOAD_TOTAL_MS),
    headers: { 'user-agent': HDR['user-agent'] }
  });
  const mb = (n) => (n / 1048576).toFixed(0);
  const declared = Number(res.headers?.['content-length']);
  if (declared > limit) {
    res.data.destroy();
    throw new Error(`el archivo pesa ${mb(declared)} MB y supera el límite de ${mb(limit)} MB`);
  }
  let received = 0;
  const counter = new Transform({
    transform(chunk, _, cb) {
      received += chunk.length;
      if (received > limit) return cb(new Error(`el archivo supera el límite de ${mb(limit)} MB`));
      cb(null, chunk);
    }
  });
  try {
    await pipeline(res.data, counter, fs.createWriteStream(file));
  } catch (e) {
    await fsp.rm(file, { force: true });
    throw e;
  }
  return file;
};

const sendItem = async (sock, chatId, item, caption, options, asDoc, name) => {
  const ext = extOf(item);
  const build = (media) => {
    const base = asDoc
      ? { document: media, mimetype: item.type === 'video' ? 'video/mp4' : (MIME_IMG[ext] || 'image/jpeg'), fileName: `${name}.${ext}` }
      : (item.type === 'video' ? { video: media, mimetype: 'video/mp4', fileName: 'fb.mp4' } : { image: media });
    return caption ? { ...base, caption } : base;
  };
  try {
    await sock.sendMessage(chatId, build({ url: item.url }), options);
    return;
  } catch (e) {
    console.error('[fb] envío por URL:', e?.message || e);
  }
  const file = await downloadToFile(item.url, ext);
  try {
    await sock.sendMessage(chatId, build({ url: file }), options);
  } finally {
    await fsp.rm(file, { force: true }).catch(() => {});
  }
};

const sendAll = async (sock, chatId, items, caption, options, asDoc, base) => {
  if (!asDoc && items.length > 1 && typeof sock.sendAlbumMessage === 'function') {
    const loaded = await Promise.allSettled(items.map((it) => fetchBuffer(it.url, DOC_LIMIT, 60000)));
    const files = [];
    loaded.forEach((r, i) => {
      if (r.status === 'fulfilled') files.push({ item: items[i], buffer: r.value });
      else console.error(`[fb] descarga ${i + 1}/${items.length}:`, r.reason?.message || r.reason);
    });
    if (files.length > 1) {
      try {
        const medias = files.map((f, i) => ({
          type: f.item.type === 'video' ? 'video' : 'image',
          data: f.buffer,
          caption: i === 0 ? caption : ''
        }));
        await sock.sendAlbumMessage(chatId, medias, options ? { ...options } : {});
        return files.length;
      } catch (e) {
        console.error('[fb] álbum:', e?.message || e);
      }
    }
  }
  let sent = 0;
  for (let i = 0; i < items.length; i++) {
    try {
      await sendItem(sock, chatId, items[i], caption, options, asDoc, items.length > 1 ? `${base} ${i + 1}` : base);
      caption = '';
      sent++;
    } catch (e) {
      console.error(`[fb] envío ${i + 1}/${items.length}:`, e?.message || e);
    }
  }
  return sent;
};

export default {
  command: ['fb', 'facebook', 'fbdl', 'fbdoc'],
  category: 'downloads',
  description: 'Descargar videos, reels, fotos y álbumes de Facebook; fbdoc los envía como documento.',
  run: async ({ msg, sock, args, usedPrefix, command, isOwner, isDev, isStaff }) => {
    const chatId = msg.chat;
    const options = String(chatId).endsWith('@newsletter') ? undefined : { quoted: msg };
    const react = (emoji) => sock.sendMessage(chatId, { react: { text: emoji, key: msg.key } }).catch(() => {});
    const prefix = usedPrefix || '#';

    const raw = (args || []).join(' ').trim();
    if (!raw) {
      return msg.reply(
        `${head('𝗙𝗔𝗖𝗘𝗕𝗢𝗢𝗞')}\n\n` +
        `✦⋆˚₊‧ Descarga videos, reels, fotos y álbumes de Facebook\n\n` +
        `${row('❖', 'ᴜsᴏ', `${prefix}${command} <enlace>`)}\n` +
        `${row('ⴵ', 'ᴇᴊᴇᴍᴘʟᴏ', `${prefix}${command} https://fb.watch/xxxx`)}\n` +
        `${row('❒', 'ᴅᴏᴄᴜᴍᴇɴᴛᴏ', `${prefix}fbdoc <enlace>`)}`
      );
    }

    const url = raw.match(RE_URL)?.[0];
    if (!url) return msg.reply(box('𝗘𝗥𝗥𝗢𝗥', 'El enlace es inválido, envía un link de Facebook válido.'));

    if (!(isOwner || isDev || isStaff)) {
      const wait = onCooldown(msg.sender || msg.key?.participant || chatId);
      if (wait) {
        return msg.reply(`${head('𝗘𝗦𝗣𝗘𝗥𝗔')}\n\n✦⋆˚₊‧ Vas muy rápido, espera un momento\n\n${row('ⴵ', 'ᴠᴜᴇʟᴠᴇ ᴇɴ', `${wait}s`)}`);
      }
    }

    sweepTmp();

    try {
      react('🕒');

      let data = await getFromApi(url);

      if (!data) {
        const s = await getFromScraper(url);
        if (s?.url) {
          data = {
            items: [{ type: 'video', url: s.url, resolution: s.resolution, format: s.format }],
            total: 1,
            title: s.title,
            duration: null
          };
        }
      }

      if (!data?.items?.length) {
        react('❌');
        return msg.reply(box('𝗘𝗥𝗥𝗢𝗥', 'No se pudo obtener el contenido del enlace.'));
      }

      const items = data.items;
      const first = items[0];
      const forceDoc = DOC_CMDS.has(String(command).toLowerCase());
      let autoDoc = false;
      if (!forceDoc && items.length === 1 && first.type === 'video') {
        const size = await probeSize(first.url);
        if (size && size > DOC_LIMIT) autoDoc = true;
      }
      const asDoc = forceDoc || autoDoc;
      const lines = [
        data.title ? row('✎', 'ᴛíᴛᴜʟᴏ', clip(data.title, 140)) : '',
        items.length > 1
          ? row('❖', 'ᴀʀᴄʜɪᴠᴏs', data.total > items.length ? `${items.length} de ${data.total}` : `${items.length}`)
          : (first.resolution ? row('♫', 'ᴄᴀʟɪᴅᴀᴅ', first.resolution) : ''),
        (items.length === 1 || asDoc) ? row('☆', 'ꜰᴏʀᴍᴀᴛᴏ', asDoc ? 'documento' : (first.type === 'video' ? (first.format || 'mp4') : 'imagen')) : '',
        data.duration ? row('ⴵ', 'ᴅᴜʀᴀᴄɪóɴ', data.duration) : '',
        `➩⋆˚₊‧✧ ᴇɴʟᴀᴄᴇ ⟢ ${url}`
      ].filter(Boolean);
      const caption = `${head('𝗙𝗔𝗖𝗘𝗕𝗢𝗢𝗞')}\n\n${lines.join('\n')}${autoDoc ? '\n\n> ✦ Pesa más de 100 MB, por eso va como documento.' : ''}`;

      const sent = await sendAll(sock, chatId, items, caption, options, asDoc, clean(data.title) || 'facebook');

      if (!sent) {
        react('❌');
        return msg.reply(box('𝗘𝗥𝗥𝗢𝗥', 'No se pudo completar la descarga, intenta de nuevo.'));
      }

      react('✅');
    } catch (e) {
      console.error('[fb]', e?.message || e);
      react('❌');
      return msg.reply(box('𝗘𝗥𝗥𝗢𝗥', 'No se pudo completar la descarga, intenta de nuevo.'));
    }
  }
};
