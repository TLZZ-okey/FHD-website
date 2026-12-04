'use strict';
/*
 * Administration du site François-Henri Désérable.
 *
 * Petit serveur Node.js SANS dépendance externe (réduit le risque « chaîne
 * d'approvisionnement », OWASP A03). Il permet, après authentification, d'ajouter
 * ou de retirer des livres (avec photo de couverture), des dates d'agenda et des
 * articles de presse. Le contenu est écrit dans le volume partagé /srv/contenu :
 *   /srv/contenu/data.js        contenu du site (lu par les 3 versions à la place de js/data.js)
 *   /srv/contenu/uploads/       photos envoyées
 *   /srv/contenu/historique/    sauvegarde de chaque version précédente de data.js
 *
 * Configuration (deploy/admin.env, créé par deploy/initialiser-admin.sh, jamais commité) :
 *   ADMIN_CHEMIN               chemin secret de la page, ex. « gestion-3f9c… »
 *   ADMIN_UTILISATEUR          identifiant
 *   ADMIN_MOT_DE_PASSE_HASH    empreinte scrypt du mot de passe
 *   ADMIN_COOKIE_SECURE        « true » quand le site est servi en HTTPS
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const vm = require('vm');

// ---------------------------------------------------------------- configuration
const DOSSIER = process.env.ADMIN_DOSSIER || '/srv/contenu';
const FICHIER_DATA = path.join(DOSSIER, 'data.js');
const DOSSIER_UPLOADS = path.join(DOSSIER, 'uploads');
const DOSSIER_HISTO = path.join(DOSSIER, 'historique');
const SEED = process.env.ADMIN_SEED || path.join(__dirname, 'seed', 'data.js');
const PUBLIC = path.join(__dirname, 'public');
const PORT = Number(process.env.ADMIN_PORT || 8080);

const CHEMIN = process.env.ADMIN_CHEMIN || '';
const UTILISATEUR = process.env.ADMIN_UTILISATEUR || '';
const HASH = process.env.ADMIN_MOT_DE_PASSE_HASH || '';
const COOKIE_SECURE = process.env.ADMIN_COOKIE_SECURE === 'true';

const DUREE_INACTIVITE = 30 * 60 * 1000;      // déconnexion après 30 min sans activité
const DUREE_MAX_SESSION = 8 * 3600 * 1000;    // et au plus 8 h après la connexion
const ECHECS_MAX = 5;                          // tentatives ratées avant blocage
const DUREE_BLOCAGE = 15 * 60 * 1000;          // durée du blocage
const TAILLE_MAX_REQUETE = 8 * 1024 * 1024;   // 8 Mo (photo encodée comprise)
const TAILLE_MAX_IMAGE = 5 * 1024 * 1024;     // 5 Mo
const HISTORIQUE_MAX = 30;

function journal(message, details) {
  const extra = details ? ' ' + Object.entries(details).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ') : '';
  console.log(`${new Date().toISOString()} [admin] ${message}${extra}`);
}

// Refuser de démarrer avec une configuration faible ou incomplète (« fail closed », A02 / A10)
function verifierConfiguration() {
  const erreurs = [];
  if (!/^[a-z0-9-]{20,80}$/.test(CHEMIN)) erreurs.push('ADMIN_CHEMIN absent ou trop court (20 caractères a-z, 0-9, - au minimum)');
  if (!/^[A-Za-z0-9._@-]{3,64}$/.test(UTILISATEUR)) erreurs.push('ADMIN_UTILISATEUR absent ou invalide');
  if (!/^scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/.test(HASH)) erreurs.push('ADMIN_MOT_DE_PASSE_HASH absent ou invalide');
  if (erreurs.length) {
    erreurs.forEach((e) => journal('configuration invalide : ' + e));
    journal('arrêt : lancez deploy/initialiser-admin.sh pour créer deploy/admin.env');
    process.exit(1);
  }
}

// ---------------------------------------------------------------- mot de passe (scrypt)
function scryptAsync(motDePasse, sel, longueur, options) {
  return new Promise((ok, ko) => crypto.scrypt(motDePasse, sel, longueur, options, (e, cle) => (e ? ko(e) : ok(cle))));
}
async function verifierMotDePasse(motDePasse) {
  const [, n, r, p, selB64, hashB64] = HASH.split('$');
  const attendu = Buffer.from(hashB64, 'base64');
  const calcule = await scryptAsync(String(motDePasse), Buffer.from(selB64, 'base64'), attendu.length,
    { N: Number(n), r: Number(r), p: Number(p), maxmem: 256 * 1024 * 1024 });
  return calcule.length === attendu.length && crypto.timingSafeEqual(calcule, attendu);
}
function egaliteSure(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ---------------------------------------------------------------- sessions
const sessions = new Map(); // id -> { csrf, creee, vue }
const NOM_COOKIE = 'fhd_admin';

function lireCookie(req) {
  const brut = req.headers.cookie || '';
  for (const morceau of brut.split(';')) {
    const [nom, ...reste] = morceau.trim().split('=');
    if (nom === NOM_COOKIE) return reste.join('=');
  }
  return null;
}
function sessionCourante(req) {
  const id = lireCookie(req);
  if (!id || !/^[a-f0-9]{64}$/.test(id)) return null;
  const s = sessions.get(id);
  if (!s) return null;
  const maintenant = Date.now();
  if (maintenant - s.vue > DUREE_INACTIVITE || maintenant - s.creee > DUREE_MAX_SESSION) {
    sessions.delete(id);
    return null;
  }
  s.vue = maintenant;
  return { id, ...s };
}
function cookieSession(valeur, maxAgeSecondes) {
  return [
    `${NOM_COOKIE}=${valeur}`, `Path=/${CHEMIN}/`, 'HttpOnly', 'SameSite=Strict',
    `Max-Age=${maxAgeSecondes}`, COOKIE_SECURE ? 'Secure' : '',
  ].filter(Boolean).join('; ');
}
setInterval(() => {
  const maintenant = Date.now();
  for (const [id, s] of sessions) {
    if (maintenant - s.vue > DUREE_INACTIVITE || maintenant - s.creee > DUREE_MAX_SESSION) sessions.delete(id);
  }
}, 60 * 1000).unref();

// ---------------------------------------------------------------- anti force brute
const echecs = new Map(); // ip -> { nombre, debut, bloqueJusqua }
const echecsGlobaux = { nombre: 0, debut: Date.now() };

function estBloque(ip) {
  const maintenant = Date.now();
  if (maintenant - echecsGlobaux.debut > DUREE_BLOCAGE) { echecsGlobaux.nombre = 0; echecsGlobaux.debut = maintenant; }
  if (echecsGlobaux.nombre >= 50) return true; // attaque distribuée : on coupe les connexions un moment
  const e = echecs.get(ip);
  return Boolean(e && e.bloqueJusqua && e.bloqueJusqua > maintenant);
}
function noterEchec(ip) {
  const maintenant = Date.now();
  echecsGlobaux.nombre++;
  let e = echecs.get(ip);
  if (!e || maintenant - e.debut > DUREE_BLOCAGE) e = { nombre: 0, debut: maintenant, bloqueJusqua: 0 };
  e.nombre++;
  if (e.nombre >= ECHECS_MAX) e.bloqueJusqua = maintenant + DUREE_BLOCAGE;
  echecs.set(ip, e);
  return e;
}

// ---------------------------------------------------------------- contenu du site
let site = null;

function lireDataJs(fichier) {
  const code = fs.readFileSync(fichier, 'utf8');
  const bac = { window: {} };
  vm.runInNewContext(code, bac, { timeout: 1000 }); // fichier de confiance : copie du dépôt ou écrit par ce serveur
  if (!bac.window.SITE || !Array.isArray(bac.window.SITE.livres)) throw new Error('data.js sans window.SITE.livres');
  return bac.window.SITE;
}
function nouvelId() { return crypto.randomBytes(6).toString('hex'); }

function chargerContenu() {
  fs.mkdirSync(DOSSIER_UPLOADS, { recursive: true });
  fs.mkdirSync(DOSSIER_HISTO, { recursive: true });
  if (!fs.existsSync(FICHIER_DATA)) {
    journal('premier démarrage : contenu initialisé depuis le dépôt', { source: SEED });
    site = lireDataJs(SEED);
  } else {
    site = lireDataJs(FICHIER_DATA);
  }
  site.agenda = site.agenda || [];
  site.presse = site.presse || [];
  // Identifiants stables pour pouvoir retirer une entrée sans ambiguïté
  for (const liste of [site.agenda, site.presse]) for (const e of liste) if (!e.id) e.id = nouvelId();
  if (!fs.existsSync(FICHIER_DATA)) ecrireContenuSync('initialisation');
}

function contenuEnJs() {
  return '/* Contenu du site — généré par la page d\'administration. Ne pas modifier à la main sur le serveur. */\n'
    + 'window.SITE = ' + JSON.stringify(site, null, 2) + ';\n';
}
function ecrireContenuSync(raison) {
  const tmp = FICHIER_DATA + '.tmp';
  fs.writeFileSync(tmp, contenuEnJs(), { mode: 0o644 });
  fs.renameSync(tmp, FICHIER_DATA);
  journal('contenu enregistré', { raison });
}
let fileEcriture = Promise.resolve();
function enregistrer(raison) {
  // Écritures en file d'attente + sauvegarde de la version précédente (intégrité, A08)
  fileEcriture = fileEcriture.then(async () => {
    if (fs.existsSync(FICHIER_DATA)) {
      const horodatage = new Date().toISOString().replace(/[:.]/g, '-');
      await fsp.copyFile(FICHIER_DATA, path.join(DOSSIER_HISTO, `data-${horodatage}.js`));
      const anciens = (await fsp.readdir(DOSSIER_HISTO)).filter((f) => f.startsWith('data-')).sort();
      for (const f of anciens.slice(0, Math.max(0, anciens.length - HISTORIQUE_MAX))) await fsp.unlink(path.join(DOSSIER_HISTO, f));
    }
    const tmp = FICHIER_DATA + '.tmp';
    await fsp.writeFile(tmp, contenuEnJs(), { mode: 0o644 });
    await fsp.rename(tmp, FICHIER_DATA);
    journal('contenu enregistré', { raison });
  });
  return fileEcriture;
}

