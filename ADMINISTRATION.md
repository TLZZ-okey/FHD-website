# Page d'administration

Elle permet d'**ajouter ou retirer** sans toucher au code :

- un **livre** : titre, sous-titre, année, date de parution, genre, éditeur, résumé,
  prix littéraires et **photo de couverture** (JPEG, PNG ou WebP, 5 Mo max.) ;
- une **date d'agenda** : date, heure, type, titre, lieu, adresse, ville, lien ;
- un **article de presse** : média, date, titre, extrait, livre concerné, lien.

Les changements apparaissent **immédiatement sur les trois versions** du site (ports
8001, 8002, 8003), qui partagent le même contenu.

## Mise en route

```bash
./deploy/initialiser-admin.sh   # crée deploy/admin.env avec le compte de TEST admin / password
docker compose up -d --build    # (re)lance les sites et l'administration
```

Le script affiche l'**adresse secrète** de la page, par exemple :

```
http://192.168.1.50:8010/gestion-3f9c1a7e5b2d8c4f6a0e1b9d/
```

Gardez-la pour vous (favori du navigateur). Elle est aussi dans `deploy/admin.env`,
ligne `ADMIN_CHEMIN`.

### Passer à un vrai compte (avant toute mise en ligne)

```bash
FORCER=1 ./deploy/initialiser-admin.sh mon-identifiant   # demande un mot de passe de 12 caractères minimum
docker compose up -d admin
```

Cela crée aussi une **nouvelle adresse secrète**. Tant que le compte de test est utilisé,
un bandeau jaune le rappelle en haut de la page.

## Comment c'est rangé

| Élément | Rôle |
|---|---|
| Conteneur `fhdeserable-admin` (port 8010) | La page d'administration et son serveur (`admin/`) |
| Volume Docker `fhdeserable-contenu` | Le contenu du site (`data.js`), les photos envoyées (`uploads/`) et les 30 dernières versions du contenu (`historique/`) |
| Les 3 sites | Lisent le contenu du volume (en lecture seule) à la place de leur `js/data.js` d'origine |

- **Au premier démarrage**, le contenu est copié depuis `js/data.js` du dépôt. Ensuite,
  **c'est l'administration qui fait foi** : modifier `js/data.js` dans git n'a plus
  d'effet sur les sites Docker.
- **Repartir du contenu du dépôt** : `docker compose down`, puis
  `docker volume rm fhdeserable-contenu`, puis `docker compose up -d --build`.
  Attention, cela efface les ajouts faits depuis l'administration et les photos envoyées.
- **Revenir à une version précédente** : les anciennes versions sont dans le volume,
  dossier `historique/` (`docker run --rm -v fhdeserable-contenu:/c alpine ls /c/historique`).
- **GitHub Pages** n'est pas concerné : c'est un hébergement de fichiers statiques. Pour y
  publier les changements, utilisez le lien **« Télécharger data.js »** de la page
  d'administration, remplacez `js/data.js` dans le dépôt, puis envoyez-le sur GitHub. Les
  photos envoyées sont dans le volume, dossier `uploads/` : copiez-les aussi dans le dépôt.

## Sécurité : ce qui est en place (OWASP Top 10 : 2025)

| Risque OWASP | Mesures |
|---|---|
| **A01 – Contrôle d'accès défaillant** | Toutes les actions exigent une session valide. Jeton anti-CSRF lié à la session + vérification de l'origine de la requête + cookie `SameSite=Strict`. Les sites n'ont qu'un accès en **lecture seule** au contenu. Identifiants et noms de fichiers strictement contrôlés (pas de traversée de répertoire). |
| **A02 – Mauvaise configuration** | Adresse imprévisible (`/gestion-` + 24 caractères aléatoires) : toute autre adresse répond 404, sans indice. En-têtes de sécurité stricts (CSP sans script inline, anti-iframe, `noindex`, `no-store`). Le serveur **refuse de démarrer** si la configuration est absente ou faible. Port 8010 ouvert au seul réseau de la maison (nftables). |
| **A03 – Chaîne d'approvisionnement** | **Aucune dépendance externe** : uniquement Node.js et sa bibliothèque standard, image officielle `node:22-alpine`. |
| **A04 – Défaillances cryptographiques** | Mot de passe stocké sous forme d'empreinte **scrypt** salée (jamais en clair). Identifiants de session et jetons de 256 bits aléatoires. Cookie `Secure` à activer dès que le site passe en HTTPS (`ADMIN_COOKIE_SECURE=true`). |
| **A05 – Injection** | Toutes les saisies sont validées (longueur, format de date, année, couleur). Les liens doivent commencer par `http(s)://` (bloque `javascript:`). Les photos sont vérifiées **sur leur contenu**, pas sur leur nom, puis renommées au hasard. Le site public et la page d'administration n'insèrent jamais de texte en HTML brut. |
| **A06 – Conception non sécurisée** | Le serveur d'administration est séparé des sites. Le conteneur tourne sans privilèges : utilisateur non-root, système de fichiers en lecture seule, aucune capacité Linux. Tailles maximales sur les requêtes et les photos. |
| **A07 – Authentification** | Blocage de 15 minutes après **5 échecs**, et coupure générale au-delà de 50 échecs (attaque répartie). Message d'erreur identique quel que soit le champ erroné, et temps de réponse constant. Nouvel identifiant de session à chaque connexion. Expiration après 30 min d'inactivité et 8 h au maximum. Mot de passe de 12 caractères minimum pour un vrai compte. |
| **A08 – Intégrité des données** | Écriture atomique du contenu (fichier temporaire puis renommage), écritures mises en file d'attente, sauvegarde automatique des 30 dernières versions. |
| **A09 – Journalisation** | Connexions réussies et échouées, blocages, requêtes refusées, ajouts et retraits sont journalisés avec l'adresse IP, sans jamais aucun mot de passe : `docker compose logs -f admin`. |
| **A10 – Conditions exceptionnelles** | Toute erreur est rattrapée : le visiteur reçoit un message neutre, le détail va dans le journal. Les délais de requête sont bornés. Le conteneur redémarre automatiquement s'il s'arrête. |

**À savoir.** L'adresse secrète complique la tâche des robots qui testent `/admin` ou
`/wp-admin`, mais elle ne remplace pas un bon mot de passe : la vraie protection, c'est
l'authentification et le blocage. Côté réseau, Docker fait voir toutes les connexions
comme venant d'une même adresse : le blocage après 5 échecs s'applique donc à tout le monde
pendant 15 minutes, y compris à vous. Pour une mise en ligne sur Internet, servez
l'administration **uniquement en HTTPS** et réservez-la si possible à votre adresse IP ou à
un VPN.
