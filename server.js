const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { Readable } = require('stream');
const DATA = process.env.DATA_DIR || './data', DB = path.join(DATA, 'db.json');
fs.mkdirSync(DATA, { recursive: true });
let db = { playlists: [], channels: [] };
try { db = JSON.parse(fs.readFileSync(DB, 'utf8')); } catch {}
let dbVer = 0;
const save = () => { dbVer++; fs.writeFileSync(DB, JSON.stringify(db)); };
db.settings ||= {}; db.favOrder ||= []; db.removed ||= [];
{ let fixed = 0;
  for (const c of db.channels) if (/(Chrome\/\d|Gecko\)|Safari\/)/.test(c.name) && c.name.includes(',')) { c.name = c.name.slice(c.name.lastIndexOf(',') + 1).trim() || c.name; fixed++; }
  if (fixed) { save(); console.log('Поправени имена:', fixed); } }
process.on('uncaughtException', e => console.error('uncaught:', e && e.message));
process.on('unhandledRejection', e => console.error('unhandled:', e && e.message));
const DEFAULT_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const uid = () => crypto.randomBytes(6).toString('hex');
const send = (res, c, o) => {
  const body = Buffer.from(JSON.stringify(o)), h = { 'content-type': 'application/json' };
  if (body.length > 65536 && /\bgzip\b/.test((res.req && res.req.headers['accept-encoding']) || '')) { res.writeHead(c, { ...h, 'content-encoding': 'gzip' }); return res.end(require('zlib').gzipSync(body)); }
  res.writeHead(c, h); res.end(body);
};
const readBody = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } }); });