// ---------------------------------------------------------------- validation des saisies (A05)
class ErreurSaisie extends Error {}

function texte(objet, champ, max, requis) {
  const v = objet[champ];
  if (v === undefined || v === null || v === '') {
    if (requis) throw new ErreurSaisie(`Le champ « ${champ} » est obligatoire.`);
    return '';
  }
  if (typeof v !== 'string') throw new ErreurSaisie(`Le champ « ${champ} » est invalide.`);
  // retire les caractères de contrôle (sauf retours à la ligne) et normalise
  const propre = v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '').trim();
  if (requis && !propre) throw new ErreurSaisie(`Le champ « ${champ} » est obligatoire.`);
  if (propre.length > max) throw new ErreurSaisie(`Le champ « ${champ} » dépasse ${max} caractères.`);
  return propre;
}
function lien(objet, champ) {
  const v = texte(objet, champ, 500, false);
  if (!v) return '';
  let u;
  try { u = new URL(v); } catch { throw new ErreurSaisie(`Le lien « ${champ} » n'est pas une adresse valide.`); }
  // seulement http(s) : bloque « javascript: », « data: »… (XSS dans les liens du site)
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ErreurSaisie(`Le lien « ${champ} » doit commencer par https:// ou http://.`);
  return u.toString();
}
function dateIso(objet, champ) {
  const v = texte(objet, champ, 10, true);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new ErreurSaisie(`La date doit être au format AAAA-MM-JJ.`);
  const d = new Date(v + 'T00:00:00Z');
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) throw new ErreurSaisie('Cette date n\'existe pas.');
  return v;
}
function annee(objet, champ) {
  const n = Number(objet[champ]);
  if (!Number.isInteger(n) || n < 1900 || n > 2100) throw new ErreurSaisie('L\'année doit être comprise entre 1900 et 2100.');
  return n;
}
function couleur(objet, champ) {
  const v = texte(objet, champ, 7, false);
  if (!v) return '#5b554c';
  if (!/^#[0-9a-fA-F]{6}$/.test(v)) throw new ErreurSaisie('La couleur doit être au format #RRGGBB.');
  return v;
}

// Photo envoyée en base64 : type vérifié sur le CONTENU (pas sur le nom), nom aléatoire
async function enregistrerImage(image) {
  if (!image || typeof image.base64 !== 'string') throw new ErreurSaisie('La photo de couverture est obligatoire.');
  if (image.base64.length > Math.ceil(TAILLE_MAX_IMAGE * 4 / 3) + 4) throw new ErreurSaisie('La photo dépasse 5 Mo.');
  const octets = Buffer.from(image.base64, 'base64');
  if (!octets.length || octets.length > TAILLE_MAX_IMAGE) throw new ErreurSaisie('La photo dépasse 5 Mo ou est vide.');
  let extension = null;
  if (octets[0] === 0xff && octets[1] === 0xd8 && octets[2] === 0xff) extension = 'jpg';
  else if (octets.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) extension = 'png';
  else if (octets.subarray(0, 4).toString('latin1') === 'RIFF' && octets.subarray(8, 12).toString('latin1') === 'WEBP') extension = 'webp';
  if (!extension) throw new ErreurSaisie('La photo doit être au format JPEG, PNG ou WebP.');
  const nom = `${crypto.randomBytes(12).toString('hex')}.${extension}`;
  await fsp.writeFile(path.join(DOSSIER_UPLOADS, nom), octets, { mode: 0o644, flag: 'wx' });
  return `uploads/${nom}`;
}
async function supprimerImage(chemin) {
  if (typeof chemin !== 'string' || !/^uploads\/[a-f0-9]{24}\.(jpg|png|webp)$/.test(chemin)) return; // jamais en dehors de uploads/
  await fsp.unlink(path.join(DOSSIER, chemin)).catch(() => {});
}
function idLivre(titre) {
  const base = titre.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'livre';
  let id = base; let i = 2;
  while (site.livres.some((l) => l.id === id)) id = `${base}-${i++}`;
  return id;
}

// ---------------------------------------------------------------- HTTP
const ENTETES_SECURITE = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};
function repondre(res, statut, corps, type, entetes) {
  const contenu = Buffer.isBuffer(corps) ? corps : Buffer.from(corps);
  res.writeHead(statut, { ...ENTETES_SECURITE, 'Content-Type': type, 'Content-Length': contenu.length, ...(entetes || {}) });
  res.end(contenu);
}
function json(res, statut, objet, entetes) { repondre(res, statut, JSON.stringify(objet), 'application/json; charset=utf-8', entetes); }
function introuvable(res) { repondre(res, 404, 'Not Found', 'text/plain; charset=utf-8'); } // même réponse partout : ne révèle rien

