import webpush from "web-push";
import { sb, checkEnv, checkPassword, readJson } from "./_lib.js";

// Notifications push (iPhone : app ajoutée à l'écran d'accueil, iOS 16.4+).
// Tout est rangé dans la table settings, ligne id = "push" (accessible seulement par le serveur) :
//   { vapid:{publicKey, privateKey}, subs:[subscription…], tz, prefs:{weigh:{on,at},…}, sent:{"2026-11-02:weigh":1} }
// Les clés VAPID sont générées automatiquement au premier appel : rien à configurer sur Vercel.
//
// GET  /api/push            → { publicKey, subscribed, prefs, tz }
// POST /api/push            → { action:"subscribe", subscription, tz } | { action:"unsubscribe", endpoint }
//                             | { action:"prefs", prefs } | { action:"test" }
// GET  /api/push?run=1      → vérifie les rappels et envoie ceux qui sont dus (appelé toutes les 15 min par Supabase)

export const DEFAULT_PREFS = {
  weigh:   { on: true, at: "08:00" },
  session: { on: true, at: "09:00" },
  water:   { on: true, at: "16:00" },
  recap:   { on: true, at: "19:00" },
};
// Programme intégré : 30 WOD · 8 semaines (lun, mar, jeu, sam) ; un programme perso actif (settings.programs / activeProgram) le remplace.
const BUILTIN = { id: "w30", start: "2026-11-23", plan: [{ dow: 0, k: "D1" }, { dow: 1, k: "D2" }, { dow: 3, k: "D3" }, { dow: 5, k: "D4" }],
  sessions: { D1: { short: "WOD", kind: "wod" }, D2: { short: "WOD", kind: "wod" }, D3: { short: "WOD", kind: "wod" }, D4: { short: "WOD", kind: "wod" } } };
const B7_BANDS = { id: "b7b", start: "2026-11-16", plan: [{ dow: 0, k: "BSA" }, { dow: 2, k: "Q" }, { dow: 4, k: "BSB" }, { dow: 6, k: "E" }],
  sessions: { BSA: { short: "Big Seven A", kind: "renfo" }, Q: { short: "Fractionné", kind: "run" }, BSB: { short: "Big Seven B", kind: "renfo" }, E: { short: "Endurance", kind: "run" } } };
const B7_BODY = { ...B7_BANDS, id: "b7n", plan: [{ dow: 0, k: "BNA" }, { dow: 2, k: "Q" }, { dow: 4, k: "BNB" }, { dow: 6, k: "E" }],
  sessions: { BNA: { short: "Big Seven A", kind: "renfo" }, Q: { short: "Fractionné", kind: "run" }, BNB: { short: "Big Seven B", kind: "renfo" }, E: { short: "Endurance", kind: "run" } } };
const FB3 = { id: "fb3", start: "2026-11-23", plan: [{ dow: 0, k: "FA" }, { dow: 2, k: "FB" }, { dow: 4, k: "FC" }],
  sessions: { FA: { short: "Full Body A", kind: "renfo" }, FB: { short: "Full Body B", kind: "renfo" }, FC: { short: "Full Body C", kind: "renfo" } } };
const CALI = { id: "cali", start: "2026-12-28", plan: [{ dow: 0, k: "CA" }, { dow: 2, k: "CB" }, { dow: 4, k: "CC" }],
  sessions: { CA: { short: "Cali A", kind: "renfo" }, CB: { short: "Cali B", kind: "renfo" }, CC: { short: "Cali C", kind: "renfo" } } };