// Парсване на M3U: всички атрибути, user-agent (атрибут, #EXTVLCOPT или |User-Agent=), url-tvg от заглавието
function parseM3U(text) {
  const out = []; let cur = null, epgUrl = ''; const re = /([\w-]+)="([^"]*)"/g;
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim(); if (!l) continue;
    if (l.startsWith('#EXTM3U')) { const m = l.match(/(?:url-tvg|x-tvg-url)="([^"]+)"/i); if (m && !epgUrl) epgUrl = m[1].trim(); }
    else if (l.startsWith('#EXTINF')) {
      const attrs = {};
      const rest = l.replace(re, (_, k, v) => { attrs[k] = v; return ''; });
      const name = rest.slice(rest.lastIndexOf(',') + 1).trim();
      let ua = attrs['http-user-agent'] || attrs['user-agent'] || '';
      if (!ua) { const m = /user-agent=["']?(.*?)["']?\s*,[^,]*$/i.exec(l); if (m) ua = m[1].split(/\s+[\w-]+="/)[0].trim(); }
      cur = { name: name || attrs['tvg-name'] || 'Без име', logo: attrs['tvg-logo'] || '', group: attrs['group-title'] || '', tvgId: attrs['tvg-id'] || '', ua, attrs, radio: (/^true$/i.test(attrs.radio || '') || /(^|[\s;,_-])(radio|радио)($|[\s;,_-])/i.test(attrs['group-title'] || '')) || undefined };
    } else if (/^#EXTVLCOPT:http-user-agent=/i.test(l) && cur) cur.ua = l.slice(l.indexOf('=') + 1).trim();
    else if (l.startsWith('#EXTGRP:') && cur && !cur.group) cur.group = l.slice(8).trim();
    else if (l[0] !== '#') {
      let u = l, ua = cur ? cur.ua : '';
      const bar = l.indexOf('|');
      if (bar > 0) {
        u = l.slice(0, bar);
        for (const kv of l.slice(bar + 1).split('&')) { const i = kv.indexOf('='); if (i > 0 && /^user-agent$/i.test(kv.slice(0, i))) { try { ua = decodeURIComponent(kv.slice(i + 1)); } catch { ua = kv.slice(i + 1); } } }
      }
      out.push(cur ? { ...cur, url: u, ua } : { name: u.split('/').pop(), url: u, logo: '', group: '', tvgId: '', ua, attrs: {} });
      cur = null;
    }
  }
  out.epg = epgUrl;
  return out;
}

// ---------- Настройки, подредба, премахване ----------
const cfg = () => ({ sort: db.settings.sort || 'orig', healthOn: db.settings.healthOn ?? HEALTH_ON, conc: db.settings.conc || HEALTH_CONC, days: db.settings.days || HEALTH_DAYS, deep: db.settings.deep ?? true, autoRemove: db.settings.autoRemove || 0 });
const coll = new Intl.Collator('bg');
let sortedCache = { ver: -1, mode: '', list: [] };
function sortedChannels() {
  const mode = cfg().sort;
  if (sortedCache.ver === dbVer && sortedCache.mode === mode) return sortedCache.list;
  const pi = new Map(db.playlists.map((p, i) => [p.id, i])), list = [...db.channels], pix = c => pi.has(c.playlistId) ? pi.get(c.playlistId) : -1;
  if (mode === 'name') list.sort((a, b) => coll.compare(a.name, b.name));
  else list.sort((a, b) => (pix(a) - pix(b)) || ((a.o ?? 0) - (b.o ?? 0)));
  sortedCache = { ver: dbVer, mode, list }; return list;
}
function favoritesList() {
  const idx = new Map(db.favOrder.map((u, i) => [u, i])), seen = new Set(), out = [];
  for (const c of sortedChannels()) if (c.favorite && !seen.has(c.url)) { seen.add(c.url); out.push(c); }
  return out.sort((a, b) => (idx.has(a.url) ? idx.get(a.url) : 1e9) - (idx.has(b.url) ? idx.get(b.url) : 1e9));
}
function removeUrls(set) {
  const have = new Set(db.removed), fromPl = new Set(db.channels.filter(c => c.playlistId && set.has(c.url)).map(c => c.url));
  for (const u of fromPl) if (!have.has(u)) db.removed.push(u);
  db.channels = db.channels.filter(c => !set.has(c.url)); db.favOrder = db.favOrder.filter(u => !set.has(u)); save();
}
const STD_ATTRS = new Set(['tvg-id', 'tvg-logo', 'tvg-name', 'group-title', 'http-user-agent', 'user-agent']);
const slimAttrs = a => Object.fromEntries(Object.entries(a || {}).filter(([k]) => !STD_ATTRS.has(k)));

function importPl(pl, text) {
  const items = parseM3U(text);
  if (!items.length) throw new Error('Не са намерени канали във файла');
  db.removed ||= []; const gone = new Set(db.removed);
  const old = new Set(db.channels.filter(c => c.playlistId === pl.id).map(c => c.url));
  const fav = new Set(db.channels.filter(c => c.favorite).map(c => c.url)), tx = new Set(db.channels.filter(c => c.transcode).map(c => c.url));
  const ep = new Map(db.channels.filter(c => c.epgId).map(c => [c.url, c.epgId]));
  const hs = new Map(db.channels.filter(c => c.chk || c.bad).map(c => [c.url, { bad: c.bad, badSrc: c.badSrc, chk: c.chk, fails: c.fails }]));
  db.channels = db.channels.filter(c => c.playlistId !== pl.id);
  const seen = new Set(); let skipped = 0, added = 0;
  items.forEach((i, idx) => {
    if (gone.has(i.url) || seen.has(i.url)) { skipped++; return; } seen.add(i.url);
    if (!old.has(i.url)) added++;
    db.channels.push({ id: uid(), playlistId: pl.id, o: idx, favorite: fav.has(i.url), transcode: tx.has(i.url), ...(ep.has(i.url) ? { epgId: ep.get(i.url) } : {}), ...(hs.get(i.url) || {}), ...i, attrs: slimAttrs(i.attrs) });
  });
  const removed = [...old].filter(u => !seen.has(u)).length;
  if (items.epg && !pl.epg) pl.epg = items.epg;
  pl.updated = pl.checkedAt = Date.now(); pl.last = { t: pl.updated, added, removed };
  save(); loadEpg().catch(() => {}); if (cfg().healthOn) setTimeout(() => healthRun().catch(() => {}), 5000);
  return { n: seen.size, skipped, added, removed };
}

const getText = async url => { const r = await fetch(url, { headers: { 'user-agent': DEFAULT_UA }, signal: AbortSignal.timeout(60000) }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); };


// Автоматично обновяване на списъците с адрес (по подразбиране на всеки 24 ч.)
const AUTO_HOURS = Number(process.env.AUTO_UPDATE_HOURS ?? 24); let autoBusy = false;
async function autoUpdate(force) {
  if (autoBusy) return; autoBusy = true;
  try {
    for (const pl of [...db.playlists]) {
      if (!pl.url || pl.auto === false) continue;
      if (!force && Date.now() - (pl.checkedAt || 0) < AUTO_HOURS * 3600e3) continue;
      pl.checkedAt = Date.now();
      try { importPl(pl, await getText(pl.url)); } catch (e) { pl.last = { t: Date.now(), error: e.message }; save(); console.error('Автообновяване', pl.name, e.message); }
      await new Promise(r => setTimeout(r, 1000));
    }
  } finally { autoBusy = false; }
}


const activeHosts = new Map();
const holdHost = (url, res) => {
  let h; try { h = new URL(url).host; } catch { return; }
  activeHosts.set(h, (activeHosts.get(h) || 0) + 1);
  res.on('close', () => { const n = (activeHosts.get(h) || 1) - 1; n ? activeHosts.set(h, n) : activeHosts.delete(h); });
};
// ---------- Проверка на каналите: неработещите се отбелязват с червено „!“ ----------
const HEALTH_ON = (process.env.HEALTH_CHECK ?? '1') !== '0', HEALTH_CONC = Number(process.env.HEALTH_CONCURRENCY || 8), HEALTH_DAYS = Number(process.env.HEALTH_RECHECK_DAYS || 7);
let health = { running: false, done: 0, total: 0, bad: 0, force: false };
const hget = u => fetch(u, { headers: { 'user-agent': DEFAULT_UA }, signal: AbortSignal.timeout(10000), redirect: 'follow' });
const stMsg = st => st === 403 || st === 451 ? 'блокиран (HTTP ' + st + ')' : 'HTTP ' + st;
const failMsg = e => { const c = e.cause && (e.cause.code || e.cause.message); return e.name === 'TimeoutError' ? 'няма отговор (10 сек.)' : c === 'ENOTFOUND' ? 'домейнът не съществува' : c === 'ECONNREFUSED' ? 'връзката е отказана' : (c || e.message); };
async function firstChunk(r) { const rd = r.body.getReader(), { value } = await rd.read(); rd.cancel().catch(() => {}); return value ? Buffer.from(value) : Buffer.alloc(0); }
const drop = r => r.body && r.body.cancel().catch(() => {});
async function checkHls(text, base, depth) {   // HLS: списък → (вариант) → първи сегмент
  const lines = text.split(/\r?\n/).map(l => l.trim());
  if (!lines[0] || !lines[0].startsWith('#EXTM3U')) return 'невалиден HLS списък';
  const uris = lines.filter(l => l && l[0] !== '#'); if (!uris.length) return 'празен HLS списък';
  const abs = new URL(uris[0], base).href, r = await hget(abs);
  if (r.status >= 400) { drop(r); return (depth ? 'вариантът: ' : 'сегментите: ') + stMsg(r.status); }
  if (lines.some(l => l.startsWith('#EXT-X-STREAM-INF')) && depth < 2) return checkHls(await r.text(), r.url, depth + 1);
  return (await firstChunk(r)).length ? '' : 'празен сегмент';
}
async function checkOne(url, deep) {
  try {
    const r = await hget(url);
    if (r.status >= 400) { drop(r); return stMsg(r.status); }
    const type = (r.headers.get('content-type') || '').toLowerCase();
    if (/\.m3u8?(\?|$)/i.test(url) || /mpegurl/.test(type)) {
      const text = await r.text(); if (!text.includes('#EXTM3U')) return 'невалиден HLS списък';
      return deep ? await checkHls(text, r.url, 0) : '';
    }
    const b = await firstChunk(r);
    if (!b.length) return 'празен отговор';
    if (/text\/html/.test(type)) return 'не е поток (HTML страница)';
    return '';
  } catch (e) { return failMsg(e); }
}
const pendingRuns = [];
async function healthRun(opts = {}) {
  if (health.running) { if (opts.urls || opts.force) pendingRuns.push(opts); return; }
  const force = !!(opts.force || health.force), only = opts.urls || null, c0 = cfg();
  health = { running: true, done: 0, total: 0, bad: 0, force: false };
  try {
    const byUrl = new Map();
    for (const c of db.channels) if (/^https?:\/\//i.test(c.url) && (!only || only.has(c.url))) { let a = byUrl.get(c.url); if (!a) byUrl.set(c.url, a = []); a.push(c); }
    const stale = Date.now() - c0.days * 864e5;
    const todo = [...byUrl].filter(([, rs]) => force || !rs[0].chk || rs[0].chk < stale)
      .sort((a, b) => (b[1].some(x => x.favorite) - a[1].some(x => x.favorite)) || ((a[1][0].chk || 0) - (b[1][0].chk || 0)));
    health.total = todo.length;
    const hosts = new Map();
    for (const t of todo) { let h; try { h = new URL(t[0]).host; } catch { h = '?'; } let q = hosts.get(h); if (!q) { hosts.set(h, q = []); q.host = h; } q.push(t); }
    const queues = [...hosts.values()], busy = new Set(); let rr = 0, lastSave = Date.now();
    const next = () => { for (let k = 0; k < queues.length; k++) { const i = (rr + k) % queues.length, q = queues[i]; if (q.length && !busy.has(q) && !activeHosts.has(q.host)) { rr = i + 1; busy.add(q); return [q, q.shift()]; } } return null; };
    const worker = async () => {
      while (queues.some(q => q.length)) {
        const job = next(); if (!job) { await new Promise(r => setTimeout(r, 150)); continue; }
        const [q, [url, rs]] = job; let res = await checkOne(url, c0.deep);
        if (res && /^(блокиран|HTTP (403|429|5)|връзката е отказана|fetch failed|terminated|other side closed)/i.test(res)) { await new Promise(r => setTimeout(r, 2500)); res = await checkOne(url, c0.deep); }  // втори опит при временни откази
        busy.delete(q);   // най-много една заявка наведнъж към един хост
        for (const r of rs) { r.chk = Date.now(); if (res) { r.bad = res; r.badSrc = 'chk'; r.fails = (r.fails || 0) + 1; } else { r.fails = 0; if (r.badSrc === 'chk') { r.bad = ''; r.badSrc = ''; } } }
        health.done++; if (res) health.bad++;
        if (Date.now() - lastSave > 20000) { lastSave = Date.now(); save(); }
      }
    };
    await Promise.all(Array.from({ length: c0.conc }, worker));
    if (c0.autoRemove > 0) {
      const kill = new Set(db.channels.filter(c => c.playlistId && c.badSrc === 'chk' && (c.fails || 0) >= c0.autoRemove).map(c => c.url));
      if (kill.size) { removeUrls(kill); console.log('Автоматично премахнати неработещи канали:', kill.size); }
    }
    save(); console.log('Проверка на каналите: ' + health.done + ', неработещи: ' + health.bad);
  } finally { health.running = false; const nx = pendingRuns.shift(); if (nx) setImmediate(() => healthRun(nx).catch(() => {})); }
}

// ---------- EPG (XMLTV) ----------
const zlib = require('zlib');
const EPG_FILE = path.join(DATA, 'epg.json');
let epg = { updated: 0, index: {}, prog: {}, names: [] }, epgBusy = false, epgAgain = false, epgStatus = [];
try { epg = Object.assign(epg, JSON.parse(fs.readFileSync(EPG_FILE, 'utf8'))); } catch {}
// нормализиране на имена: кирилица -> латиница, без шум като HD, (Bulgaria), 1080p…
const CYR = Object.fromEntries('абвгдежзийклмнопрстуфхцчшщъьюя'.split('').map((c, i) => [c, ['a', 'b', 'v', 'g', 'd', 'e', 'zh', 'z', 'i', 'y', 'k', 'l', 'm', 'n', 'o', 'p', 'r', 's', 't', 'u', 'f', 'h', 'ts', 'ch', 'sh', 'sht', 'a', '', 'yu', 'ya'][i]]));
const NOISE = ['hd', 'sd', 'fhd', 'uhd', '4k', 'bulgaria', 'bulgary', 'bulgarian', 'bg', 'channel', 'television', 'televiziya', 'kanal', 'cee'];
const normBase = (n, dropTv) => String(n || '').toLowerCase().replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/[а-я]/g, c => CYR[c])
  .split(/[^a-z0-9]+/).filter(w => w && !NOISE.includes(w) && !(dropTv && w === 'tv') && !/^\d{3,4}p$/.test(w)).join('');
const normA = n => normBase(n, false), normB = n => normBase(n, true);
const idHead = t => t.split('@')[0].split('.')[0];
const chKeys = c => { const t = (c.tvgId || '').toLowerCase(); return [t, t.split('@')[0], idHead(t), normA(c.name), normB(c.name)].filter(k => k && k.length > 1); };
const epgUrls = () => [...new Set([...(process.env.EPG_URLS || '').split(','), ...db.playlists.flatMap(p => (p.epg || '').split(','))].map(x => x.trim()).filter(Boolean))];
// държава: от tvg-id (напр. bTV.bg@SD → bg) или от списъка (countries/bg.m3u, „bg-iptv-playlist“)
const ccOf = id => { const m = /\.([a-z]{2})(?:@|$)/.exec(String(id || '').toLowerCase()); return m ? m[1] : ''; };
const plCc = pid => { const p = db.playlists.find(x => x.id === pid); if (!p) return ''; const m = /countries\/([a-z]{2})\.m3u/i.exec(p.url || '') || /^([a-z]{2})-iptv/i.exec(p.name || ''); return m ? m[1].toLowerCase() : ''; };
const chCountry = c => ccOf(c.tvgId) || plCc(c.playlistId);
const epgCountry = id => String(id).startsWith('dirbg:') ? 'bg' : ccOf(id);
const compat = (c, id) => { const a = chCountry(c), b = epgCountry(id); return !a || !b || a === b; };   // BTV (Belarus) не взима програмата на bTV (България)
function epgKeyFor(c) {
  if (c.epgId && epg.prog[c.epgId]) return c.epgId;
  for (const k of chKeys(c)) for (const id of [].concat(epg.index[k] || [])) if (epg.prog[id] && compat(c, id)) return id;
  return null;
}
const unent = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
  e = e.toLowerCase(); if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1));
  return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e];
});
function xdate(s) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(?:\s*([+-])(\d{2})(\d{2}))?/.exec(s || '');
  if (!m) return 0;
  if (!m[7] && process.env.EPG_DEFAULT_TZ) return tzUtc(process.env.EPG_DEFAULT_TZ, +m[1], +m[2], +m[3], +m[4], +m[5]) + +(m[6] || 0) * 1000;   // време без отместване в XMLTV
  let t = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  if (m[7]) t -= (m[7] === '-' ? -1 : 1) * (m[8] * 60 + +m[9]) * 60000;
  return t;
}
// ---------- tv.dir.bg: програма от страниците на каналите (когато няма XMLTV) ----------
const DIRBG = process.env.DIRBG_BASE || 'https://tv.dir.bg';
const dget = async u => { const r = await fetch(u, { headers: { 'user-agent': DEFAULT_UA, 'accept-language': 'bg' }, signal: AbortSignal.timeout(30000) }); if (!r.ok) throw new Error(u + ' → HTTP ' + r.status); return r.text(); };
const htmlText = h => unent(h.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/&nbsp;/g, ' ').replace(/<\/?[a-z][^>]*>/gi, '\n')).split(/\n+/).map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
const sofiaUtc = (y, m, d, h, mi) => tzUtc('Europe/Sofia', y, m, d, h, mi);
function tzUtc(tz, y, m, d, h, mi) {
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(guess)).map(x => [x.type, x.value]));
  return guess - (Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute) - guess);
}
function parseDirBg(html) {
  const lines = htmlText(html), TM = /^(\d{2}):(\d{2})$/;
  let today = null;
  for (const l of lines) { const m = /(\d{2}):(\d{2})\s*\|\s*(\d{2})\.(\d{2})\.(\d{2})/.exec(l); if (m) { today = [2000 + +m[5], +m[4], +m[3]]; break; } }
  if (!today) { const [y, mo, d] = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Sofia' }).split('-').map(Number); today = [y, mo, d]; }
  const OFF = { 'Вчера': -1, 'Днес': 0, 'Утре': 1 }, raw = []; let sec = null, prev = -1, add = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l in OFF && lines.slice(i + 1, i + 5).some(x => TM.test(x))) { sec = OFF[l]; prev = -1; add = 0; continue; }
    const tm = TM.exec(l); if (sec === null || !tm || i === 0) continue;
    const title = lines[i - 1]; if (TM.test(title) || title in OFF) continue;
    const min = +tm[1] * 60 + +tm[2]; if (prev >= 0 && min < prev) add++; prev = min;
    raw.push({ off: sec + add, h: +tm[1], m: +tm[2], t: title });
  }
  const items = raw.map(x => ({ s: sofiaUtc(today[0], today[1], today[2] + x.off, x.h, x.m), t: x.t, d: '' })).sort((a, b) => a.s - b.s).filter((x, i, arr) => !i || x.s !== arr[i - 1].s);
  items.forEach((x, i) => { x.e = i + 1 < items.length ? items[i + 1].s : x.s + 3600e3; });
  return items;
}
const dirKeys = nm => { const ks = [normA(nm), normB(nm)]; for (const m of nm.matchAll(/\(([^)]*)\)/g)) { const alt = m[1].replace(/^\s*f\.?k\.?a\.?\s*/i, ''); ks.push(normA(alt), normB(alt)); } return ks.filter(k => k && k.length > 1); };
async function loadDirBg(wanted, index, prog, names, from, to) {
  const chans = new Map();
  for (const u of [DIRBG + '/channels', DIRBG + '/programa']) {
    try { for (const m of (await dget(u)).matchAll(/<a\b[^>]*href=["'][^"']*\/programa\/(\d+)["'][^>]*>([\s\S]*?)<\/a>/gi)) { const nm = htmlText(m[2]).join(' ').trim(); if (nm && !chans.has(m[1])) chans.set(m[1], nm); } }
    catch (e) { if (!chans.size && u.endsWith('/programa')) throw e; }
  }
  if (!chans.size) throw new Error('не намерих списък с канали');
  let matched = 0, npr = 0, fail = 0;
  for (const [id, nm] of chans) {
    names.set('dirbg:' + id, nm + ' (tv.dir.bg)');
    const keys = dirKeys(nm);
    if (!(keys.some(k => wanted.has(k)) || wanted.has('id:dirbg:' + id))) continue;
    matched++;
    try {
      const list = parseDirBg(await dget(DIRBG + '/programa/' + id)).filter(x => x.e >= from && x.s <= to);
      if (list.length) { prog['dirbg:' + id] = list; npr += list.length; for (const k of keys) { const a = (index[k] ??= []); if (!a.includes('dirbg:' + id)) a.push('dirbg:' + id); } } else fail++;
    } catch (e) { fail++; console.error('tv.dir.bg', id, e.message); }
    await new Promise(r => setTimeout(r, 400));
  }
  return chans.size + ' канала в tv.dir.bg, ' + matched + ' съвпадения с твоите канали, ' + npr + ' предавания' + (fail ? ', ' + fail + ' без данни' : '');
}