function lireCorpsJson(req) {
  return new Promise((ok, ko) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return ko(new ErreurSaisie('Type de contenu non accepté.'));
    const morceaux = []; let taille = 0;
    req.on('data', (m) => {
      taille += m.length;
      if (taille > TAILLE_MAX_REQUETE) { ko(new ErreurSaisie('Requête trop volumineuse.')); req.destroy(); return; }
      morceaux.push(m);
    });
    req.on('end', () => {
      try {
        const v = JSON.parse(Buffer.concat(morceaux).toString('utf8'));
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
        ok(v);
      } catch { ko(new ErreurSaisie('Données illisibles.')); }
    });
    req.on('error', ko);
  });
}

const FICHIERS_STATIQUES = {
  '': ['index.html', 'text/html; charset=utf-8'],
  'admin.js': ['admin.js', 'text/javascript; charset=utf-8'],
  'admin.css': ['admin.css', 'text/css; charset=utf-8'],
};
const cacheStatique = {};
function servirStatique(res, nom) {
  const [fichier, type] = FICHIERS_STATIQUES[nom];
  if (!cacheStatique[fichier]) cacheStatique[fichier] = fs.readFileSync(path.join(PUBLIC, fichier));
  repondre(res, 200, cacheStatique[fichier], type);
}

