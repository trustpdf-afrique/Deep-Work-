/* IVOIRENOVA — sauvegarde Firestore des conversations élève.
 * Couche additive : conserve l'IA et l'interface existantes, avec cache local immédiat.
 */
(function () {
  'use strict';

  const firebaseApi = () => window.ivoFirebase && window.ivoFirebase.ready ? window.ivoFirebase : null;
  const authUser = () => firebaseApi()?.currentUser?.() || null;
  const isStudent = () => {
    const user = authUser();
    return !!user && String(user.email || '').toLowerCase() !== 'ztv5525@gmail.com';
  };
  const uid = () => authUser()?.uid || '';
  const db = () => firebaseApi()?.db;
  const localKey = () => `ivoirenova_deleted_conversations_${uid()}`;
  const readTombstones = () => { try { const v = JSON.parse(localStorage.getItem(localKey()) || '[]'); return Array.isArray(v) ? v : []; } catch (_) { return []; } };
  const writeTombstones = rows => { try { localStorage.setItem(localKey(), JSON.stringify([...new Set(rows.map(String))])); } catch (_) {} };
  const addTombstone = id => writeTombstones([...readTombstones(), String(id)]);
  const removeTombstone = id => writeTombstones(readTombstones().filter(x => x !== String(id)));
  const nowIso = () => new Date().toISOString();
  const makeId = () => (window.crypto?.randomUUID ? crypto.randomUUID() : `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`);
  const statusElId = 'ivoConversationCloudStatus';
  const chains = new Map();
  const savedFingerprints = new Map();
  const queuedFingerprints = new Map();
  let unsubscribe = null;
  let lastStatus = '';

  function showStatus(message, kind = 'pending') {
    lastStatus = message;
    let node = document.getElementById(statusElId);
    if (!node) {
      node = document.createElement('div');
      node.id = statusElId;
      node.setAttribute('role', 'status');
      node.style.cssText = 'font:11px/1.4 system-ui,sans-serif;padding:3px 14px 6px;color:#64748b;min-height:16px;text-align:right;';
      const compose = document.querySelector('#studentMainDashboard .ivo-chat-compose');
      const anchor = compose || document.querySelector('#studentMainDashboard .bottom-chat-bar-new');
      if (anchor?.parentNode) anchor.parentNode.insertBefore(node, anchor);
      else document.body.appendChild(node);
    }
    node.textContent = message;
    node.dataset.state = kind;
    node.style.color = kind === 'error' ? '#b91c1c' : kind === 'success' ? '#15803d' : '#64748b';
  }

  function conversationsRef(ownerUid = uid()) {
    if (!ownerUid || !db()) throw new Error('Connexion Firebase requise.');
    return db().collection('users').doc(ownerUid).collection('conversations');
  }

  function normalizeConversation(row) {
    const c = { ...(row || {}) };
    c.id = String(c.id || makeId());
    c.title = String(c.title || 'Nouvelle conversation').trim().slice(0, 120);
    c.createdAt = c.createdAt || nowIso();
    c.updatedAt = c.updatedAt || c.createdAt;
    c.messages = Array.isArray(c.messages) ? c.messages : [];
    c.messages.forEach((message, index) => {
      if (!message.id) message.id = makeId();
      if (!message.at) message.at = c.updatedAt || c.createdAt;
      if (!Number.isFinite(Number(message.order))) message.order = index;
      if (message.role !== 'user' && message.role !== 'assistant') message.role = message.role === 'ai' ? 'assistant' : String(message.role || 'assistant');
    });
    return c;
  }

  function safeMessage(message, index) {
    const out = {
      id: String(message.id || makeId()),
      role: message.role === 'user' ? 'user' : 'assistant',
      text: String(message.text ?? ''),
      at: message.at || nowIso(),
      order: Number.isFinite(Number(message.order)) ? Number(message.order) : index
    };
    // Preserve small extra message fields used by existing IVOIRENOVA chat types.
    ['imageName', 'fileName', 'mimeType', 'attachmentName'].forEach(key => {
      if (typeof message[key] === 'string' && message[key].length <= 500) out[key] = message[key];
    });
    if (typeof message.image === 'string' && message.image.length < 650000) out.image = message.image;
    return out;
  }

  async function saveConversation(row, ownerUid = uid()) {
    if (!isStudent() || !ownerUid || ownerUid !== uid()) throw new Error('Session élève non autorisée.');
    const c = normalizeConversation(row);
    const ref = conversationsRef(ownerUid).doc(c.id);
    const last = c.messages[c.messages.length - 1];
    const metadata = {
      id: c.id,
      ownerUid,
      title: c.title || 'Conversation',
      createdAt: c.createdAt,
      updatedAt: c.updatedAt || nowIso(),
      pinned: !!c.pinned,
      conversationType: c.conversationType || null,
      missionId: c.missionId || null,
      missionTitle: c.missionTitle || null,
      context: c.context || null,
      messageCount: c.messages.length,
      lastMessagePreview: String(last?.text || '').slice(0, 180),
      serverUpdatedAt: firebase.firestore.FieldValue.serverTimestamp(),
      schemaVersion: 1
    };
    // Marquer le document en cours d'écriture : l'écoute temps réel ignore cet état
    // intermédiaire et ne peut donc pas réinjecter une liste de messages incomplète.
    await ref.set({ ...metadata, syncState: 'writing' }, { merge: true });
    for (let start = 0; start < c.messages.length; start += 400) {
      const batch = db().batch();
      c.messages.slice(start, start + 400).forEach((message, offset) => {
        const index = start + offset;
        const item = safeMessage(message, index);
        batch.set(ref.collection('messages').doc(item.id), item, { merge: true });
      });
      await batch.commit();
    }
    await ref.set({ ...metadata, syncState: 'ready' }, { merge: true });
    return { ...c, ownerUid };
  }

  async function listMyConversations(ownerUid = uid()) {
    if (!isStudent() || !ownerUid || ownerUid !== uid()) throw new Error('Session élève non autorisée.');
    const snap = await conversationsRef(ownerUid).orderBy('updatedAt', 'desc').get();
    const tombstones = new Set(readTombstones());
    const rows = [];
    for (const doc of snap.docs) {
      if (tombstones.has(doc.id)) continue;
      const data = doc.data() || {};
      if (data.syncState === 'writing') continue;
      const messageSnap = await doc.ref.collection('messages').get();
      const messages = messageSnap.docs.map(messageDoc => ({ id: messageDoc.id, ...messageDoc.data() }))
        .sort((a, b) => Number(a.order ?? a.index ?? 0) - Number(b.order ?? b.index ?? 0));
      rows.push({ ...data, id: doc.id, ownerUid, messages });
    }
    return rows;
  }

  async function deleteMyConversation(id, ownerUid = uid()) {
    if (!isStudent() || !ownerUid || ownerUid !== uid()) throw new Error('Session élève non autorisée.');
    const ref = conversationsRef(ownerUid).doc(String(id));
    while (true) {
      const snap = await ref.collection('messages').limit(400).get();
      if (snap.empty) break;
      const batch = db().batch();
      snap.docs.forEach(doc => batch.delete(doc.ref));
      await batch.commit();
    }
    await ref.delete();
  }

  function fingerprint(row) {
    try { return JSON.stringify(row); } catch (_) { return ''; }
  }

  function queueSave(row) {
    if (!row || !row.id || !isStudent()) return;
    const id = String(row.id);
    let snapshot;
    try { snapshot = normalizeConversation(JSON.parse(JSON.stringify(row))); }
    catch (_) { snapshot = normalizeConversation(row); }
    const mark = fingerprint(snapshot);
    if (!mark || savedFingerprints.get(id) === mark || queuedFingerprints.get(id) === mark) return;
    queuedFingerprints.set(id, mark);
    const previous = chains.get(id) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      let error;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await saveConversation(snapshot);
          savedFingerprints.set(id, mark);
          showStatus('Conversations synchronisées avec votre compte.', 'success');
          error = null;
          break;
        } catch (e) {
          error = e;
          const retryable = !navigator.onLine || /network|unavailable|deadline-exceeded|timeout|resource-exhausted/i.test(`${e.code || ''} ${e.message || ''}`);
          if (!retryable || attempt === 4) break;
          await new Promise(resolve => setTimeout(resolve, 600 * Math.pow(2, attempt)));
        }
      }
      if (error) {
        console.error('IVOIRENOVA : sauvegarde conversation impossible', error);
        showStatus(navigator.onLine ? 'Échec de synchronisation. Une copie locale est conservée ; nouvelle tentative prévue.' : 'Hors connexion. Une copie locale est conservée ; synchronisation en attente.', 'error');
        throw error;
      }
    });
    chains.set(id, next);
    next.finally(() => {
      if (chains.get(id) === next) chains.delete(id);
      if (queuedFingerprints.get(id) === mark) queuedFingerprints.delete(id);
    }).catch(() => {});
  }

  function queueAll(rows) {
    if (!isStudent()) return;
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) return;
    showStatus('Sauvegarde des conversations…', 'pending');
    list.forEach(row => queueSave(row));
  }

  async function flushTombstones() {
    if (!isStudent()) return;
    for (const id of readTombstones()) {
      try { await deleteMyConversation(id); removeTombstone(id); }
      catch (e) { console.warn('Suppression cloud en attente', id, e); }
    }
  }

  function mergeRows(localRows, remoteRows) {
    const tombstones = new Set(readTombstones());
    const map = new Map();
    (Array.isArray(localRows) ? localRows : []).forEach(row => {
      if (row?.id && !tombstones.has(String(row.id))) map.set(String(row.id), row);
    });
    (Array.isArray(remoteRows) ? remoteRows : []).forEach(row => {
      if (!row?.id || tombstones.has(String(row.id))) return;
      const key = String(row.id), local = map.get(key);
      const localTime = new Date(local?.updatedAt || local?.createdAt || 0).getTime();
      const remoteTime = new Date(row.updatedAt || row.createdAt || 0).getTime();
      if (!local || remoteTime >= localTime) map.set(key, row);
    });
    return [...map.values()].sort((a, b) => new Date(b.updatedAt || b.createdAt || 0) - new Date(a.updatedAt || a.createdAt || 0));
  }

  function writeLocal(rows) {
    const setter = window.__ivoBaseSetStudentConversations || window.setStudentConversations;
    if (typeof setter === 'function') setter(rows, { skipCloud: true });
    try { window.renderStudentConversationHistory?.(); } catch (_) {}
    try { window.dispatchEvent(new CustomEvent('ivoirenova:conversations-updated', { detail: { uid: uid() } })); } catch (_) {}
  }

  async function loadAndMerge() {
    if (!isStudent()) return;
    await flushTombstones();
    const local = typeof window.getStudentConversations === 'function' ? window.getStudentConversations() : [];
    showStatus('Récupération de vos conversations…', 'pending');
    try {
      const remote = await listMyConversations();
      const merged = mergeRows(local, remote);
      writeLocal(merged);
      const remoteById = new Map(remote.map(row => [String(row.id), row]));
      merged.forEach(row => {
        const cloud = remoteById.get(String(row.id));
        const localTime = new Date(row.updatedAt || row.createdAt || 0).getTime();
        const cloudTime = new Date(cloud?.updatedAt || cloud?.createdAt || 0).getTime();
        if (cloud && cloudTime >= localTime) savedFingerprints.set(String(row.id), fingerprint(normalizeConversation(JSON.parse(JSON.stringify(cloud)))));
        else queueSave(row);
      });
      showStatus('Historique chargé et synchronisé.', 'success');
    } catch (e) {
      console.error('IVOIRENOVA : récupération de l’historique impossible', e);
      showStatus('Impossible de récupérer le cloud. Les conversations locales restent disponibles.', 'error');
    }
  }

  function startRealtimeWatch() {
    if (unsubscribe) { unsubscribe(); unsubscribe = null; }
    if (!isStudent()) return;
    try {
      unsubscribe = conversationsRef().orderBy('updatedAt', 'desc').onSnapshot(async () => {
        // Relecture des messages après chaque changement de métadonnées : garantit
        // la récupération complète des messages créés depuis un autre appareil.
        try {
          const remote = await listMyConversations();
          const local = typeof window.getStudentConversations === 'function' ? window.getStudentConversations() : [];
          const merged = mergeRows(local, remote);
          const changed = JSON.stringify(merged) !== JSON.stringify(local);
          if (changed) writeLocal(merged);
          const remoteById = new Map(remote.map(row => [String(row.id), row]));
          merged.forEach(row => {
            const cloud = remoteById.get(String(row.id));
            const localTime = new Date(row.updatedAt || row.createdAt || 0).getTime();
            const cloudTime = new Date(cloud?.updatedAt || cloud?.createdAt || 0).getTime();
            if (cloud && cloudTime >= localTime) savedFingerprints.set(String(row.id), fingerprint(normalizeConversation(JSON.parse(JSON.stringify(cloud)))));
            else if (!chains.has(String(row.id))) queueSave(row);
          });
        } catch (e) { console.warn('Actualisation temps réel de l’historique impossible', e); }
      }, error => {
        console.warn('Écoute de l’historique indisponible', error);
        showStatus('Synchronisation indisponible. Vos données locales sont conservées.', 'error');
      });
    } catch (e) { console.warn('Initialisation de l’historique temps réel impossible', e); }
  }

  // Enveloppe le stockage local existant : écriture locale immédiate, puis Firestore.
  if (typeof window.setStudentConversations === 'function') {
    const baseSet = window.setStudentConversations;
    window.__ivoBaseSetStudentConversations = baseSet;
    window.setStudentConversations = function (rows, options = {}) {
      const normalized = (Array.isArray(rows) ? rows : []).map(normalizeConversation);
      const ok = baseSet.call(this, normalized);
      if (ok && !options.skipCloud) queueAll(normalized);
      return ok;
    };
  }

  // Le message élève est déjà écrit localement avant le premier await du moteur IA.
  // On rafraîchit donc le titre dans le menu immédiatement, sans toucher à Gemini/API.
  const originalSend = window.sendStudentAiQuestion;
  if (typeof originalSend === 'function') {
    window.sendStudentAiQuestion = function (...args) {
      const result = originalSend.apply(this, args);
      setTimeout(() => {
        try { window.renderStudentConversationHistory?.(); } catch (_) {}
      }, 0);
      return result;
    };
  }

  // L'historique est propre à l'UID Firebase, jamais à l'adresse Gmail affichée.
  async function onAuthReady(event) {
    const user = event?.detail?.user;
    if (!user?.uid) {
      if (unsubscribe) { unsubscribe(); unsubscribe = null; }
      return;
    }
    let tries = 0;
    const waitForAppProfile = async () => {
      const appUser = (typeof appState !== 'undefined' && appState) ? appState.currentUser : null;
      if (appUser && String(appUser.uid || appUser.id || '') === String(user.uid)) {
        await loadAndMerge();
        startRealtimeWatch();
        return;
      }
      if (++tries < 80) setTimeout(waitForAppProfile, 150);
    };
    waitForAppProfile();
  }
  window.addEventListener('ivoirenova:auth', onAuthReady);

  // Suppression en cascade, avec tombstone local si le réseau est indisponible.
  window.ivoConversationCloud = {
    save: queueSave,
    saveNow: saveConversation,
    list: listMyConversations,
    load: loadAndMerge,
    delete: async id => {
      addTombstone(id);
      try {
        await deleteMyConversation(id);
        removeTombstone(id);
        showStatus('Conversation supprimée du compte.', 'success');
      } catch (e) {
        showStatus('Suppression cloud en attente de connexion. La conversation ne réapparaîtra pas sur cet appareil.', 'error');
        console.warn('Suppression cloud différée', e);
      }
    }
  };

  window.addEventListener('online', async () => {
    await flushTombstones();
    const rows = typeof window.getStudentConversations === 'function' ? window.getStudentConversations() : [];
    queueAll(rows);
  });

  // Expose un petit indicateur discret, sans modifier la composition ni le moteur IA.
  document.addEventListener('DOMContentLoaded', () => {
    if (isStudent()) showStatus('Préparation de votre historique…', 'pending');
  });
  console.info('IVOIRENOVA : couche de sauvegarde Firestore des conversations chargée.');
})();