const builtinProg = (settings) => (settings?.activeProgram || "fb3") === "cali" ? { ...CALI, start: settings?.caliStart || CALI.start } : { ...FB3, start: settings?.fbStart || FB3.start };
// séance prévue aujourd'hui : { label, kind, keys } ou null. dowJs : 0 = dimanche ; dans les programmes, 0 = lundi.
// Jours libres : combien de séances du programme restent à caser cette semaine
export function freeLeft(settings, date, dowJs, week) {
  const list = Array.isArray(settings?.programs) ? settings.programs : [];
  const act = settings?.activeProgram || "fb3";
  const prog = list.find((p) => p && p.id === act && !["b7", "att", "w30", "b7b", "b7n", "fb3", "cali"].includes(p.id)) || builtinProg(settings);
  if (prog.start && date < prog.start) return null;
  const dow = (dowJs + 6) % 7;
  const mon = new Date(Date.parse(date + "T12:00:00Z") - dow * 864e5).toISOString().slice(0, 10);
  const mv = Array.isArray(settings?.moved) ? settings.moved : [];
  const keys = (prog.plan || []).map((x) => x.k).filter((k) => prog.sessions?.[k] && !mv.some((x) => x && x.from === mon && x.k === k));
  const ses = (Array.isArray(week) ? week : []).filter((d) => d && d.date >= mon && d.date <= date).flatMap((d) => (d.sessions || []).map((x) => ({ ...x, date: d.date })));
  const used = new Set(); let left = 0;
  for (const k of keys) { const x = ses.find((s) => !used.has(s.id) && (s.b7 === k || s.b7 === "T" + k || s.replaces?.k === k)); if (x) used.add(x.id); else left++; }
  const today = ses.some((s) => s.date === date && (keys.includes(s.b7) || keys.includes(s.replaces?.k)));
  return { left, daysLeft: 7 - dow, today };
}
export function plannedToday(settings, date, dowJs) {
  const list = Array.isArray(settings?.programs) ? settings.programs : [];
  const act = settings?.activeProgram || "fb3";
  const prog = list.find((p) => p && p.id === act && !["b7", "att", "w30", "b7b", "b7n", "fb3", "cali"].includes(p.id)) || builtinProg(settings);
  if (prog.start && date < prog.start) return null;
  const dow = (dowJs + 6) % 7, item = (prog.plan || []).find((x) => Number(x.dow) === dow);
  const ses = item && prog.sessions?.[item.k];
  if (!ses) return null;
  // séance reportée à la semaine suivante : pas de rappel
  const mon = new Date(Date.parse(date + "T12:00:00Z") - dow * 864e5).toISOString().slice(0, 10);
  if ((Array.isArray(settings?.moved) ? settings.moved : []).some((x) => x && x.from === mon && x.k === item.k)) return null;
  return { label: ses.short || ses.label || "Séance", kind: ses.kind, keys: [item.k, "T" + item.k] };
}
const WINDOW_MIN = 180; // un rappel manqué n'est plus envoyé 3 h après son heure

async function loadState() {
  const rows = await sb("settings?id=eq.push&select=data");
  let st = rows[0]?.data || null;
  if (!st || !st.vapid) {
    const v = webpush.generateVAPIDKeys();
    st = { ...(st || {}), vapid: { publicKey: v.publicKey, privateKey: v.privateKey }, subs: [], prefs: DEFAULT_PREFS, sent: {} };
    await saveState(st);
  }
  st.prefs = mergePrefs(st.prefs);
  st.subs ||= []; st.sent ||= {};
  return st;
}
async function saveState(st) {
  await sb("settings?on_conflict=id", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: [{ id: "push", data: st, updated_at: new Date().toISOString() }],
  });
}
export function mergePrefs(p) {
  const out = {};
  for (const k of Object.keys(DEFAULT_PREFS)) {
    const x = (p && p[k]) || {};
    out[k] = { on: x.on ?? DEFAULT_PREFS[k].on, at: /^\d{2}:\d{2}$/.test(x.at || "") ? x.at : DEFAULT_PREFS[k].at };
  }
  return out;
}
// date (aaaa-MM-jj), minutes depuis minuit et jour de la semaine dans le fuseau du téléphone
export function localNow(tz, now = new Date()) {
  let parts;
  try { parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz || "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" }).formatToParts(now); }
  catch { parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" }).formatToParts(now); }
  const g = (t) => parts.find((p) => p.type === t)?.value;
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(g("weekday"));
  return { date: `${g("year")}-${g("month")}-${g("day")}`, min: Number(g("hour")) * 60 + Number(g("minute")), dow };
}
const fmt = (n, d = 0) => Number(n).toLocaleString("fr-FR", { minimumFractionDigits: d, maximumFractionDigits: d });