async function loadEpg() {
  if (epgBusy) { epgAgain = true; return; } epgBusy = true;
  try {
    const urls = epgUrls(); if (!urls.length) return;
    const wanted = new Set(); for (const c of db.channels) { for (const k of chKeys(c)) wanted.add(k); if (c.epgId) wanted.add('id:' + c.epgId.toLowerCase()); }
    const index = {}, prog = {}, names = new Map(), now = Date.now(), from = now - 3600e3, to = now + 48 * 3600e3, status = []; let ok = 0;
    for (const url of urls) {
      const st = { url, ok: false, msg: '' };
      if (url.startsWith(DIRBG)) {
        const wantedBg = new Set(); for (const c of db.channels) { const cc = chCountry(c); if (!cc || cc === 'bg') for (const k of chKeys(c)) wantedBg.add(k); if (c.epgId) wantedBg.add('id:' + c.epgId.toLowerCase()); }
        try { st.msg = await loadDirBg(wantedBg, index, prog, names, from, to); st.ok = true; ok++; } catch (e) { st.msg = e.message; console.error('tv.dir.bg', e.message); }
        status.push(st); continue;
      }
      try {
        const r = await fetch(url, { headers: { 'user-agent': DEFAULT_UA }, signal: AbortSignal.timeout(180000) });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        let buf = Buffer.from(await r.arrayBuffer()); if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
        const xml = buf.toString('utf8'); buf = null;
        const want = new Set(); let nch = 0, npr = 0;
        for (const m of xml.matchAll(/<channel\s+id="([^"]*)"[^>]*>([\s\S]*?)<\/channel>/g)) {
          nch++; const id = unent(m[1]), idl = id.toLowerCase(), keys = [idl, idl.split('@')[0], idHead(idl)]; let first = '';
          for (const d of m[2].matchAll(/<display-name[^>]*>([\s\S]*?)<\/display-name>/g)) { const dn = unent(d[1]).trim(); if (!first) first = dn; keys.push(normA(dn), normB(dn)); }
          if (!names.has(id)) names.set(id, first || id);
          if (keys.some(k => k && wanted.has(k)) || wanted.has('id:' + idl)) { want.add(id); for (const k of keys) if (k && k.length > 1) { const a = (index[k] ??= []); if (!a.includes(id)) a.push(id); } }
        }
        for (const m of xml.matchAll(/<programme\s+([^>]*)>([\s\S]*?)<\/programme>/g)) {
          const a = m[1], ch = /channel="([^"]*)"/.exec(a); if (!ch) continue;
          const cid = unent(ch[1]); if (!want.has(cid)) continue;
          const s0 = xdate((/start="([^"]*)"/.exec(a) || [])[1]), en = xdate((/stop="([^"]*)"/.exec(a) || [])[1]);
          if (!s0 || en < from || s0 > to) continue;
          const t = /<title[^>]*>([\s\S]*?)<\/title>/.exec(m[2]), d = /<desc[^>]*>([\s\S]*?)<\/desc>/.exec(m[2]);
          (prog[cid] ??= []).push({ s: s0, e: en, t: t ? unent(t[1]).trim() : '', d: d ? unent(d[1]).trim().slice(0, 400) : '' }); npr++;
        }
        st.ok = true; st.msg = nch + ' канала във файла, ' + want.size + ' съвпадения с твоите канали, ' + npr + ' предавания'; ok++;
      } catch (e) { st.msg = e.message + (e.cause ? ' (' + (e.cause.code || e.cause.message) + ')' : ''); console.error('EPG', url, st.msg); }
      status.push(st);
    }
    epgStatus = status;
    if (!ok) return;
    for (const k in prog) prog[k].sort((a, b) => a.s - b.s);
    epg = { updated: Date.now(), index, prog, names: [...names].slice(0, 30000).map(([id, name]) => ({ id, name })) };
    fs.writeFileSync(EPG_FILE, JSON.stringify(epg));
    console.log('EPG обновена:', Object.keys(prog).length, 'канала с програма');
  } finally { epgBusy = false; if (epgAgain) { epgAgain = false; setTimeout(() => loadEpg().catch(() => {}), 500); } }
}

