// Yodla so'z ilovasi: bot va server (Cloudflare Worker + D1)
// Kerak: BOT_TOKEN (Secret), DB (D1 baza), har daqiqalik cron "* * * * *". Ixtiyoriy: ADMIN_ID.
// Token kiritilgach, /setup manzilini bir marta oching: bot o'zi ulanadi.
const APP = "https://mustafoyevfirdavs8-alt.github.io/yodla/";
const ORIGIN = new URL(APP).origin;
const INBOX = "Mening so‘zlarim";
const LINE = /^(.+?)(?:\s+[-–—=:]\s*|\s*[–—=:\t]\s*)(.+)$/;
const DAY = 864e5, TZ = 5 * 36e5;
const today = () => Math.floor((Date.now() + TZ) / DAY);
const hourNow = () => new Date(Date.now() + TZ).getUTCHours();
const enc = new TextEncoder();
const esc = s => String(s ?? "").replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const nz = s => String(s).trim().toLowerCase().replace(/[’‘`]/g, "'").replace(/\s+/g, " ");
const rid = () => [...crypto.getRandomValues(new Uint8Array(10))].map(x => "abcdefghijkmnpqrstuvwxyz23456789"[x % 32]).join("");
const int = (v, lo, hi, d = lo) => { v = Math.round(Number(v)); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
const cut = (v, n) => (typeof v == "string" ? v : "").trim().slice(0, n);
class Err extends Error { constructor(code, m) { super(m || String(code)); this.code = code; this.why = m; } }

/* ---------------- baza ---------------- */
let ready = false;
async function ensure(db) {
  if (ready) return;
  await db.batch([
    `CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT, goal INTEGER DEFAULT 20, remind INTEGER DEFAULT 1, hour INTEGER DEFAULT 20, p TEXT DEFAULT '{}', days TEXT DEFAULT '{}', due TEXT DEFAULT '{}', v INTEGER DEFAULT 0, act INTEGER, joined INTEGER, rday INTEGER DEFAULT 0, blocked INTEGER DEFAULT 0)`,
    `CREATE INDEX IF NOT EXISTS u_rem ON users(hour, rday)`,
    `CREATE TABLE IF NOT EXISTS sets(id TEXT PRIMARY KEY, uid INTEGER, title TEXT, cards TEXT, shared INTEGER DEFAULT 0, inbox INTEGER DEFAULT 0, v INTEGER DEFAULT 0, t INTEGER)`,
    `CREATE INDEX IF NOT EXISTS s_uid ON sets(uid)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS s_inbox ON sets(uid) WHERE inbox = 1`,
    `CREATE TABLE IF NOT EXISTS saved(uid INTEGER, sid TEXT, PRIMARY KEY(uid, sid)) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS scores(sid TEXT, uid INTEGER, ms INTEGER, PRIMARY KEY(sid, uid)) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)`,
  ].map(q => db.prepare(q)));
  ready = true;
}
const touch = (db, u) => db.prepare(`INSERT INTO users(id, name, act, joined) VALUES(?1, ?2, ?3, ?3) ON CONFLICT(id) DO UPDATE SET name = ?2, act = ?3`).bind(u.id, cut(u.first_name, 40) || "Do‘st", today()).run();

// natija bitta qatorda ixcham saqlanadi: kalit -> [b, d, ok, no, s, t]
const unpack = a => ({ b: a[0], d: a[1], ok: a[2], no: a[3], s: a[4], t: a[5] });
const dueMap = p => { const m = {}; for (const k in p) if (p[k][0] >= 0) m[p[k][1]] = (m[p[k][1]] || 0) + 1; return m; };
// ikki qurilma bir vaqtda yozsa, biri ikkinchisini o'chirib yubormasligi uchun versiya tekshiriladi
async function edit(db, id, fn) {
  for (let i = 0; i < 5; i++) {
    const r = await db.prepare(`SELECT p, days, v FROM users WHERE id = ?`).bind(id).first(); if (!r) throw new Err(404);
    const p = JSON.parse(r.p), days = JSON.parse(r.days); fn(p, days);
    const w = await db.prepare(`UPDATE users SET p = ?, days = ?, due = ?, v = v + 1, act = ? WHERE id = ? AND v = ?`).bind(JSON.stringify(p), JSON.stringify(days), JSON.stringify(dueMap(p)), today(), id, r.v).run();
    if (w.meta.changes) return;
  }
  throw new Err(409);
}
const drop = (db, id, test) => edit(db, id, p => { for (const k in p) if (test(k)) delete p[k]; });
function putItem(p, k, r) {
  k = cut(k, 160); if (!k || !r || (!p[k] && Object.keys(p).length >= 15000)) return;
  const t = int(r.t, 0, Date.now(), 0); if (p[k] && p[k][5] > t) return;
  p[k] = [int(r.b, -1, 5, -1), int(r.d, 0, today() + 40, 0), int(r.ok, 0, 1e6, 0), int(r.no, 0, 1e6, 0), r.s ? 1 : 0, t];
}

const cleanCard = c => {
  const o = { id: cut(c?.id, 60) || rid(), w: cut(c?.w, 80), u: cut(c?.u, 160) };
  for (const [k, n] of [["e", 300], ["d", 300], ["i", 80], ["p", 6], ["f", 80]]) { const v = cut(c?.[k], n); if (v) o[k] = v; }
  if (Array.isArray(c?.s)) o.s = c.s.filter(x => typeof x == "string").slice(0, 6).map(x => x.slice(0, 80));
  return o.w && o.u ? o : null;
};
const cleanCards = a => { const ids = new Set(); return (Array.isArray(a) ? a : []).slice(0, 2000).map(cleanCard).filter(c => c && !ids.has(c.id) && ids.add(c.id)); };
const view = (r, uid) => ({ id: r.id, title: r.title, cards: JSON.parse(r.cards), own: r.uid == uid, shared: r.shared });

async function addWords(db, uid, cards) { // «Mening so'zlarim» to'plamiga qo'shish
  for (let i = 0; i < 5; i++) {
    const r = await db.prepare(`SELECT * FROM sets WHERE uid = ? AND inbox = 1`).bind(uid).first();
    const L = r ? JSON.parse(r.cards) : [], have = new Set(L.map(c => nz(c.w))), add = cards.filter(c => !have.has(nz(c.w)) && have.add(nz(c.w)));
    if (L.length + add.length > 3000) throw new Err(413);
    if (!add.length) return { set: r && view(r, uid), added: [] };
    const all = JSON.stringify([...L, ...add]), id = r?.id || rid();
    const w = r ? await db.prepare(`UPDATE sets SET cards = ?, v = v + 1, t = ? WHERE id = ? AND v = ?`).bind(all, Date.now(), id, r.v).run()
      : await db.prepare(`INSERT INTO sets(id, uid, title, cards, inbox, t) VALUES(?, ?, ?, ?, 1, ?) ON CONFLICT DO NOTHING`).bind(id, uid, INBOX, all, Date.now()).run();
    if (w.meta.changes) return { set: { id, title: r?.title || INBOX, cards: JSON.parse(all), own: true, shared: r?.shared || 0 }, added: add };
  }
  throw new Err(409);
}

/* ---------------- Telegram ---------------- */
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey("raw", typeof key == "string" ? enc.encode(key) : key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}
const hex = b => [...b].map(x => x.toString(16).padStart(2, "0")).join("");
const eq = (a, b) => { if (a.length != b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d == 0; };
async function auth(req, env) {
  const h = req.headers.get("Authorization") || ""; if (!h.startsWith("tma ")) throw new Err(401, "header");
  const q = new URLSearchParams(h.slice(4)), hash = q.get("hash") || ""; q.delete("hash");
  const str = [...q].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  if (!eq(hex(await hmac(await hmac("WebAppData", env.BOT_TOKEN), str)), hash)) throw new Err(401, "sign");
  if (Date.now() / 1000 - Number(q.get("auth_date")) > 2 * 86400) throw new Err(401, "date");
  const u = JSON.parse(q.get("user") || "null"); if (!u?.id || u.is_bot) throw new Err(401, "user");
  return u;
}
async function tg(env, method, data) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data || {}) });
  return r.json().catch(() => ({ ok: false, error_code: r.status }));
}
const btn = (text, q = "") => ({ inline_keyboard: [[{ text, web_app: { url: APP + q } }]] });
const send = (env, id, text, kb) => tg(env, "sendMessage", { chat_id: id, text, parse_mode: "HTML", reply_markup: kb });
let bot = "";
async function botName(env) {
  if (bot) return bot; const r = await env.DB.prepare(`SELECT v FROM meta WHERE k = 'bot'`).first(); if (r) return bot = r.v;
  const m = await tg(env, "getMe"); if (!m.ok) return "";
  await env.DB.prepare(`INSERT OR REPLACE INTO meta VALUES('bot', ?)`).bind(m.result.username).run(); return bot = m.result.username;
}

async function onMessage(m, env) {
  const db = env.DB, id = m.chat?.id, text = (m.text || "").trim(); if (m.chat?.type != "private" || !m.from) return;
  await touch(db, m.from); await db.prepare(`UPDATE users SET blocked = 0 WHERE id = ? AND blocked = 1`).bind(id).run();
  const cmd = text.match(/^\/([a-z_]+)(?:@\w+)?(?:\s+(\S+))?/i), name = esc(cut(m.from.first_name, 40) || "do‘stim");
  if (cmd) switch (cmd[1].toLowerCase()) {
    case "start": {
      const s = /^set_([\w-]{1,50})$/.exec(cmd[2] || "")?.[1];
      if (s) { const r = await db.prepare(`SELECT title, shared, uid FROM sets WHERE id = ?`).bind(s).first(); return send(env, id, r && (r.shared || r.uid == id) ? `Sizga «${esc(r.title)}» so‘zlar to‘plamini ulashishdi. Ochib, birga yodlang.` : "Sizga so‘zlar to‘plamini ulashishdi. Ochib, birga yodlang.", btn("To‘plamni ochish", "?set=" + s)); }
      return send(env, id, `Salom, ${name}!\n\nInglizcha so‘zlarni kartochka, test va o‘yinlar bilan yodlaymiz. Ichida 8000 dan ortiq tayyor so‘z bor.\n\nO‘z so‘zingizni shu yerga yozib ham qo‘shsangiz bo‘ladi:\n<code>apple - olma</code>\n\nHar kuni kechqurun takrorlash vaqti kelganini eslatib turaman. Vaqtini ilovadagi «Natija» bo‘limida o‘zgartirasiz.`, btn("Yodlashni boshlash"));
    }
    case "takror": { const r = await db.prepare(`SELECT due FROM users WHERE id = ?`).bind(id).first(), n = dueN(r?.due); return n ? send(env, id, `Bugun ${n} ta so‘z takrorlashni kutyapti.`, btn("Takrorlash", "?go=due")) : send(env, id, "Bugunga takrorlanadigan so‘z qolmagan. Yangi so‘z o‘rganamizmi?", btn("Ilovani ochish")); }
    case "eslatma": { const r = await db.prepare(`UPDATE users SET remind = 1 - remind WHERE id = ? RETURNING remind, hour`).bind(id).first(); return send(env, id, r.remind ? `Eslatma yoqildi. Har kuni soat ${String(r.hour).padStart(2, "0")}:00 da yozaman.` : "Eslatma o‘chirildi. Qayta yoqish uchun yana /eslatma deb yozing."); }
    case "id": return send(env, id, `Telegram ID raqamingiz: <code>${id}</code>`);
    case "statistika": {
      if (!env.ADMIN_ID || String(env.ADMIN_ID).trim() != String(id)) break; const t = today();
      const r = await db.prepare(`SELECT COUNT(*) n, SUM(joined = ?1) a, SUM(act = ?1) b, SUM(act > ?1 - 7) c, SUM(blocked) d FROM users`).bind(t).first();
      return send(env, id, `<b>Statistika</b>\nJami foydalanuvchi: ${r.n}\nBugun qo‘shildi: ${r.a}\nBugun faol: ${r.b}\n7 kunda faol: ${r.c}\nBotni to‘xtatgan: ${r.d}`);
    }
  }
  const L = cmd ? [] : text.split("\n").slice(0, 200).map(l => l.trim().match(LINE)).filter(Boolean).map(x => cleanCard({ w: x[1], u: x[2] })).filter(Boolean);
  if (L.length) try {
    const { added } = await addWords(db, id, L);
    return send(env, id, added.length ? `Qo‘shildi: ${added.slice(0, 10).map(c => `<b>${esc(c.w)}</b> (${esc(c.u)})`).join(", ")}${added.length > 10 ? ` va yana ${added.length - 10} ta` : ""}.` : "Bu so‘z ro‘yxatingizda bor.", btn("O‘ynab yodlash"));
  } catch (e) { if (e.code == 413) return send(env, id, "Ro‘yxatingiz to‘ldi: bitta ro‘yxatga 3000 tagacha so‘z sig‘adi."); throw e; }
  return send(env, id, "So‘z qo‘shish uchun shunday yozing:\n<code>apple - olma</code>\n\nBir nechta so‘zni har birini alohida qatorga yozib yuborsangiz ham bo‘ladi.", btn("Ilovani ochish"));
}

/* ---------------- eslatma ---------------- */
const dueN = s => { let n = 0; const m = JSON.parse(s || "{}"), t = today(); for (const d in m) if (+d <= t) n += m[d]; return n; };
async function remind(env) { // har daqiqada 40 tagacha odam; soat davomida 2400 kishiga yetadi
  const t = today();
  const { results } = await env.DB.prepare(`UPDATE users SET rday = ?1 WHERE id IN (SELECT id FROM users WHERE hour = ?2 AND rday < ?1 AND remind = 1 AND blocked = 0 AND act > ?1 - 14 LIMIT 40) RETURNING id, goal, due, json_extract(days, '$."' || ?1 || '".c') c`).bind(t, hourNow()).all();
  await Promise.all(results.map(async u => {
    const n = dueN(u.due), c = u.c || 0; if (!n && c >= u.goal) return;
    const r = n ? await send(env, u.id, `Bugun ${n} ta so‘z takrorlashni kutyapti. Bir necha daqiqa yetadi.`, btn("Takrorlash", "?go=due"))
      : await send(env, u.id, c ? `Bugungi maqsadgacha ${u.goal - c} ta javob qoldi.` : "Bugun hali so‘z yodlamadingiz. 5 daqiqa vaqtingiz bormi?", btn("Yodlash"));
    if (r.error_code == 403) await env.DB.prepare(`UPDATE users SET blocked = 1 WHERE id = ?`).bind(u.id).run();
  }));
}

/* ---------------- ilova API ---------------- */
async function api(path, req, env, url) {
  const db = env.DB, u = await auth(req, env), id = u.id, post = req.method == "POST";
  if (path == "say") {
    const w = cut(url.searchParams.get("w"), 100); if (!w) throw new Err(400);
    const r = await fetch(`https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=en-GB&q=${encodeURIComponent(w)}`, { headers: { "User-Agent": "Mozilla/5.0" }, cf: { cacheTtl: 2592000, cacheEverything: true } }).catch(() => null);
    if (!r?.ok || !(r.headers.get("Content-Type") || "").startsWith("audio")) throw new Err(503);
    return new Response(r.body, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "private, max-age=2592000" } });
  }
  if (!post && path == "boot") {
    await touch(db, u);
    const [a, b, c] = await db.batch([db.prepare(`SELECT * FROM users WHERE id = ?`).bind(id), db.prepare(`SELECT * FROM sets WHERE uid = ?1 OR (shared = 1 AND id IN (SELECT sid FROM saved WHERE uid = ?1)) ORDER BY t DESC`).bind(id), db.prepare(`SELECT sid, ms FROM scores WHERE uid = ?`).bind(id)]);
    const r = a.results[0], p = JSON.parse(r.p); for (const k in p) p[k] = unpack(p[k]);
    return { me: { id, name: r.name, goal: r.goal, remind: r.remind, hour: r.hour }, bot: await botName(env), sets: b.results.map(s => view(s, id)), p, days: JSON.parse(r.days), best: Object.fromEntries(c.results.map(s => [s.sid, s.ms])) };
  }
  if (!post && path.startsWith("set/")) {
    const r = await db.prepare(`SELECT * FROM sets WHERE id = ?`).bind(decodeURIComponent(path.slice(4))).first();
    if (!r || (!r.shared && r.uid != id)) throw new Err(404); return view(r, id);
  }
  if (!post) throw new Err(404);
  if (Number(req.headers.get("Content-Length")) > 1.5e6) throw new Err(413);
  const d = await req.json().catch(() => null); if (!d || typeof d != "object") throw new Err(400);
  const own = async sid => { const r = await db.prepare(`SELECT * FROM sets WHERE id = ? AND uid = ?`).bind(cut(sid, 60), id).first(); if (!r) throw new Err(404); return r; };

  if (path == "progress") {
    await edit(db, id, (p, days) => { for (const r of (Array.isArray(d.items) ? d.items : []).slice(0, 5000)) putItem(p, r?.k, r); const x = int(d.x, 0, 1e4, 0), c = int(d.c, 0, 5e3, 0); if (x || c) { const o = days[today()] ??= { x: 0, c: 0 }; o.x += x; o.c += c; } });
    return { ok: 1 };
  }
  if (path == "add") { const c = cleanCard(d); if (!c) throw new Err(400); return (await addWords(db, id, [c])).set; }
  if (path == "set") {
    const title = cut(d.title, 80), cards = cleanCards(d.cards), sh = d.shared ? 1 : 0; if (!title || !cards.length) throw new Err(400); const js = JSON.stringify(cards);
    if (d.id) {
      const r = await own(d.id); await db.prepare(`UPDATE sets SET title = ?, cards = ?, shared = ?, v = v + 1, t = ? WHERE id = ?`).bind(r.inbox ? INBOX : title, js, sh, Date.now(), r.id).run();
      const keep = new Set(cards.map(c => r.id + ":" + c.id)); if (JSON.parse(r.cards).some(c => !keep.has(r.id + ":" + c.id))) await drop(db, id, k => k.startsWith(r.id + ":") && !keep.has(k));
      return { id: r.id, title: r.inbox ? INBOX : title, cards, own: true, shared: sh };
    }
    const n = await db.prepare(`SELECT COUNT(*) n FROM sets WHERE uid = ?`).bind(id).first(); if (n.n >= 200) throw new Err(413);
    const sid = rid(); await db.prepare(`INSERT INTO sets(id, uid, title, cards, shared, t) VALUES(?, ?, ?, ?, ?, ?)`).bind(sid, id, title, js, sh, Date.now()).run();
    return { id: sid, title, cards, own: true, shared: sh };
  }
  if (path == "set/delete") {
    const r = await own(d.id); await db.batch([db.prepare(`DELETE FROM sets WHERE id = ?`).bind(r.id), db.prepare(`DELETE FROM saved WHERE sid = ?`).bind(r.id), db.prepare(`DELETE FROM scores WHERE sid = ?`).bind(r.id)]);
    await drop(db, id, k => k.startsWith(r.id + ":")); return { ok: 1 };
  }
  if (path == "save") {
    const sid = cut(d.id, 60);
    if (d.on) { const r = await db.prepare(`SELECT 1 x FROM sets WHERE id = ? AND shared = 1`).bind(sid).first(); if (!r) throw new Err(404); await db.prepare(`INSERT OR IGNORE INTO saved VALUES(?, ?)`).bind(id, sid).run(); }
    else { await db.prepare(`DELETE FROM saved WHERE uid = ? AND sid = ?`).bind(id, sid).run(); await drop(db, id, k => k.startsWith(sid + ":")); }
    return { ok: 1 };
  }
  if (path == "score") {
    const sid = cut(d.id, 60), ms = int(d.ms, 0, 36e5, 0); if (!/^[\w-]{1,60}$/.test(sid) || ms < 2500) throw new Err(400);
    await db.prepare(`INSERT INTO scores VALUES(?1, ?2, ?3) ON CONFLICT(sid, uid) DO UPDATE SET ms = MIN(ms, ?3)`).bind(sid, id, ms).run();
    const { results } = await db.prepare(`SELECT u.name, s.ms, s.uid = ?2 me FROM scores s JOIN users u ON u.id = s.uid WHERE s.sid = ?1 ORDER BY s.ms LIMIT 10`).bind(sid, id).all(); return results;
  }
  if (path == "settings") {
    await db.prepare(`UPDATE users SET goal = ?1, remind = ?2, hour = ?3, rday = CASE WHEN hour <> ?3 AND rday = ?5 AND ?3 > ?6 THEN rday - 1 ELSE rday END WHERE id = ?4`).bind(int(d.goal, 5, 200, 20), d.remind ? 1 : 0, int(d.hour, 0, 23, 20), id, today(), hourNow()).run();
    return { ok: 1 };
  }
  if (path == "import") { // server ulanishidan oldin telefonda to'plangan natijani ko'chirish
    await touch(db, u); const map = {}, L = (Array.isArray(d.sets) ? d.sets : []).slice(0, 50);
    for (const s of L) {
      const cards = cleanCards(s?.cards); if (!cards.length) continue;
      if (s.title == INBOX) { const r = await addWords(db, id, cards), by = {}; for (const c of r.set.cards) by[nz(c.w)] = c.id; for (const c of cards) map[s.id + ":" + c.id] = r.set.id + ":" + by[nz(c.w)]; }
      else { const sid = rid(); await db.prepare(`INSERT INTO sets(id, uid, title, cards, t) VALUES(?, ?, ?, ?, ?)`).bind(sid, id, cut(s.title, 80) || "To‘plam", JSON.stringify(cards), Date.now()).run(); for (const c of cards) map[s.id + ":" + c.id] = sid + ":" + c.id; }
    }
    await edit(db, id, (p, days) => { for (const [k, r] of Object.entries(d.p || {}).slice(0, 15000)) if (map[k] || !k.startsWith("own-")) putItem(p, map[k] || k, r); for (const [k, r] of Object.entries(d.days || {})) if (+k > today() - 3650 && +k <= today()) { const o = days[k] ??= { x: 0, c: 0 }; o.x = Math.max(o.x, int(r?.x, 0, 1e5, 0)); o.c = Math.max(o.c, int(r?.c, 0, 1e5, 0)); } });
    if (d.goal) await db.prepare(`UPDATE users SET goal = ? WHERE id = ?`).bind(int(d.goal, 5, 200, 20), id).run();
    return { ok: 1 };
  }
  throw new Err(404);
}

/* ---------------- kirish nuqtasi ---------------- */
const CORS = { "Access-Control-Allow-Origin": ORIGIN, "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Max-Age": "86400", "Vary": "Origin" };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
const page = t => new Response(`<!DOCTYPE html><html lang="uz"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Yodla server</title><body style="font:18px/1.6 system-ui;max-width:560px;margin:12vh auto;padding:0 20px">${t}`, { headers: { "Content-Type": "text/html; charset=utf-8" } });
const cors = r => { r = new Response(r.body, r); for (const k in CORS) r.headers.set(k, CORS[k]); return r; };

async function setup(env, url) {
  const me = await tg(env, "getMe"); if (!me.ok) return page("<b>Token noto‘g‘ri.</b> BotFather’dagi yangi tokenni BOT_TOKEN ga qayta kiriting.");
  await env.DB.prepare(`INSERT OR REPLACE INTO meta VALUES('bot', ?)`).bind(me.result.username).run(); bot = me.result.username;
  const r = await Promise.all([
    tg(env, "setWebhook", { url: url.origin + "/webhook", secret_token: hex(await hmac(env.BOT_TOKEN, "yodla-webhook")), allowed_updates: ["message"] }),
    tg(env, "setMyCommands", { commands: [{ command: "start", description: "Boshlash" }, { command: "takror", description: "Bugungi takrorlash" }, { command: "eslatma", description: "Eslatmani yoqish yoki o‘chirish" }] }),
    tg(env, "setChatMenuButton", { menu_button: { type: "web_app", text: "Ochish", web_app: { url: APP } } }),
  ]);
  return page(r.every(x => x.ok) ? `<b>@${esc(bot)} ulandi.</b><br>Endi Telegram’da /start bosib ko‘ring.` : `<b>To‘liq ulanmadi:</b> ${esc(r.find(x => !x.ok).description)}`);
}

const clean = env => ({ DB: env.DB, ADMIN_ID: env.ADMIN_ID, BOT_TOKEN: String(env.BOT_TOKEN || "").replace(/[^\w:-]/g, "") });
export default {
  async fetch(req, env0) {
    const env = clean(env0);
    const url = new URL(req.url), isApi = url.pathname.startsWith("/api/");
    if (isApi && req.method == "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    try {
      if (!env.BOT_TOKEN || !env.DB) return isApi ? cors(json({ off: 1 }, 503)) : page(`Server ishlayapti, lekin ${env.DB ? "BOT_TOKEN hali kiritilmagan" : "baza (DB) hali ulanmagan"}.`);
      await ensure(env.DB);
      if (isApi) { const r = await api(url.pathname.slice(5), req, env, url); return cors(r instanceof Response ? r : json(r)); }
      if (url.pathname == "/webhook" && req.method == "POST") {
        if (!eq(req.headers.get("X-Telegram-Bot-Api-Secret-Token") || "", hex(await hmac(env.BOT_TOKEN, "yodla-webhook")))) return new Response("no", { status: 403 });
        const up = await req.json(); try { if (up.message) await onMessage(up.message, env); } catch (e) { console.error("webhook", e.stack || e); } return new Response("ok");
      }
      if (url.pathname == "/setup") return await setup(env, url);
      return page("Yodla serveri ishlayapti.");
    } catch (e) {
      if (!e.code) console.error(url.pathname, e.stack || e);
      const r = json({ error: 1, why: e.why }, typeof e.code == "number" ? e.code : 500); return isApi ? cors(r) : r;
    }
  },
  async scheduled(ev, env0) { const env = clean(env0); if (env.BOT_TOKEN && env.DB) { await ensure(env.DB); await remind(env); } },
};
