# IVOIRENOVA — sauvegarde automatique des conversations

Cette mise à jour est un ajout ciblé au projet existant. Elle conserve les fichiers de l'application, l'API IA et le système de génération des réponses.

## Modifications

- `conversation-sync.js` : nouvelle couche de sauvegarde Firestore, récupération, écoute temps réel, reprise après reconnexion et suppression en cascade.
- `index.html` : chargement de la nouvelle couche, affichage du titre dès l'enregistrement du premier message, aperçu et dates dans « Mes conversations », et sauvegarde du message de réponse hors périmètre déjà produit par le comportement existant.
- `firestore.rules` : règles limitées au propriétaire pour les conversations et leurs messages.

Le code de génération des réponses IA (`/api/ask`) et les fichiers `api/` ne sont pas modifiés. La configuration Firebase existante est conservée.

## Structure Firestore

```text
users/{uid}/conversations/{conversationId}
users/{uid}/conversations/{conversationId}/messages/{messageId}
```

Les métadonnées de la conversation contiennent le titre, les dates, l'aperçu du dernier message, le nombre de messages et l'UID propriétaire. Chaque message est un document distinct avec un identifiant stable, son rôle, son contenu, sa date et son ordre.

## Étape obligatoire dans Firebase

Le fichier `firestore.rules` fourni doit être publié dans le projet Firebase utilisé par IVOIRENOVA :

1. Ouvrir Firebase Console et sélectionner le projet `ivoirenova-33758`.
2. Ouvrir **Firestore Database → Règles**.
3. Remplacer les règles existantes par le contenu du fichier `firestore.rules` fourni.
4. Cliquer sur **Publier**.
5. Déployer ensemble `index.html`, `conversation-sync.js`, `firebase-config.js`, `firebase-ivoirenova.js`, `api-config.js`, `api/` et les autres fichiers existants.

Sans publication des règles, Firestore peut refuser les lectures et écritures de conversations, même si le code est présent.

## Comportement de sauvegarde

- Le cache local est écrit immédiatement pour préserver la discussion en cours.
- Les conversations sont ensuite sauvegardées dans Firestore sous l'UID Firebase connecté.
- Le titre est visible dans l'historique dès l'enregistrement du premier message utilisateur, sans attendre la réponse IA.
- Les réponses IA sont sauvegardées lorsqu'elles sont ajoutées à l'historique local.
- Les sauvegardes échouées sont retentées ; l'événement `online` relance la synchronisation.
- Une suppression crée un marqueur local et supprime le document parent ainsi que ses documents `messages`. Si le réseau est coupé, la suppression cloud est retentée à la reconnexion.
- Les règles interdisent à un autre élève et à l'administrateur de lire les sous-collections de conversations d'un élève.

## Vérifications effectuées

- Vérification syntaxique de `conversation-sync.js` avec Node.js : réussie.
- Vérification syntaxique des 39 scripts JavaScript intégrés à `index.html` : réussie.
- Test automatisé avec une base Firestore simulée : création d'une conversation, enregistrement de deux messages, lecture dans l'ordre et suppression en cascade : réussi.

Le test avec le vrai projet Firebase, ses règles publiées et un navigateur réel reste à effectuer après déploiement. Le ZIP ne peut pas publier les règles à la place du propriétaire du projet.