function ipClient(req) { return req.socket.remoteAddress || 'inconnue'; }

// Protection CSRF : même origine + jeton lié à la session (A01)
function verifierOrigine(req) {
  const origine = req.headers.origin;
  if (!origine) return true; // navigateurs anciens ; le jeton CSRF reste exigé
  try { return new URL(origine).host === req.headers.host; } catch { return false; }
}

async function routeur(req, res) {
  const url = new URL(req.url, 'http://local');
  const base = `/${CHEMIN}/`;
  if (url.pathname === `/${CHEMIN}`) return repondre(res, 301, '', 'text/plain', { Location: base });
  if (!url.pathname.startsWith(base)) return introuvable(res);
  const route = url.pathname.slice(base.length);
  const methode = req.method;
  const ip = ipClient(req);

  if (methode === 'GET' && Object.prototype.hasOwnProperty.call(FICHIERS_STATIQUES, route)) return servirStatique(res, route);
  if (!route.startsWith('api/')) return introuvable(res);

  if (methode !== 'GET' && !verifierOrigine(req)) {
    journal('requête refusée : origine étrangère', { ip, origine: req.headers.origin });
    return json(res, 403, { erreur: 'Requête refusée.' });
  }
  const session = sessionCourante(req);

  // ---- connexion / état
  if (route === 'api/session' && methode === 'GET') {
    if (!session) return json(res, 200, { connecte: false });
    return json(res, 200, { connecte: true, utilisateur: UTILISATEUR, csrf: session.csrf, motDePasseDeTest: MOT_DE_PASSE_DE_TEST });
  }
  if (route === 'api/connexion' && methode === 'POST') {
    if (estBloque(ip)) {
      journal('connexion refusée : trop de tentatives', { ip });
      return json(res, 429, { erreur: 'Trop de tentatives. Réessayez dans 15 minutes.' });
    }
    const corps = await lireCorpsJson(req);
    const identifiantOk = egaliteSure(String(corps.utilisateur || ''), UTILISATEUR);
    const motDePasseOk = await verifierMotDePasse(String(corps.motDePasse || '').slice(0, 256)); // calculé dans tous les cas (pas d'indice par le temps)
    if (!(identifiantOk && motDePasseOk)) {
      const e = noterEchec(ip);
      journal('échec de connexion', { ip, utilisateur: String(corps.utilisateur || '').slice(0, 64), tentatives: e.nombre });
      await new Promise((r) => setTimeout(r, 400 + crypto.randomInt(400)));
      return json(res, 401, { erreur: 'Identifiant ou mot de passe incorrect.' }); // même message dans tous les cas
    }
    echecs.delete(ip);
    if (session) sessions.delete(session.id); // nouvel identifiant de session à chaque connexion
    const id = crypto.randomBytes(32).toString('hex');
    const csrf = crypto.randomBytes(32).toString('hex');
    sessions.set(id, { csrf, creee: Date.now(), vue: Date.now() });
    journal('connexion réussie', { ip, utilisateur: UTILISATEUR });
    return json(res, 200, { connecte: true, utilisateur: UTILISATEUR, csrf, motDePasseDeTest: MOT_DE_PASSE_DE_TEST },
      { 'Set-Cookie': cookieSession(id, DUREE_MAX_SESSION / 1000) });
  }

  // ---- tout le reste exige une session valide et le jeton CSRF
  if (!session) return json(res, 401, { erreur: 'Session expirée : reconnectez-vous.' });
  if (methode !== 'GET' && !egaliteSure(req.headers['x-csrf-token'] || '', session.csrf)) {
    journal('requête refusée : jeton CSRF invalide', { ip });
    return json(res, 403, { erreur: 'Requête refusée.' });
  }

  if (route === 'api/deconnexion' && methode === 'POST') {
    sessions.delete(session.id);
    journal('déconnexion', { ip });
    return json(res, 200, { ok: true }, { 'Set-Cookie': cookieSession('', 0) });
  }
  if (route === 'api/contenu' && methode === 'GET') {
    return json(res, 200, {
      livres: site.livres.map((l) => ({ id: l.id, titre: l.titre, annee: l.annee, genre: l.genre, image: l.image })),
      agenda: [...site.agenda].sort((a, b) => (a.date < b.date ? 1 : -1)).map((e) => ({ id: e.id, date: e.date, titre: e.titre, ville: e.ville })),
      presse: site.presse.map((a) => ({ id: a.id, media: a.media, date: a.date, titre: a.titre })),
    });
  }
  if (route === 'api/export' && methode === 'GET') {
    journal('export de data.js', { ip });
    return repondre(res, 200, contenuEnJs(), 'text/javascript; charset=utf-8', { 'Content-Disposition': 'attachment; filename="data.js"' });
  }

  // ---- livres
  if (route === 'api/livres' && methode === 'POST') {
    const c = await lireCorpsJson(req);
    const livre = {
      titre: texte(c, 'titre', 150, true),
      sousTitre: texte(c, 'sousTitre', 200, false),
      parution: texte(c, 'parution', 40, false),
      annee: annee(c, 'annee'),
      editeur: texte(c, 'editeur', 80, false) || 'Gallimard',
      genre: texte(c, 'genre', 40, true),
      couleur: couleur(c, 'couleur'),
      resume: texte(c, 'resume', 4000, true),
      prix: texte(c, 'prix', 1000, false).split('\n').map((p) => p.trim()).filter(Boolean).slice(0, 10),
    };
    if (!livre.sousTitre) delete livre.sousTitre;
    if (!livre.parution) delete livre.parution;
    livre.image = await enregistrerImage(c.image);
    livre.id = idLivre(livre.titre);
    const ordonne = { id: livre.id, titre: livre.titre, sousTitre: livre.sousTitre, parution: livre.parution, annee: livre.annee,
      editeur: livre.editeur, genre: livre.genre, couleur: livre.couleur, image: livre.image, resume: livre.resume, prix: livre.prix };
    Object.keys(ordonne).forEach((k) => ordonne[k] === undefined && delete ordonne[k]);
    site.livres.push(ordonne);
    site.livres.sort((a, b) => b.annee - a.annee); // du plus récent au plus ancien, comme sur le site
    await enregistrer(`ajout du livre « ${ordonne.titre} »`);
    journal('livre ajouté', { ip, id: ordonne.id });
    return json(res, 201, { ok: true, id: ordonne.id });
  }
  let m = route.match(/^api\/livres\/([a-z0-9-]{1,60})$/);
  if (m && methode === 'DELETE') {
    const i = site.livres.findIndex((l) => l.id === m[1]);
    if (i < 0) return json(res, 404, { erreur: 'Livre introuvable.' });
    if (site.carrousel && site.carrousel.une && site.carrousel.une.livre === m[1]) {
      return json(res, 409, { erreur: 'Ce livre est affiché en tête du carrousel : il ne peut pas être retiré.' });
    }
    const [retire] = site.livres.splice(i, 1);
    if (site.carrousel && Array.isArray(site.carrousel.livres)) site.carrousel.livres = site.carrousel.livres.filter((id) => id !== retire.id);
    await enregistrer(`retrait du livre « ${retire.titre} »`);
    await supprimerImage(retire.image);
    journal('livre retiré', { ip, id: retire.id });
    return json(res, 200, { ok: true });
  }

  // ---- agenda
  if (route === 'api/agenda' && methode === 'POST') {
    const c = await lireCorpsJson(req);
    const e = {
      id: nouvelId(), date: dateIso(c, 'date'), heure: texte(c, 'heure', 30, false), type: texte(c, 'type', 60, true),
      titre: texte(c, 'titre', 200, true), lieu: texte(c, 'lieu', 120, true), adresse: texte(c, 'adresse', 200, false),
      ville: texte(c, 'ville', 80, true), url: lien(c, 'url'),
    };
    ['heure', 'adresse'].forEach((k) => { if (!e[k]) delete e[k]; });
    site.agenda.push(e);
    site.agenda.sort((a, b) => (a.date < b.date ? 1 : -1));
    await enregistrer(`ajout d'une date d'agenda (${e.date})`);
    journal('date d\'agenda ajoutée', { ip, id: e.id });
    return json(res, 201, { ok: true, id: e.id });
  }
  m = route.match(/^api\/agenda\/([a-f0-9]{12})$/);
  if (m && methode === 'DELETE') {
    const i = site.agenda.findIndex((e) => e.id === m[1]);
    if (i < 0) return json(res, 404, { erreur: 'Date introuvable.' });
    const [retire] = site.agenda.splice(i, 1);
    await enregistrer(`retrait d'une date d'agenda (${retire.date})`);
    journal('date d\'agenda retirée', { ip, id: retire.id });
    return json(res, 200, { ok: true });
  }

  // ---- presse
  if (route === 'api/presse' && methode === 'POST') {
    const c = await lireCorpsJson(req);
    const a = {
      id: nouvelId(), media: texte(c, 'media', 120, true), date: texte(c, 'date', 40, true), titre: texte(c, 'titre', 250, true),
      extrait: texte(c, 'extrait', 600, false), livre: texte(c, 'livre', 150, false), url: lien(c, 'url'),
    };
    site.presse.unshift(a); // les plus récents en premier
    await enregistrer(`ajout d'un article de presse (${a.media})`);
    journal('article de presse ajouté', { ip, id: a.id });
    return json(res, 201, { ok: true, id: a.id });
  }
  m = route.match(/^api\/presse\/([a-f0-9]{12})$/);
  if (m && methode === 'DELETE') {
    const i = site.presse.findIndex((a) => a.id === m[1]);
    if (i < 0) return json(res, 404, { erreur: 'Article introuvable.' });
    const [retire] = site.presse.splice(i, 1);
    await enregistrer(`retrait d'un article de presse (${retire.media})`);
    journal('article de presse retiré', { ip, id: retire.id });
    return json(res, 200, { ok: true });
  }

  return introuvable(res);
}

