const crypto = require('crypto');
// Sauvegarde partagée entre les appareils d'un même joueur (fonction Vercel)
// Seulement si le joueur lie ses appareils : chaque appareil lié garde une clé secrète (jamais montrée),
// et le serveur garde UNE copie de la partie, rangée sous l'empreinte de cette clé (pas la clé elle-même).
// Pour lier un nouvel appareil, un appareil déjà lié demande un code de 6 lettres valable 10 minutes, utilisable une fois.
// La copie s'efface toute seule après 400 jours sans partie, ou tout de suite avec « Effacer la copie en ligne ».
// Même base Upstash Redis que le classement mondial (Vercel > Storage).
const envEnding = ends => { for (const e of ends) { const k = Object.keys(process.env).find(n => n.endsWith(e) && !n.includes('READ_ONLY')); if (k) return process.env[k]; } };
const DB_URL = envEnding(['KV_REST_API_URL', 'REDIS_REST_URL']);
const DB_TOKEN = envEnding(['KV_REST_API_TOKEN', 'REDIS_REST_TOKEN']);
const KEEP = 400 * 24 * 3600;
const CODE_TTL = 600;
const MAX_SAVE = 900000;
// pas de lettres qu'on confond (0/O, 1/I/L)
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
// ces données restent propres à chaque appareil : on ne les reçoit jamais
const LOCAL_ONLY = ['comete-lien', 'comete-copie', 'comete-onglet'];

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

// sécurité : une même adresse ne peut pas envoyer des centaines de demandes par minute (robots, devinettes de codes)
const ipOf = req => String(req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0] || 'inconnu').trim().slice(0, 64);
async function tooMany(req, what, max, secs = 60) {
  const k = `cf:limite:${what}:${ipOf(req)}:${Math.floor(Date.now() / (secs * 1000))}`;
  const n = await redis(['INCR', k]);
  if (n === 1) await redis(['EXPIRE', k, secs + 30]);
  return n > max;
}
const slowDown = res => { res.setHeader('Retry-After', '60'); return res.status(429).json({ error: 'Trop de demandes d\'un coup. Réessaie dans une minute.' }); };

const okSecret = s => typeof s === 'string' && /^[0-9a-f]{32,64}$/.test(s);
const saveKey = s => 'cf:synchro:' + crypto.createHash('sha256').update(s).digest('hex');
const codeKey = c => 'cf:lien:' + c;
const cleanCode = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
// une partie = des paires texte -> texte dont les noms commencent par comete-
function okSave(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return false;
  const keys = Object.keys(d);
  if (!keys.length || keys.length > 200) return false;
  let size = 0;
  for (const k of keys) {
    if (!/^comete-[a-z0-9-]{1,40}$/.test(k) || LOCAL_ONLY.includes(k) || typeof d[k] !== 'string') return false;
    size += k.length + d[k].length;
  }
  return size <= MAX_SAVE;
}
async function readSave(secret) {
  const raw = await redis(['GET', saveKey(secret)]);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Demande inconnue.' });
  if (!DB_URL || !DB_TOKEN) return res.status(503).json({ error: 'La sauvegarde en ligne n\'est pas encore branchée.' });

  try {
    let body = req.body;
    if (typeof body === 'string') body = JSON.parse(body || '{}');
    body = body || {};
    const { action } = body;

    // un appareil lié regarde s'il y a plus récent ailleurs
    if (action === 'lire') {
      if (await tooMany(req, 'synchro-lire', 120)) return slowDown(res);
      if (!okSecret(body.secret)) return res.status(400).json({ error: 'Appareil inconnu.' });
      const cur = await readSave(body.secret);
      if (!cur) return res.status(404).json({ error: 'Plus de copie en ligne.', perdu: true });
      const since = Number(body.since) || 0;
      if (cur.t <= since) return res.status(200).json({ t: cur.t, pareil: true });
      return res.status(200).json({ t: cur.t, d: cur.d });
    }

    // un appareil lié envoie sa partie. base = la version qu'il avait reçue : si quelqu'un a envoyé plus récent entre-temps,
    // on ne l'écrase pas (sauf si le joueur a choisi de garder celle-ci : force)
    if (action === 'envoyer') {
      if (await tooMany(req, 'synchro-envoyer', 40)) return slowDown(res);
      if (!okSecret(body.secret)) return res.status(400).json({ error: 'Appareil inconnu.' });
      if (!okSave(body.d)) return res.status(400).json({ error: 'Partie trop grosse ou abîmée.' });
      const cur = await readSave(body.secret);
      const base = Number(body.base) || 0;
      if (cur && cur.t > base && !body.force) return res.status(409).json({ conflit: true, t: cur.t, d: cur.d });
      const t = Math.max(Date.now(), cur ? cur.t + 1 : 0);
      await redis(['SET', saveKey(body.secret), JSON.stringify({ t, d: body.d }), 'EX', KEEP]);
      return res.status(200).json({ t });
    }

    // un appareil lié demande un code pour en lier un autre
    if (action === 'code') {
      if (await tooMany(req, 'synchro-code', 10)) return slowDown(res);
      if (!okSecret(body.secret)) return res.status(400).json({ error: 'Appareil inconnu.' });
      if (!(await readSave(body.secret))) return res.status(404).json({ error: 'Plus de copie en ligne.', perdu: true });
      for (let i = 0; i < 8; i++) {
        let code = '';
        for (let j = 0; j < 6; j++) code += LETTERS[crypto.randomInt(LETTERS.length)];
        if (await redis(['SET', codeKey(code), body.secret, 'NX', 'EX', CODE_TTL])) return res.status(200).json({ code, ttl: CODE_TTL });
      }
      return res.status(503).json({ error: 'Pas de code libre pour l\'instant, réessaie.' });
    }

    // le nouvel appareil tape le code : il reçoit la clé (une seule fois) et la partie
    if (action === 'rejoindre') {
      if (await tooMany(req, 'synchro-rejoindre', 10)) return slowDown(res);
      const code = cleanCode(body.code);
      if (code.length !== 6) return res.status(400).json({ error: 'Le code a 6 lettres ou chiffres.' });
      const secret = await redis(['GETDEL', codeKey(code)]);
      if (!secret) return res.status(404).json({ error: 'Ce code ne marche pas ou a expiré. Demande un nouveau code sur ton autre appareil.' });
      const cur = await readSave(secret);
      if (!cur) return res.status(404).json({ error: 'La partie de l\'autre appareil n\'est plus en ligne.' });
      return res.status(200).json({ secret, t: cur.t, d: cur.d });
    }

    // droit à l'effacement : la copie en ligne disparaît (les autres appareils gardent leur partie, mais ne sont plus liés)
    if (action === 'effacer') {
      if (await tooMany(req, 'synchro-effacer', 10)) return slowDown(res);
      if (!okSecret(body.secret)) return res.status(400).json({ error: 'Appareil inconnu.' });
      await redis(['DEL', saveKey(body.secret)]);
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'Demande inconnue.' });
  } catch (e) {
    return res.status(500).json({ error: 'La sauvegarde en ligne ne répond pas. Réessaie plus tard.' });
  }
};
