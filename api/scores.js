const crypto = require('crypto');
// Classement mondial de Comète Filante (fonction Vercel)
// Les scores sont gardés dans une base Upstash Redis reliée au projet Vercel
// (Vercel > Storage > Upstash for Redis). Pas besoin d'adresse e-mail :
// chaque joueur a un nom et un code secret gardé dans son navigateur.
// Vercel peut ajouter un préfixe au nom des variables (ex. STORAGE_KV_REST_API_URL) : on les cherche toutes
const envEnding = ends => { for (const e of ends) { const k = Object.keys(process.env).find(n => n.endsWith(e) && !n.includes('READ_ONLY')); if (k) return process.env[k]; } };
const DB_URL = envEnding(['KV_REST_API_URL', 'REDIS_REST_URL']);
const DB_TOKEN = envEnding(['KV_REST_API_TOKEN', 'REDIS_REST_TOKEN']);
// bien plus que ce que marque un très bon joueur (aliens 25 à 80 points, boss 500 à 3 000) : seuls les scores inventés sont refusés
const PTS_PAR_SEC = 1000, PTS_AVANCE = 5000, PARTIE_TTL = 6 * 3600;
const SCORES = 'cf:scores', OWNERS = 'cf:owners', NAMES = 'cf:names', LOOKS = 'cf:sosies';

async function redis(cmd) {
  const r = await fetch(DB_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${DB_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}

// sécurité : une même adresse ne peut pas envoyer des centaines de demandes par minute (robots, triche, spam)
const ipOf = req => String(req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0] || 'inconnu').trim().slice(0, 64);
async function tooMany(req, what, max, secs = 60) {
  const k = `cf:limite:${what}:${ipOf(req)}:${Math.floor(Date.now() / (secs * 1000))}`;
  const n = await redis(['INCR', k]);
  if (n === 1) await redis(['EXPIRE', k, secs + 30]);
  return n > max;
}
const slowDown = res => { res.setHeader('Retry-After', '60'); return res.status(429).json({ error: 'Trop de demandes d\'un coup. Réessaie dans une minute.' }); };

// lettres, chiffres, espaces, tirets et points, 16 caractères au plus
const clean = name => String(name || '').replace(/[^\p{L}\p{N} _.-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 16);

// noms interdits : des enfants jouent et le classement est public. On compare sans accents, sans chiffres déguisés (3 = e, 0 = o…)
// et sans lettres répétées. Les mots longs sont cherchés partout dans le nom, les mots courts seulement comme mot entier
// (pour ne pas bloquer « Constance », « calcul » ou « habite »).
const BAD_ANY = ['connard', 'connasse', 'encule', 'salope', 'salaud', 'merde', 'batard', 'petasse', 'couille', 'branleur', 'suceur', 'trouduc',
  'enfoire', 'niquetamere', 'niquetonpere', 'tamere', 'pouffiase', 'negre', 'bougnoul', 'youpin', 'gouine', 'violeur', 'pedophile', 'nazi', 'hitler',
  'fuck', 'bitch', 'nigger', 'nigga', 'whore', 'pussy', 'asshole', 'motherfucker', 'cunt', 'porno', 'penis', 'vagin'];
const BAD_WORD = ['con', 'cons', 'conne', 'cul', 'pute', 'putes', 'bite', 'pd', 'pede', 'fdp', 'ntm', 'nique', 'niquer', 'tapette', 'chatte', 'suce',
  'zizi', 'viol', 'sexe', 'sex', 'porn', 'fag', 'dick', 'cock', 'shit', 'slut'];
const plain = t => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[0134578@$€!|]/g, c => ({ 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's', '€': 'e', '!': 'i', '|': 'i' }[c]))
  .replace(/(.)\1+/g, '$1');
function badName(name) {
  const words = plain(name).split(/[^a-z]+/).filter(Boolean), all = words.join('');
  const sq = w => w.replace(/(.)\1+/g, '$1');
  return BAD_ANY.some(b => all.includes(sq(b))) || words.some(w => BAD_WORD.includes(w)) || BAD_WORD.includes(all);
}

// un nom ne peut être pris qu'une fois, même écrit autrement : « Vibe », « VIBE », « Vibé », « V1be » ou « Vi-be » sont le même nom
const lookOf = name => name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[013457]/g, c => ({ 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't' }[c])).replace(/[^a-z0-9]/g, '');
// les noms enregistrés avant cette règle sont ajoutés une seule fois à la liste des sosies (le premier arrivé garde le nom)
async function fillLooks() {
  if (Number(await redis(['HLEN', LOOKS])) >= Number(await redis(['HLEN', OWNERS]))) return;
  for (const k of await redis(['HKEYS', OWNERS])) await redis(['HSETNX', LOOKS, lookOf(k), k]);
}

