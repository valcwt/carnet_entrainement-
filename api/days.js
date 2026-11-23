import { sb, checkEnv, checkPassword, readJson } from "./_lib.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAY_BYTES = 200_000; // une journée pèse quelques Ko
const MAX_BATCH = 500;

// Séances : union par id (la version la plus récente gagne, champ « at »), moins celles supprimées (delSessions).
export function mergeDay(old, inc) {
  if (!old || !Array.isArray(old.sessions)) return inc;
  const del = new Set([...(old.delSessions || []), ...(inc.delSessions || [])]);
  const byId = new Map();
  for (const s of old.sessions || []) if (s && s.id) byId.set(s.id, s);
  const loose = (inc.sessions || []).filter((s) => !s || !s.id);
  for (const s of inc.sessions || []) {
    if (!s || !s.id) continue;
    const o = byId.get(s.id);
    byId.set(s.id, o && (o.at || 0) > (s.at || 0) ? o : s);
  }
  const sessions = [...byId.values()].filter((s) => !del.has(s.id));
  // garder l'ordre de la nouvelle version, puis les séances venues d'ailleurs
  const order = (inc.sessions || []).map((s) => s && s.id);
  sessions.sort((a, b) => { const ia = order.indexOf(a.id), ib = order.indexOf(b.id); return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib); });
  return { ...inc, sessions: [...sessions, ...loose], delSessions: [...del] };
}

export default async function handler(req, res) {
  if (!checkEnv(res) || !checkPassword(req, res)) return;
  res.setHeader("Cache-Control", "no-store");
  try {
    if (req.method === "GET") {
      // Supabase renvoie au plus 1000 lignes par requête : on pagine.
      const all = [];
      for (let offset = 0; ; offset += 1000) {
        const rows = await sb(`days?select=data&order=date.asc&limit=1000&offset=${offset}`);
        all.push(...rows.map((r) => r.data));
        if (rows.length < 1000) break;
      }
      return res.status(200).json({ days: all });
    }

    if (req.method === "PUT") {
      const body = readJson(req);
      const list = Array.isArray(body) ? body : [body];
      if (!list.length || list.length > MAX_BATCH) return res.status(400).json({ error: "Nombre de journées invalide." });
      for (const d of list) {
        if (!d || typeof d !== "object" || !DATE_RE.test(d.date || "")) return res.status(400).json({ error: "Journée invalide (date manquante)." });
        if (JSON.stringify(d).length > MAX_DAY_BYTES) return res.status(413).json({ error: `Journée ${d.date} trop volumineuse.` });
      }
      const now = new Date().toISOString();
      // Fusion des séances avec ce qui est déjà enregistré : un téléphone resté ouvert avec une vieille copie
      // de la journée ne doit pas effacer une séance notée entre-temps sur un autre appareil.
      const dates = [...new Set(list.map((d) => d.date))];
      const existing = {};
      for (let i = 0; i < dates.length; i += 100) {
        const rows = await sb(`days?select=date,data&date=in.(${dates.slice(i, i + 100).join(",")})`);
        rows.forEach((r) => { existing[r.date] = r.data; });
      }
      const merged = list.map((d) => mergeDay(existing[d.date], d));
      await sb("days?on_conflict=date", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: merged.map((d) => ({ date: d.date, data: d, updated_at: now })),
      });
      return res.status(204).end();
    }

    if (req.method === "DELETE") {
      // remise à zéro : efface toutes les journées
      await sb("days?date=not.is.null", { method: "DELETE", headers: { Prefer: "return=minimal" } });
      return res.status(204).end();
    }

    res.setHeader("Allow", "GET, PUT, DELETE");
    return res.status(405).json({ error: "Méthode non autorisée." });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "Erreur serveur." });
  }
}
