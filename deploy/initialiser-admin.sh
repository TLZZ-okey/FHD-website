#!/bin/sh
# Crée deploy/admin.env : compte administrateur + adresse secrète de la page d'administration.
#
#   ./deploy/initialiser-admin.sh                      compte de TEST admin / password
#   ./deploy/initialiser-admin.sh <identifiant>        demande le mot de passe (recommandé)
#
# Le fichier contient seulement une empreinte (scrypt) du mot de passe, jamais le mot de
# passe lui-même. Il n'est pas versionné dans git (voir .gitignore).
# Pour remplacer un fichier existant : FORCER=1 ./deploy/initialiser-admin.sh …
set -e
cd "$(dirname "$0")/.."
FICHIER=deploy/admin.env

if [ -e "$FICHIER" ] && [ "${FORCER:-0}" != 1 ]; then
  echo "$FICHIER existe déjà. Pour le remplacer : FORCER=1 $0 $*" >&2
  exit 1
fi

if [ -z "$1" ]; then
  UTILISATEUR=admin
  MOT_DE_PASSE=password
  echo "⚠  Compte de TEST : admin / password. À remplacer avant toute mise en ligne."
else
  UTILISATEUR="$1"
  printf "Mot de passe pour %s (12 caractères minimum) : " "$UTILISATEUR"
  stty -echo 2>/dev/null || true; read -r MOT_DE_PASSE; stty echo 2>/dev/null || true; echo
  if [ "${#MOT_DE_PASSE}" -lt 12 ]; then echo "Mot de passe trop court (12 caractères minimum)." >&2; exit 1; fi
fi

# Adresse imprévisible : « gestion- » + 24 caractères aléatoires
CHEMIN="gestion-$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')"

# Empreinte scrypt calculée dans un conteneur Node (rien à installer sur le serveur).
# Le mot de passe passe par l'entrée standard, jamais en argument visible.
HASH=$(printf '%s' "$MOT_DE_PASSE" | docker run --rm -i node:22-alpine node -e '
  const c = require("crypto"); let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
    const sel = c.randomBytes(16), N = 32768, r = 8, p = 1;
    const h = c.scryptSync(s, sel, 32, { N, r, p, maxmem: 256 * 1024 * 1024 });
    process.stdout.write(["scrypt", N, r, p, sel.toString("base64"), h.toString("base64")].join(":"));
  });')

umask 077
cat > "$FICHIER" <<FIN
# Généré par deploy/initialiser-admin.sh — NE PAS COMMITER, NE PAS PARTAGER
ADMIN_CHEMIN=$CHEMIN
ADMIN_UTILISATEUR=$UTILISATEUR
ADMIN_MOT_DE_PASSE_HASH=$HASH
# Mettre à true uniquement quand l'administration est servie en HTTPS
ADMIN_COOKIE_SECURE=false
FIN
echo "Créé : $FICHIER"
echo "Adresse de l'administration : http://<adresse-du-serveur>:8010/$CHEMIN/"
echo "Appliquez avec : docker compose up -d --build admin"