// ---------------------------------------------------------------- démarrage
verifierConfiguration();
let MOT_DE_PASSE_DE_TEST = false;
chargerContenu();

const serveur = http.createServer((req, res) => {
  routeur(req, res).catch((e) => {
    // Erreurs gérées proprement : message neutre côté visiteur, détail dans le journal (A10)
    if (e instanceof ErreurSaisie) return json(res, 400, { erreur: e.message });
    journal('erreur interne', { message: e && e.message });
    if (!res.headersSent) json(res, 500, { erreur: 'Erreur interne. Réessayez plus tard.' });
    else res.destroy();
  });
});
serveur.headersTimeout = 20 * 1000;
serveur.requestTimeout = 60 * 1000;
serveur.listen(PORT, async () => {
  MOT_DE_PASSE_DE_TEST = await verifierMotDePasse('password').catch(() => false);
  journal('administration démarrée', { port: PORT, chemin: `/${CHEMIN}/` });
  if (MOT_DE_PASSE_DE_TEST) journal('ATTENTION : le mot de passe de test « password » est utilisé. Changez-le avant toute mise en ligne.');
});
process.on('unhandledRejection', (e) => journal('erreur non gérée', { message: e && e.message }));
process.on('SIGTERM', () => serveur.close(() => process.exit(0)));