// Rappels dus maintenant (fonction pure, testée à part)
export const isPaused = (pauses, date) => (Array.isArray(pauses) ? pauses : []).some((p) => p && p.from <= date && (!p.to || date <= p.to));
export function dueReminders({ prefs, sent, now, day, goals, pauses, settings, week }) {
  const out = [];
  const water = Number(goals?.water) || 2.5;
  for (const [id, p] of Object.entries(prefs)) {
    if (!p.on) continue;
    const [h, m] = p.at.split(":").map(Number), at = h * 60 + m;
    const key = `${now.date}:${id}`;
    if (sent[key] || now.min < at || now.min > at + WINDOW_MIN) continue;
    let msg = null;
    const wd = Number.isInteger(Number(settings?.weighDay)) && Number(settings.weighDay) >= 0 && Number(settings.weighDay) <= 6 ? Number(settings.weighDay) : 1; // une pesée par semaine
    if (id === "weigh" && now.dow === wd && day?.weight == null && !settings?.scaleOff && !day?.noScale) msg = { title: "⚖️ Pesée de la semaine", body: "C'est le jour : au réveil, à jeun, après les toilettes. 10 secondes, et on voit le chemin parcouru.", tag: "weigh" };
    if (id === "water") { const w = Number(day?.water) || 0; if (w < water * 0.6) msg = { title: "💧 Pense à boire", body: `${fmt(w, 1)} L pour l'instant : encore ${fmt(water - w, 1)} L pour ton objectif.`, tag: "water" }; }
    if (id === "session" && settings?.freeDays !== false) { // jours libres : rappel seulement quand il faut s'y mettre aujourd'hui pour finir la semaine
      const fl = isPaused(pauses, now.date) ? null : freeLeft(settings || {}, now.date, now.dow, week);
      if (fl && fl.left > 0 && !fl.today && fl.left >= fl.daysLeft) msg = { title: `💪 ${fl.left} séance${fl.left > 1 ? "s" : ""} à caser cette semaine`, body: fl.daysLeft === 1 ? "Dernier jour de la semaine : c'est maintenant ou jamais, tu vas la valider." : `Il reste ${fl.daysLeft} jours : aujourd'hui, c'est le bon moment.`, tag: "session" };
      out.push({ id, key, msg }); continue;
    }
    const pl = id === "session" ? plannedToday(settings || {}, now.date, now.dow) : null;
    if (id === "session" && pl && !isPaused(pauses, now.date)) { // programme en pause : pas de rappel de séance
      const done = (day?.sessions || []).some((s) => pl.keys.includes(s.b7) || pl.keys.includes(s.replaces?.k) || (pl.kind === "wod" && s.b7 === "W")); // une activité de remplacement compte
      if (!done) msg = { title: `💪 ${pl.label} aujourd'hui`, body: pl.kind === "run" ? "Ta sortie du jour t'attend. Note-la dans le carnet en rentrant." : pl.kind === "wod" ? "Ton WOD du jour t'attend : 4 rounds, le chrono est prêt." : "Ta séance de renfo t'attend. Le minuteur de repos est prêt.", tag: "session" };
    }
    if (id === "recap" && now.dow === 0) msg = { title: "📊 Ton récap de la semaine", body: "Séances, km, poids, sommeil : tout est prêt, avec l'image pour ton coach.", tag: "recap", url: "/?tab=sem" };
    out.push({ id, key, msg }); // msg null = condition déjà remplie : on marque quand même pour ne pas revérifier
  }
  return out;
}