const probeStreams = (src, ua) => new Promise(resolve => {
  const ff = require('child_process').spawn('ffprobe', ['-v', 'error', '-protocol_whitelist', 'http,https,tcp,tls,crypto', '-user_agent', ua, '-rw_timeout', '10000000', '-analyzeduration', '2500000', '-probesize', '2000000', '-show_entries', 'stream=codec_type,codec_name,width,height', '-of', 'json', src]);
  let o = '', e = ''; const t = setTimeout(() => ff.kill('SIGKILL'), 20000);
  ff.stdout.on('data', d => o += d); ff.stderr.on('data', d => e += d);
  ff.on('error', err => { clearTimeout(t); resolve({ error: err.message }); });
  ff.on('close', () => { clearTimeout(t); try { resolve({ streams: JSON.parse(o).streams || [], note: e.trim().slice(0, 300) }); } catch { resolve({ error: e.trim().slice(0, 300) || 'ffprobe без резултат' }); } });
});

// Разпознаване на кодеци (кеш за 6 часа) и решение дали браузърът ще може да го пусне директно
const codecCache = new Map(), ffLast = new Map();
async function codecs(src, ua) {
  const hit = codecCache.get(src); if (hit && Date.now() - hit.t < 6 * 3600e3) return hit;
  const st = (await probeStreams(src, ua)).streams || [];
  const V = st.find(s => s.codec_type === 'video'), A = st.find(s => s.codec_type === 'audio');
  const r = { ok: st.length > 0, v: V ? V.codec_name : '', a: A ? A.codec_name : '', h: V ? +V.height || 0 : 0, t: Date.now() };
  if (r.ok) codecCache.set(src, r);
  return r;
}
// Разпознаване на кодеци директно от PAT/PMT в MPEG-TS (за милисекунди, по същата връзка)
const TS_V = { 1: 'mpeg1video', 2: 'mpeg2video', 0x10: 'mpeg4', 0x1b: 'h264', 0x24: 'hevc', 0xea: 'vc1' }, TS_A = { 3: 'mp2', 4: 'mp2', 0x0f: 'aac', 0x11: 'aac_latm', 0x81: 'ac3', 0x87: 'eac3', 0x82: 'dts', 0x8a: 'dts' };
function tsStreams(buf) {
  let off = -1; for (let i = 0; i < 188 && i + 376 < buf.length; i++) if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47) { off = i; break; }
  if (off < 0) return null;
  const pmt = new Set(), secs = new Map();
  for (let p = off; p + 188 <= buf.length; p += 188) {
    if (buf[p] !== 0x47) continue;
    const pusi = buf[p + 1] & 0x40, pid = ((buf[p + 1] & 0x1f) << 8) | buf[p + 2], afc = (buf[p + 3] >> 4) & 3;
    if (!(afc & 1) || (pid !== 0 && !pmt.has(pid))) continue;
    let q = p + 4; if (afc & 2) q += 1 + buf[q];
    let pl = buf.subarray(q, p + 188);
    if (pusi) secs.set(pid, Buffer.from(pl.subarray(1 + pl[0]))); else if (secs.has(pid)) secs.set(pid, Buffer.concat([secs.get(pid), pl])); else continue;
    const sec = secs.get(pid); if (sec.length < 3) continue;
    const len = ((sec[1] & 0x0f) << 8) | sec[2]; if (sec.length < len + 3) continue;
    if (pid === 0) { for (let i = 8; i + 4 <= len - 1; i += 4) { const prog = (sec[i] << 8) | sec[i + 1]; if (prog) pmt.add(((sec[i + 2] & 0x1f) << 8) | sec[i + 3]); } secs.delete(0); }
    else {
      const res = []; let i = 12 + (((sec[10] & 0x0f) << 8) | sec[11]);
      while (i + 5 <= len - 1) { res.push({ type: sec[i], pid: ((sec[i + 1] & 0x1f) << 8) | sec[i + 2] }); i += 5 + (((sec[i + 3] & 0x0f) << 8) | sec[i + 4]); }
      return res;
    }
  }
  return null;
}
function streamInfo(st) {
  const V = st.find(x => TS_V[x.type]), A = st.find(x => TS_A[x.type]);
  return { ok: true, v: V ? TS_V[V.type] : '', a: A ? TS_A[A.type] : (st.some(x => x.type === 6) ? 'private' : ''), h: 0, t: Date.now() };
}

