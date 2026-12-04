# Page d'administration (Node.js, aucune dépendance externe)
# Construite depuis la racine du dépôt : docker compose s'en charge (service « admin »).
FROM node:22-alpine

WORKDIR /app
COPY admin/server.js ./server.js
COPY admin/public    ./public
# Contenu de départ, utilisé au tout premier démarrage (volume encore vide)
COPY js/data.js      ./seed/data.js

# Dossier du contenu partagé, appartenant à l'utilisateur non privilégié « node »
RUN mkdir -p /srv/contenu/uploads /srv/contenu/historique && chown -R node:node /srv/contenu
VOLUME /srv/contenu

USER node
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "server.js"]