async function sendAll(st, payload) {
  webpush.setVapidDetails("mailto:carnet@example.com", st.vapid.publicKey, st.vapid.privateKey);
  let ok = 0; const keep = [];
  for (const sub of st.subs) {
    try { await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 3600, urgency: "normal" }); ok++; keep.push(sub); }
    catch (e) { if (e.statusCode !== 404 && e.statusCode !== 410) keep.push(sub); else console.log("abonnement expiré retiré"); }
  }
  const changed = keep.length !== st.subs.length; st.subs = keep;
  return { ok, changed };
}

export default async function handler(req, res) {
  if (!checkEnv(res) || !checkPassword(req, res)) return;
  res.setHeader("Cache-Control", "no-store");
  try {
    const st = await loadState();
    const url = new URL(req.url, "http://x");

    if (req.method === "GET" && url.searchParams.get("run")) {
      const now = localNow(st.tz);
      const mon = new Date(Date.parse(now.date + "T12:00:00Z") - ((now.dow + 6) % 7) * 864e5).toISOString().slice(0, 10);
      const [dayRows, setRows, weekRows] = await Promise.all([sb(`days?date=eq.${now.date}&select=data`), sb("settings?id=eq.main&select=data"), sb(`days?date=gte.${mon}&date=lte.${now.date}&select=data`)]);
      const due = dueReminders({ prefs: st.prefs, sent: st.sent, now, day: dayRows[0]?.data, goals: setRows[0]?.data?.goals, pauses: setRows[0]?.data?.pauses, settings: setRows[0]?.data, week: weekRows.map((r) => r.data) });
      let sent = 0;
      for (const d of due) { if (d.msg && st.subs.length) sent += (await sendAll(st, d.msg)).ok; st.sent[d.key] = 1; }
      // on ne garde que l'historique des 7 derniers jours
      const keepFrom = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
      for (const k of Object.keys(st.sent)) if (k.slice(0, 10) < keepFrom) delete st.sent[k];
      if (due.length) await saveState(st);
      return res.status(200).json({ ok: true, local: now, checked: due.map((d) => d.id), sent });
    }

    if (req.method === "GET") {
      return res.status(200).json({ publicKey: st.vapid.publicKey, subscribed: st.subs.length, prefs: st.prefs, tz: st.tz || null });
    }

    if (req.method === "POST") {
      const b = readJson(req) || {};
      if (b.action === "subscribe") {
        const s = b.subscription;
        if (!s || typeof s.endpoint !== "string" || !s.keys?.p256dh || !s.keys?.auth) return res.status(400).json({ error: "Abonnement invalide." });
        st.subs = st.subs.filter((x) => x.endpoint !== s.endpoint).concat([{ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } }]).slice(-5);
        if (typeof b.tz === "string" && b.tz.length < 60) st.tz = b.tz;
        await saveState(st);
        return res.status(200).json({ ok: true, subscribed: st.subs.length });
      }
      if (b.action === "unsubscribe") {
        st.subs = st.subs.filter((x) => x.endpoint !== b.endpoint);
        await saveState(st);
        return res.status(200).json({ ok: true, subscribed: st.subs.length });
      }
      if (b.action === "prefs") {
        st.prefs = mergePrefs(b.prefs);
        if (typeof b.tz === "string" && b.tz.length < 60) st.tz = b.tz;
        await saveState(st);
        return res.status(200).json({ ok: true, prefs: st.prefs });
      }
      if (b.action === "test") {
        if (!st.subs.length) return res.status(400).json({ error: "Aucun appareil abonné." });
        const r = await sendAll(st, { title: "✅ Notifications activées", body: "Le carnet pourra te rappeler la pesée, l'eau et tes séances.", tag: "test" });
        if (r.changed) await saveState(st);
        return res.status(200).json({ ok: true, sent: r.ok });
      }
      return res.status(400).json({ error: "Action inconnue." });
    }

    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Méthode non autorisée." });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "Erreur serveur." });
  }
}
