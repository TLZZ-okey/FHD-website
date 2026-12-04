'use strict';
// Page d'administration : aucune donnée n'est insérée en HTML brut (textContent uniquement).
(function () {
  var csrf = null;
  var livresCourants = [];
  var $ = function (s) { return document.querySelector(s); };

  function afficherMessage(texte, erreur) {
    var m = $('#message');
    m.textContent = texte;
    m.className = 'message' + (erreur ? ' erreur' : '');
    m.hidden = false;
    clearTimeout(afficherMessage.t);
    afficherMessage.t = setTimeout(function () { m.hidden = true; }, erreur ? 8000 : 4000);
  }

  function api(methode, route, corps) {
    var options = { method: methode, credentials: 'same-origin', headers: {} };
    if (corps !== undefined) { options.headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(corps); }
    if (methode !== 'GET' && csrf) options.headers['X-CSRF-Token'] = csrf;
    return fetch('api/' + route, options).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (donnees) {
        if (r.status === 401 && route !== 'connexion') { montrerConnexion(); throw new Error(donnees.erreur || 'Session expirée.'); }
        if (!r.ok) throw new Error(donnees.erreur || 'Erreur ' + r.status);
        return donnees;
      });
    });
  }

  function montrerConnexion() {
    csrf = null;
    $('#vue-admin').hidden = true; $('#compte').hidden = true; $('#alerte-test').hidden = true;
    $('#vue-connexion').hidden = false;
    $('#form-connexion [name=utilisateur]').focus();
  }
  function montrerAdmin(session) {
    csrf = session.csrf;
    $('#nom-utilisateur').textContent = session.utilisateur;
    $('#alerte-test').hidden = !session.motDePasseDeTest;
    $('#vue-connexion').hidden = true; $('#vue-admin').hidden = false; $('#compte').hidden = false;
    charger();
  }

  // ---------- listes
  function ligne(principal, secondaire, onRetirer) {
    var li = document.createElement('li');
    var txt = document.createElement('div');
    var b = document.createElement('strong'); b.textContent = principal; txt.appendChild(b);
    var s = document.createElement('span'); s.textContent = secondaire; txt.appendChild(s);
    li.appendChild(txt);
    var bouton = document.createElement('button');
    bouton.type = 'button'; bouton.className = 'retirer'; bouton.textContent = 'Retirer';
    bouton.addEventListener('click', onRetirer);
    li.appendChild(bouton);
    return li;
  }
  function remplir(liste, elements, fabrique) {
    liste.replaceChildren();
    if (!elements.length) { var vide = document.createElement('li'); vide.className = 'vide'; vide.textContent = 'Aucun élément.'; liste.appendChild(vide); return; }
    elements.forEach(function (e) { liste.appendChild(fabrique(e)); });
  }
  function retirer(route, libelle) {
    if (!window.confirm('Retirer « ' + libelle + ' » du site ?')) return;
    api('DELETE', route).then(function () { afficherMessage('« ' + libelle + ' » a été retiré.'); charger(); })
      .catch(function (e) { afficherMessage(e.message, true); });
  }
  function charger() {
    return api('GET', 'contenu').then(function (c) {
      livresCourants = c.livres;
      remplir($('#liste-livres'), c.livres, function (l) {
        return ligne(l.titre, l.genre + ' · ' + l.annee, function () { retirer('livres/' + l.id, l.titre); });
      });
      remplir($('#liste-agenda'), c.agenda, function (e) {
        return ligne(e.date.split('-').reverse().join('/') + ' — ' + e.ville, e.titre, function () { retirer('agenda/' + e.id, e.titre); });
      });
      remplir($('#liste-presse'), c.presse, function (a) {
        return ligne(a.media + ' — ' + a.date, a.titre, function () { retirer('presse/' + a.id, a.titre); });
      });
      var choix = $('#choix-livre'); var valeur = choix.value;
      while (choix.options.length > 1) choix.remove(1);
      c.livres.forEach(function (l) { var o = document.createElement('option'); o.value = l.titre; o.textContent = l.titre; choix.appendChild(o); });
      choix.value = valeur;
    }).catch(function (e) { afficherMessage(e.message, true); });
  }

  // ---------- formulaires
  function valeurs(form) {
    var objet = {};
    Array.prototype.forEach.call(form.elements, function (el) {
      if (el.name && el.type !== 'file') objet[el.name] = el.value;
    });
    return objet;
  }
  function lireImage(fichier) {
    return new Promise(function (ok, ko) {
      if (!fichier) return ko(new Error('Choisissez une photo de couverture.'));
      if (fichier.size > 5 * 1024 * 1024) return ko(new Error('La photo dépasse 5 Mo.'));
      var lecteur = new FileReader();
      lecteur.onload = function () { ok({ nom: fichier.name, base64: String(lecteur.result).split(',')[1] }); };
      lecteur.onerror = function () { ko(new Error('Lecture de la photo impossible.')); };
      lecteur.readAsDataURL(fichier);
    });
  }
  function brancher(form, route, preparer, succes) {
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var bouton = form.querySelector('button[type=submit]');
      bouton.disabled = true;
      Promise.resolve(preparer(valeurs(form)))
        .then(function (corps) { return api('POST', route, corps); })
        .then(function () { afficherMessage(succes); form.reset(); $('#apercu-image').hidden = true; return charger(); })
        .catch(function (e) { afficherMessage(e.message, true); })
        .then(function () { bouton.disabled = false; });
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    $('#form-connexion').addEventListener('submit', function (ev) {
      ev.preventDefault();
      var f = ev.target; var corps = valeurs(f);
      api('POST', 'connexion', corps).then(function (s) { f.reset(); montrerAdmin(s); })
        .catch(function (e) { afficherMessage(e.message, true); f.motDePasse.value = ''; });
    });
    $('#bouton-deconnexion').addEventListener('click', function () {
      api('POST', 'deconnexion').finally(montrerConnexion);
    });
    document.querySelectorAll('[data-onglet]').forEach(function (b) {
      b.addEventListener('click', function () {
        document.querySelectorAll('[data-onglet]').forEach(function (x) { x.setAttribute('aria-selected', String(x === b)); });
        document.querySelectorAll('.onglet').forEach(function (s) { s.hidden = s.id !== 'onglet-' + b.dataset.onglet; });
      });
    });
    var champImage = $('#form-livre [name=image]');
    champImage.addEventListener('change', function () {
      var img = $('#apercu-image');
      if (champImage.files[0]) { img.src = URL.createObjectURL(champImage.files[0]); img.hidden = false; } else img.hidden = true;
    });
    brancher($('#form-livre'), 'livres', function (v) {
      return lireImage(champImage.files[0]).then(function (image) { v.image = image; v.annee = Number(v.annee); return v; });
    }, 'Livre ajouté : il apparaît maintenant sur les trois versions du site.');
    brancher($('#form-agenda'), 'agenda', function (v) { return v; }, 'Date ajoutée à l\'agenda.');
    brancher($('#form-presse'), 'presse', function (v) { return v; }, 'Article ajouté à la revue de presse.');

    api('GET', 'session').then(function (s) { if (s.connecte) montrerAdmin(s); else montrerConnexion(); })
      .catch(function () { montrerConnexion(); });
  });
})();