const needsTx = k => k.ok && ((k.v && k.v !== 'h264') || (k.a && !['aac', 'mp3'].includes(k.a)));

// ---------- Споделяне към VLC / Kodi: динамични M3U + XMLTV ----------
const xe = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const xd = t => new Date(t).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
const tvgOf = c => c.tvgId || ('tvp-' + c.id);
const uniqUrl = list => { const seen = new Set(); return list.filter(c => !seen.has(c.url) && seen.add(c.url)); };
const baseUrl = req => (process.env.PUBLIC_URL || ('http://' + (req.headers.host || 'localhost'))).replace(/\/+$/, '');
const q1 = t => String(t || '').replace(/["\r\n]+/g, ' ').trim();
function m3uText(list, epgUrl) {
  const out = ['#EXTM3U url-tvg="' + epgUrl + '" x-tvg-url="' + epgUrl + '"'];
  for (const c of list) {
    const a = ['tvg-id="' + q1(tvgOf(c)) + '"', 'tvg-name="' + q1(c.name) + '"', c.logo ? 'tvg-logo="' + q1(c.logo) + '"' : '', c.group ? 'group-title="' + q1(c.group) + '"' : '', c.radio ? 'radio="true"' : ''].filter(Boolean).join(' ');
    out.push('#EXTINF:-1 ' + a + ',' + q1(c.name));
    if (c.ua) out.push('#EXTVLCOPT:http-user-agent=' + q1(c.ua));
    out.push(c.url);
  }
  return out.join('\n') + '\n';
}
function epgXml(favOnly) {
  const from = Date.now() - 3600e3, seen = new Set(), chs = [], progs = [];
  for (const c of db.channels) {
    if (favOnly && !c.favorite) continue;
    const id = tvgOf(c); if (seen.has(id)) continue;
    const key = epgKeyFor(c), pr = key && epg.prog[key]; if (!pr) continue; seen.add(id);
    chs.push('<channel id="' + xe(id) + '"><display-name>' + xe(c.name) + '</display-name>' + (c.logo ? '<icon src="' + xe(c.logo) + '"/>' : '') + '</channel>');
    for (const x of pr) if (x.e >= from) progs.push('<programme start="' + xd(x.s) + '" stop="' + xd(x.e) + '" channel="' + xe(id) + '"><title>' + xe(x.t) + '</title>' + (x.d ? '<desc>' + xe(x.d) + '</desc>' : '') + '</programme>');
  }
  return '<?xml version="1.0" encoding="UTF-8"?>\n<tv generator-info-name="TV Плейър">\n' + chs.join('\n') + '\n' + progs.join('\n') + '\n</tv>\n';
}

// ---------- Онлайн радиа: каталог radio-browser.info + „сега звучи“ (ICY) ----------
let rbServers = { t: 0, list: [] };
async function rbBases() {
  if (process.env.RADIO_API) return [process.env.RADIO_API.replace(/\/+$/, '')];
  if (!rbServers.list.length || Date.now() - rbServers.t > 3600e3) {
    try { const j = await (await fetch('https://all.api.radio-browser.info/json/servers', { headers: { 'user-agent': 'tvplayer/1.0' }, signal: AbortSignal.timeout(8000) })).json(); rbServers = { t: Date.now(), list: [...new Set(j.map(x => 'https://' + x.name))] }; } catch {}
  }
  const l = rbServers.list.length ? rbServers.list : ['https://de1.api.radio-browser.info', 'https://de2.api.radio-browser.info', 'https://nl1.api.radio-browser.info', 'https://at1.api.radio-browser.info'];
  return [...l].sort(() => Math.random() - 0.5);
}
async function rbGet(path) {
  let err;
  for (const b of (await rbBases()).slice(0, 4)) {
    try { const r = await fetch(b + path, { headers: { 'user-agent': 'tvplayer/1.0' }, signal: AbortSignal.timeout(10000) }); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); } catch (e) { err = e; }
  }
  throw new Error('Каталогът на радиата не отговаря (' + (err && err.message) + ')');
}
async function icyTitle(url) {
  const r = await fetch(url, { headers: { 'icy-metadata': '1', 'user-agent': DEFAULT_UA }, signal: AbortSignal.timeout(12000), redirect: 'follow' });
  const mi = +r.headers.get('icy-metaint'); if (!r.ok || !mi) { drop(r); return ''; }
  const rd = r.body.getReader(); let buf = Buffer.alloc(0);
  try {
    while (buf.length < mi + 1 + 4081) {
      const { done, value } = await rd.read(); if (done) break; buf = Buffer.concat([buf, Buffer.from(value)]);
      if (buf.length > mi) { const len = buf[mi] * 16; if (buf.length >= mi + 1 + len) { const m = /StreamTitle='([\s\S]*?)';/.exec(buf.subarray(mi + 1, mi + 1 + len).toString('utf8')); return m ? m[1].trim() : ''; } }
    }
  } finally { rd.cancel().catch(() => {}); }
  return '';
}

// Прокси за потоци (решава CORS и mixed-content), пренаписва линковете в .m3u8
async function proxy(req, res, url, ua) {
  holdHost(url, res);
  try {
    const ac = new AbortController(); res.on('close', () => ac.abort());
    const h = { 'user-agent': ua || DEFAULT_UA }; if (req.headers.range) h.range = req.headers.range;
    const r = await fetch(url, { headers: h, redirect: 'follow', signal: ac.signal });
    const ct = r.headers.get('content-type') || '';
    if (/mpegurl/i.test(ct) || /\.m3u8?(\?|$)/i.test(url)) {
      const t = await r.text(), base = r.url;
      const rw = u => '/api/proxy?url=' + encodeURIComponent(new URL(u, base).href) + (ua ? '&ua=' + encodeURIComponent(ua) : '');
      const body = t.split('\n').map(l => {
        const s = l.trim(); if (!s) return l;
        return s[0] === '#' ? l.replace(/URI="([^"]+)"/g, (_, u) => `URI="${rw(u)}"`) : rw(s);
      }).join('\n');
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }); return res.end(body);
    }
    const hd = { 'content-type': ct || 'application/octet-stream' };
    for (const k of ['content-length', 'content-range', 'accept-ranges']) if (r.headers.get(k)) hd[k] = r.headers.get(k);
    res.writeHead(r.status, hd);
    const rs = Readable.fromWeb(r.body); rs.on('error', () => res.destroy()); res.on('error', () => {}); rs.pipe(res);
    res.on('close', () => { rs.destroy(); r.body.cancel().catch(() => {}); });
  } catch (e) { if (!res.headersSent && !res.destroyed) { res.writeHead(502); res.end(String(e)); } else res.destroy(); }
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), p = u.pathname, m = req.method;
  try {
    if (p === '/api/ffmsg') return send(res, 200, ffLast.get(u.searchParams.get('url') || '') || {});
    if (p === '/api/transcode') {
      // Транскодиране към фрагментиран MP4: браузърът го пуска с вградения плейър (без JS библиотеки)
      const src = u.searchParams.get('url') || '';
      if (!/^https?:\/\//i.test(src)) throw new Error('Невалиден адрес');
      holdHost(src, res);
      const ua = u.searchParams.get('ua') || DEFAULT_UA; let gone = false, ff = null, started = false;
      res.on('close', () => { gone = true; if (ff) ff.kill('SIGKILL'); }); res.on('error', () => {});
      const k = await codecs(src, ua); if (gone) return;
      const vCopy = k.v === 'h264';
      const vArgs = vCopy ? ['-c:v', 'copy'] : ['-vf', "yadif=deint=interlaced,scale=w='trunc(iw*sar/2)*2':h=ih,setsar=1,scale=w='if(gt(ih,720),-2,iw)':h='if(gt(ih,720),720,ih)'", '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-force_key_frames', 'expr:gte(t,n_forced*1)'];
      const aArgs = ['-c:a', 'aac', '-ac', '2', '-b:a', '128k'];
      console.log('[transcode] видео:', vCopy ? 'copy' : 'x264 (' + (k.v || '?') + ')', '| звук: aac (' + (k.a || '?') + ')', '|', src);
      const run = attempt => {
        let err = '';
        ff = require('child_process').spawn('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'http,https,tcp,tls,crypto', '-analyzeduration', '1500000', '-probesize', '1000000', '-fflags', '+genpts+nobuffer', '-user_agent', ua, '-i', src,
          '-map', '0:v:0?', '-map', '0:a:0?', ...vArgs, ...aArgs, '-flush_packets', '1', '-f', 'mp4', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
        ff.stderr.on('data', d => { err = (err + d).slice(-800); });
        ff.stdout.on('data', chunk => {
          if (gone) return;
          if (!started) { started = true; res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store' }); }
          if (!res.write(chunk)) { ff.stdout.pause(); res.once('drain', () => ff.stdout.resume()); }
        });
        ff.on('error', e => { err = e.message; });
        ff.on('close', code => {
          ffLast.set(src, { t: Date.now(), code, err: err.trim(), attempt, ok: started });
          if (err.trim()) console.error('[ffmpeg]', err.trim());
          if (gone) return;
          if (started) return res.end();
          if (attempt < 3) return setTimeout(() => { if (!gone) run(attempt + 1); }, 1500);
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }); res.end('ffmpeg: ' + (err.trim() || 'код ' + code));
        });
      };
      run(1); return;
    }
    if (p === '/api/kind') {
      const src = u.searchParams.get('url') || '', ua = u.searchParams.get('ua') || DEFAULT_UA;
      if (!/^https?:\/\//i.test(src)) throw new Error('Невалиден адрес');
      holdHost(src, res);
      const cached = codecCache.get(src), fresh = cached && Date.now() - cached.t < 6 * 3600e3 ? cached : null;
      const r = await fetch(src, { headers: { 'user-agent': ua }, signal: AbortSignal.timeout(12000), redirect: 'follow' });
      const type = (r.headers.get('content-type') || '').toLowerCase(), rd = r.body.getReader();
      let buf = Buffer.alloc(0), kind = 'ts', streams = null;
      try {
        const first = await rd.read(); if (first.value) buf = Buffer.from(first.value);
        const head = buf.subarray(0, 16).toString('latin1');
        if (!r.ok) kind = 'error';
        else if (/mpegurl/.test(type) || head.startsWith('#EXTM3U')) kind = 'hls';
        else if (/dash\+xml/.test(type) || /^<\?xml|^<MPD/.test(head)) kind = 'dash';
        else if (/^(video|audio)\/(mp4|webm|ogg)|^audio\//.test(type)) kind = 'file';
        if (kind === 'ts' && !fresh) {
          const t0 = Date.now();
          while (!(streams = tsStreams(buf)) && buf.length < 700000 && Date.now() - t0 < 5000) { const n = await rd.read(); if (n.done) break; buf = Buffer.concat([buf, Buffer.from(n.value)]); }
        }
      } finally { rd.cancel().catch(() => {}); }
      const out = { kind, type, status: r.status };
      if (kind === 'ts') {
        let k = fresh; if (!k && streams) { k = streamInfo(streams); codecCache.set(src, k); }
        if (!k) k = await codecs(src, ua);   // не е MPEG-TS или няма PMT → ffprobe
        Object.assign(out, { v: k.v, a: k.a, tx: needsTx(k) });
      }
      return send(res, 200, out);
    }
    if (p === '/api/probe') {
      const src = u.searchParams.get('url') || '', ua = u.searchParams.get('ua') || DEFAULT_UA;
      if (!/^https?:\/\//i.test(src)) throw new Error('Невалиден адрес');
      const out = {};
      try {
        const r = await fetch(src, { headers: { 'user-agent': ua }, signal: AbortSignal.timeout(10000), redirect: 'follow' });
        out.status = r.status; out.type = r.headers.get('content-type') || '';
        const rd = r.body.getReader(), { value } = await rd.read(); out.sync = !!value && value[0] === 0x47; rd.cancel().catch(() => {});
      } catch (e) { out.fetchError = e.message + (e.cause ? ' (' + (e.cause.code || e.cause.message) + ')' : ''); }
      out.probe = await probeStreams(src, ua);
      return send(res, 200, out);
    }
    if (p === '/epg.xml') { res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'no-cache' }); return res.end(epgXml(u.searchParams.get('list') === 'favorites')); }
    let pm;
    if ((pm = p.match(/^\/playlist\/(favorites|all|group|radio)\.m3u$/)) || (pm = p.match(/^\/playlist\/p\/(\w+)\.m3u$/))) {
      const all = u.searchParams.get('all') === '1', k = pm[1], SC = sortedChannels(); let list;
      if (k === 'favorites') list = favoritesList();
      else if (k === 'all') list = uniqUrl(SC.filter(c => !c.radio && (all || !c.bad)));
      else if (k === 'radio') list = uniqUrl(SC.filter(c => c.radio && (all || !c.bad)));
      else if (k === 'group') { const g = u.searchParams.get('group') || ''; list = uniqUrl(SC.filter(c => c.group === g && (all || !c.bad))); }
      else list = uniqUrl(SC.filter(c => c.playlistId === k && (all || !c.bad)));
      const body = Buffer.from(m3uText(list, baseUrl(req) + '/epg.xml' + (k === 'favorites' ? '?list=favorites' : ''))), hd = { 'content-type': 'audio/x-mpegurl; charset=utf-8', 'cache-control': 'no-cache', 'content-disposition': 'inline; filename="' + (k === 'favorites' ? 'favorites' : 'channels') + '.m3u"' };
      if (body.length > 65536 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) { hd['content-encoding'] = 'gzip'; res.writeHead(200, hd); return res.end(require('zlib').gzipSync(body)); }
      res.writeHead(200, hd); return res.end(body);
    }
    if (p === '/api/share') return send(res, 200, { base: (process.env.PUBLIC_URL || '').replace(/\/+$/, '') });
    if (p === '/api/backup') { res.writeHead(200, { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="tvplayer-backup.json"' }); return res.end(JSON.stringify(db)); }
    if (p === '/api/restore' && m === 'POST') {
      const b = await readBody(req);
      if (!Array.isArray(b.playlists) || !Array.isArray(b.channels)) throw new Error('Невалиден файл за възстановяване');
      db = { playlists: b.playlists, channels: b.channels, removed: Array.isArray(b.removed) ? b.removed : [], favOrder: Array.isArray(b.favOrder) ? b.favOrder : [], settings: b.settings || {} }; save(); loadEpg().catch(() => {});
      return send(res, 200, { playlists: db.playlists.length, channels: db.channels.length });
    }
    if (p === '/api/proxy') return proxy(req, res, u.searchParams.get('url'), u.searchParams.get('ua') || '');
    if (p === '/api/epg' && m === 'GET') {
      const c = db.channels.find(i => i.id === u.searchParams.get('id')), key = c ? epgKeyFor(c) : null, now = Date.now();
      return send(res, 200, { updated: epg.updated, busy: epgBusy, hasEpg: epgUrls().length > 0, epgId: key, list: ((key && epg.prog[key]) || []).filter(x => x.e > now).slice(0, 14) });
    }
    if (p === '/api/epg/search') {
      const q0 = (u.searchParams.get('q') || '').toLowerCase().trim(), q = normA(q0);
      return send(res, 200, (epg.names || []).filter(n => n.name.toLowerCase().includes(q0) || n.id.toLowerCase().includes(q0) || (q && normA(n.name).includes(q))).slice(0, 15));
    }
    if (p === '/api/epg/status') return send(res, 200, { busy: epgBusy, updated: epg.updated, status: epgStatus, urls: epgUrls() });
    if (p === '/api/epg/refresh' && m === 'POST') { loadEpg().catch(() => {}); return send(res, 200, {}); }
    if (p === '/api/auto' && m === 'GET') return send(res, 200, { hours: AUTO_HOURS, busy: autoBusy });
    if (p === '/api/auto/run' && m === 'POST') { autoUpdate(true).catch(() => {}); return send(res, 200, {}); }
    if (p === '/api/removed/clear' && m === 'POST') { db.removed = []; save(); return send(res, 200, {}); }
    if (p === '/api/health' && m === 'GET') return send(res, 200, { on: cfg().healthOn, days: cfg().days, running: health.running, done: health.done, total: health.total, bad: health.bad, badTotal: new Set(db.channels.filter(c => c.bad).map(c => c.url)).size });
    if (p === '/api/health/run' && m === 'POST') { health.force = true; healthRun().catch(() => {}); return send(res, 200, {}); }
    if (p === '/api/bad') { const o = {}; for (const c of db.channels) if (c.bad) o[c.url] = c.bad; return send(res, 200, o); }
    if (p === '/api/settings') {
      if (m === 'POST') {
        const b = await readBody(req), st = db.settings;
        if (b.sort === 'orig' || b.sort === 'name') st.sort = b.sort;
        if ('healthOn' in b) st.healthOn = !!b.healthOn; if ('deep' in b) st.deep = !!b.deep;
        if ('conc' in b) st.conc = Math.max(1, Math.min(32, +b.conc || 8)); if ('days' in b) st.days = Math.max(1, Math.min(90, +b.days || 7)); if ('autoRemove' in b) st.autoRemove = Math.max(0, Math.min(20, +b.autoRemove || 0));
        save();
      }
      return send(res, 200, cfg());
    }
    if (p === '/api/favorites' && m === 'GET') return send(res, 200, favoritesList().map(c => ({ id: c.id, name: c.name, group: c.group, url: c.url, bad: c.bad || '' })));
    if (p === '/api/favorites/order' && m === 'POST') { const b = await readBody(req); db.favOrder = (Array.isArray(b.urls) ? b.urls : []).map(String); save(); return send(res, 200, {}); }
    if (p === '/api/bad/list') { const seen = new Set(), out = []; for (const c of sortedChannels()) if (c.bad && !seen.has(c.url)) { seen.add(c.url); out.push({ id: c.id, name: c.name, group: c.group, url: c.url, bad: c.bad, fails: c.fails || 0, own: !!c.playlistId }); } return send(res, 200, out); }
    if (p === '/api/bad/action' && m === 'POST') {
      const b = await readBody(req), set = b.all ? new Set(db.channels.filter(c => c.bad).map(c => c.url)) : new Set(Array.isArray(b.urls) ? b.urls : []);
      if (b.action === 'remove') removeUrls(set);
      else if (b.action === 'clear') { for (const c of db.channels) if (set.has(c.url)) { c.bad = ''; c.badSrc = ''; c.fails = 0; c.chk = Date.now(); } save(); }
      else if (b.action === 'recheck') { for (const c of db.channels) if (set.has(c.url)) c.chk = 0; healthRun({ urls: set, force: true }).catch(() => {}); }
      else throw new Error('непознато действие');
      return send(res, 200, { n: set.size });
    }
    if (p === '/api/radio/search') {
      const q = new URLSearchParams({ hidebroken: 'true', order: 'clickcount', reverse: 'true', limit: String(Math.min(100, +u.searchParams.get('limit') || 60)) });
      for (const [k, v] of [['name', 'name'], ['cc', 'countrycode'], ['tag', 'tag']]) if (u.searchParams.get(k)) q.set(v, u.searchParams.get(k));
      const list = await rbGet('/json/stations/search?' + q);
      return send(res, 200, list.filter(x => x.url_resolved || x.url).map(x => ({ uuid: x.stationuuid, name: String(x.name || '').trim(), url: x.url_resolved || x.url, logo: x.favicon || '', tags: x.tags || '', country: x.country || '', cc: x.countrycode || '', codec: x.codec || '', bitrate: x.bitrate || 0 })));
    }
    if (p === '/api/radio/add' && m === 'POST') {
      const b = await readBody(req), have = new Set(db.channels.map(c => c.url)); let n = 0;
      for (const x of (Array.isArray(b.stations) ? b.stations : [b])) {
        if (!x || !/^https?:\/\//i.test(x.url || '') || have.has(x.url)) continue; have.add(x.url); n++;
        db.channels.push({ id: uid(), playlistId: null, o: 0, favorite: false, transcode: false, radio: true, name: String(x.name || 'Радио').slice(0, 120), url: x.url, logo: x.logo || '', group: 'Радио' + (x.country ? ' · ' + x.country : ''), tvgId: '', ua: '', attrs: {}, meta: [x.country, String(x.tags || '').split(',').slice(0, 3).join(', '), x.bitrate ? x.bitrate + ' kbps ' + String(x.codec || '') : ''].filter(Boolean).join(' · ') });
      }
      if (n) save(); return send(res, 200, { n });
    }
    if (p === '/api/radio/now') { try { return send(res, 200, { title: await icyTitle(u.searchParams.get('url') || '') }); } catch { return send(res, 200, { title: '' }); } }
    if (p === '/api/data') return send(res, 200, { playlists: db.playlists, channels: sortedChannels(), favOrder: db.favOrder, settings: cfg() });
    let x;
    if (p === '/api/playlists' && m === 'POST') {
      const b = await readBody(req);
      const text = b.content || await getText(b.url);
      const pl = { id: uid(), name: b.name || (b.url ? new URL(b.url).hostname : 'Плейлист'), url: b.url || '', epg: (b.epg || '').trim(), auto: !!b.url, updated: Date.now() };
      db.playlists.push(pl);
      try { return send(res, 200, importPl(pl, text)); } catch (e) { db.playlists.pop(); throw e; }
    }
    if ((x = p.match(/^\/api\/playlists\/(\w+)\/move$/)) && m === 'POST') {
      const b = await readBody(req), i = db.playlists.findIndex(q => q.id === x[1]), j = i + (+b.dir < 0 ? -1 : 1);
      if (i < 0 || j < 0 || j >= db.playlists.length) return send(res, 200, {});
      [db.playlists[i], db.playlists[j]] = [db.playlists[j], db.playlists[i]]; save(); return send(res, 200, {});
    }
    if ((x = p.match(/^\/api\/playlists\/(\w+)(\/refresh)?$/))) {
      const pl = db.playlists.find(i => i.id === x[1]); if (!pl) return send(res, 404, { error: 'not found' });
      if (x[2] && m === 'POST') { if (!pl.url) throw new Error('Този плейлист е качен като файл — няма адрес за обновяване'); return send(res, 200, importPl(pl, await getText(pl.url))); }
      if (m === 'PATCH') { const b = await readBody(req); if ('epg' in b) { pl.epg = String(b.epg || '').trim(); loadEpg().catch(() => {}); } if ('auto' in b) pl.auto = !!b.auto; save(); return send(res, 200, pl); }
      if (m === 'DELETE') { db.playlists = db.playlists.filter(i => i !== pl); db.channels = db.channels.filter(c => c.playlistId !== pl.id); save(); return send(res, 200, {}); }
    }
    if (p === '/api/channels' && m === 'POST') {
      const b = await readBody(req); if (!b.url) throw new Error('Липсва адрес на потока');
      const c = { id: uid(), playlistId: null, favorite: false, name: b.name || 'Без име', url: b.url, logo: b.logo || '', group: b.group || '', tvgId: '', attrs: {} };
      db.channels.push(c); save(); return send(res, 200, c);
    }
    if ((x = p.match(/^\/api\/channels\/(\w+)$/))) {
      const c = db.channels.find(i => i.id === x[1]); if (!c) return send(res, 404, { error: 'not found' });
      if (m === 'PATCH') { const b = await readBody(req); for (const i of db.channels.filter(i => i.url === c.url)) { if ('favorite' in b) i.favorite = !!b.favorite; if ('transcode' in b) i.transcode = !!b.transcode; if ('epgId' in b) i.epgId = String(b.epgId || ''); if ('aspect' in b) i.aspect = ['fill', 'cover'].includes(b.aspect) ? b.aspect : ''; if ('bad' in b) { i.bad = String(b.bad || '').slice(0, 120); i.badSrc = i.bad ? 'play' : ''; i.chk = Date.now(); } } if ('favorite' in b) { const k = db.favOrder.indexOf(c.url); if (b.favorite) { if (k < 0) db.favOrder.push(c.url); } else if (k >= 0) db.favOrder.splice(k, 1); }
        if ('epgId' in b) loadEpg().catch(() => {}); save(); return send(res, 200, c); }
      if (m === 'DELETE') { removeUrls(new Set([c.url])); return send(res, 200, {}); }
    }
    // статични файлове
    const f = path.join(__dirname, 'public', p === '/' ? 'index.html' : path.normalize(p).replace(/^(\.\.[\/\\])+/, ''));
    if (fs.existsSync(f) && fs.statSync(f).isFile()) {
      res.writeHead(200, { 'content-type': f.endsWith('.html') ? 'text/html; charset=utf-8' : 'application/octet-stream' });
      return fs.createReadStream(f).pipe(res);
    }
    res.writeHead(404); res.end('Not found');
  } catch (e) { send(res, 400, { error: e.message }); }
}).listen(process.env.PORT || 8080, () => console.log('TV Плейър: http://localhost:' + (process.env.PORT || 8080)));

setTimeout(() => loadEpg().catch(() => {}), 5000);
setInterval(() => loadEpg().catch(() => {}), 6 * 3600e3);
if (AUTO_HOURS > 0) { setTimeout(() => autoUpdate(false).catch(() => {}), 15000); setInterval(() => autoUpdate(false).catch(() => {}), 30 * 60 * 1000); }
setTimeout(() => cfg().healthOn && healthRun().catch(() => {}), 60000); setInterval(() => cfg().healthOn && healthRun().catch(() => {}), 6 * 3600e3);