async function rankOf(key) {
  const rank = await redis(['ZREVRANK', SCORES, key]);
  if (rank === null) return null;
  return { rank: rank + 1, score: Number(await redis(['ZSCORE', SCORES, key])) };
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (!DB_URL || !DB_TOKEN) {
    return res.status(503).json({ error: 'Le classement mondial n\'est pas encore branché.' });
  }

  try {
    if (req.method === 'GET') {
      if (await tooMany(req, 'classement', 120)) return slowDown(res);
      // les 50 meilleurs, et la place du joueur qui demande
      const raw = await redis(['ZREVRANGE', SCORES, 0, 49, 'WITHSCORES']);
      const keys = raw.filter((_, i) => i % 2 === 0);
      const shown = keys.length ? await redis(['HMGET', NAMES, ...keys]) : [];
      // un nom interdit déjà enregistré avant le filtre n'est plus montré
      const top = keys.map((k, i) => ({ name: shown[i] || k, score: Number(raw[i * 2 + 1]) })).filter(x => !badName(x.name));
      const name = clean(req.query && req.query.name);
      const me = name ? await rankOf(name.toLowerCase()) : null;
      const total = await redis(['ZCARD', SCORES]);
      return res.status(200).json({ top, me, total });
    }

    if (req.method === 'POST') {
      let body = req.body;
      if (typeof body === 'string') body = JSON.parse(body || '{}');
      body = body || {};
      // anti-triche : chaque partie reçoit un ticket au décollage. Un score ne compte que s'il arrive avec le ticket de sa partie,
      // et s'il est possible pour le temps passé depuis le décollage (au plus PTS_PAR_SEC points par seconde, plus une petite avance)
      if (body.action === 'partie') {
        if (await tooMany(req, 'partie', 60)) return slowDown(res);
        const partie = crypto.randomBytes(16).toString('hex');
        await redis(['SET', `cf:partie:${partie}`, String(Date.now()), 'EX', PARTIE_TTL]);
        return res.status(200).json({ partie });
      }
      if (await tooMany(req, 'score', 40)) return slowDown(res);
      const name = clean(body.name), key = name.toLowerCase();
      const token = String(body.token || '').slice(0, 64), score = Math.floor(Number(body.score));
      if (name.length < 2) return res.status(400).json({ error: 'Ton nom doit avoir au moins 2 lettres.' });
      if (token.length < 16) return res.status(400).json({ error: 'Code joueur invalide.' });
      // droit à l'effacement (RGPD) : le joueur retire son nom et son score, avec son code secret
      if (body.action === 'delete') {
        if (await redis(['HGET', OWNERS, key]) !== token) return res.status(403).json({ error: 'Ce nom n\'est pas à toi.' });
        await redis(['ZREM', SCORES, key]); await redis(['HDEL', NAMES, key]); await redis(['HDEL', OWNERS, key]);
        if (await redis(['HGET', LOOKS, lookOf(key)]) === key) await redis(['HDEL', LOOKS, lookOf(key)]);
        return res.status(200).json({ deleted: true });
      }
      if (badName(name)) return res.status(400).json({ error: 'Ce nom n\'est pas autorisé. Choisis un nom gentil !' });
      if (!Number.isFinite(score) || score < 0 || score > 5000000) return res.status(400).json({ error: 'Score invalide.' });
      // le score ne compte que s'il vient d'une vraie partie (ticket valable, utilisable une seule fois)
      let counted = 0;
      const partie = typeof body.partie === 'string' && /^[a-f0-9]{32}$/.test(body.partie) ? body.partie : '';
      if (partie && score > 0) {
        const t0 = Number(await redis(['GET', `cf:partie:${partie}`]));
        if (t0) {
          await redis(['DEL', `cf:partie:${partie}`]);
          const secs = Math.max(0, (Date.now() - t0) / 1000);
          if (score > PTS_AVANCE + PTS_PAR_SEC * secs) return res.status(400).json({ error: 'Ce score est impossible pour la durée de la partie : il ne compte pas.' });
          counted = score;
        }
      }
      // le premier joueur qui prend un nom le garde, grâce à son code secret
      // pas plus de 10 nouveaux noms par jour depuis la même adresse (sinon quelqu'un pourrait réserver tous les noms)
      if (!(await redis(['HEXISTS', OWNERS, key])) && await tooMany(req, 'nom', 10, 86400)) return res.status(429).json({ error: 'Trop de nouveaux noms aujourd\'hui. Réessaie demain.' });
      // un nom déjà pris, même écrit un peu autrement, reste à son premier joueur
      if (!(await redis(['HEXISTS', OWNERS, key]))) {
        await fillLooks();
        const look = lookOf(name);
        if (!look) return res.status(400).json({ error: 'Ton nom doit avoir au moins 2 lettres.' });
        await redis(['HSETNX', LOOKS, look, key]);
        const holder = await redis(['HGET', LOOKS, look]);
        if (holder !== key && await redis(['HGET', OWNERS, holder]) !== token) return res.status(409).json({ error: 'Ce nom est déjà pris par un autre joueur. Choisis-en un autre.' });
      }
      await redis(['HSETNX', OWNERS, key, token]);
      if (await redis(['HGET', OWNERS, key]) !== token) return res.status(409).json({ error: 'Ce nom est déjà pris par un autre joueur. Choisis-en un autre.' });
      await redis(['HSET', NAMES, key, name]);
      // on garde seulement le meilleur score de chaque joueur
      await redis(['ZADD', SCORES, 'GT', counted, key]);
      const me = await rankOf(key);
      const total = await redis(['ZCARD', SCORES]);
      return res.status(200).json({ me, total });
    }

    return res.status(405).json({ error: 'Méthode non prise en charge.' });
  } catch (e) {
    return res.status(500).json({ error: 'Le classement ne répond pas, réessaie plus tard.' });
  }
};
