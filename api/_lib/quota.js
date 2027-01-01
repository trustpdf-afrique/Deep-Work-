import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';

const TZ = 'Africa/Abidjan';
const GUEST_LIMIT = 10;
const FREE_DAILY_LIMIT = 20;
const PRO_DAILY_LIMIT = 70;
let services;

function getServices() {
  if (services) return services;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const secret = process.env.KALANCI_QUOTA_SECRET;
  if (!raw || !secret) {
    const error = new Error('Le contrôle sécurisé des quotas n’est pas configuré. Ajoutez FIREBASE_SERVICE_ACCOUNT_JSON et KALANCI_QUOTA_SECRET dans les variables d’environnement du serveur.');
    error.status = 503;
    error.code = 'QUOTA_NOT_CONFIGURED';
    throw error;
  }
  let account;
  try { account = JSON.parse(raw); }
  catch (_) {
    const error = new Error('FIREBASE_SERVICE_ACCOUNT_JSON ne contient pas un JSON valide.');
    error.status = 503;
    error.code = 'QUOTA_CONFIG_INVALID';
    throw error;
  }
  const app = getApps()[0] || initializeApp({ credential: cert(account), projectId: account.project_id });
  services = { auth: getAuth(app), db: getFirestore(app), secret };
  return services;
}

function ciDay(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date);
  const out = {};
  for (const part of parts) if (part.type !== 'literal') out[part.type] = part.value;
  return `${out.year}-${out.month}-${out.day}`;
}

function cookieValue(req, name) {
  const raw = String(req.headers.cookie || '');
  const entry = raw.split(';').map(x => x.trim()).find(x => x.startsWith(`${name}=`));
  return entry ? decodeURIComponent(entry.slice(name.length + 1)) : '';
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

function guestIdentity(req, res, secret) {
  const supplied = cookieValue(req, 'kci_guest');
  let id = '';
  if (supplied.includes('.')) {
    const [candidate, signature] = supplied.split('.', 2);
    const expected = createHmac('sha256', secret).update(`guest:${candidate}`).digest('hex');
    if (/^[a-f0-9]{32}$/.test(candidate) && safeEqual(signature, expected)) id = candidate;
  }
  if (!id) {
    // If the browser blocks cross-site cookies, retain a stable fallback for the
    // same network/device combination instead of resetting the guest allowance.
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const ip = forwarded || String(req.socket?.remoteAddress || 'unknown');
    const agent = String(req.headers['user-agent'] || 'unknown').slice(0, 240);
    id = createHmac('sha256', secret).update(`guest-fallback:${ip}:${agent}`).digest('hex').slice(0, 32);
    const signature = createHmac('sha256', secret).update(`guest:${id}`).digest('hex');
    res.setHeader('Set-Cookie', `kci_guest=${encodeURIComponent(`${id}.${signature}`)}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=None`);
  }
  return createHmac('sha256', secret).update(`usage:${id}`).digest('hex');
}

function bearerToken(req) {
  const value = String(req.headers.authorization || '');
  const match = value.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function parseDate(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.slice(0, 10);
  if (typeof value.toDate === 'function') return ciDay(value.toDate());
  if (value instanceof Date) return ciDay(value);
  return '';
}

function normalizedBillingPeriod(row) {
  const period = String(row.billingPeriod || '').toLowerCase();
  if (period === 'monthly' || period === 'annual') return period;
  // Compatibilité avec les anciens enregistrements PRO qui stockaient months
  // mais pas encore billingPeriod.
  if (String(row.planKey || '').toLowerCase() === 'pro' || String(row.planName || '').toLowerCase().includes('pro')) {
    return Number(row.months) === 12 ? 'annual' : 'monthly';
  }
  return '';
}

function activeSubscription(rows, today, uid, email) {
  return rows
    .map(doc => ({ id: doc.id, ...doc.data() }))
    .filter(row => {
      const status = String(row.status || '').toLowerCase();
      const start = parseDate(row.start || row.startDate);
      const end = parseDate(row.end || row.endDate);
      const ownerUid = String(row.ownerUid || '').trim();
      const period = normalizedBillingPeriod(row);
      const rowEmail = String(row.email || '').trim().toLowerCase();
      const belongsToUser = !ownerUid || ownerUid === uid || (!!email && rowEmail === email);
      return belongsToUser &&
        (status === 'active' || status === 'approved') &&
        (period === 'monthly' || period === 'annual') &&
        start && end && start <= today && end >= today;
    })
    .sort((a, b) => parseDate(b.end || b.endDate).localeCompare(parseDate(a.end || a.endDate)))[0] || null;
}

async function findActiveSubscription(db, uid, email, today) {
  // Lecture serveur de la collection afin de ne pas dépendre d'une égalité
  // exacte de casse/espaces dans l'e-mail ou d'un ownerUid ancien/mal synchronisé.
  // L'accès est effectué avec Firebase Admin, jamais depuis le navigateur.
  const emails = [...new Set((Array.isArray(email) ? email : [email])
    .map(value => String(value || '').trim().toLowerCase()).filter(Boolean))];
  const snapshot = await db.collection('subscriptions').get();
  const rows = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
  return rows.filter(row => {
    const ownerUid = String(row.ownerUid || '').trim();
    const rowEmail = String(row.email || '').trim().toLowerCase();
    return ownerUid === uid || (rowEmail && emails.includes(rowEmail));
  }).filter(row => {
    const status = String(row.status || '').trim().toLowerCase();
    const start = parseDate(row.start || row.startDate);
    const end = parseDate(row.end || row.endDate);
    const period = normalizedBillingPeriod(row);
    return ['active', 'approved'].includes(status) &&
      ['monthly', 'annual'].includes(period) &&
      start && end && start <= today && end >= today;
  }).sort((a, b) => parseDate(b.end || b.endDate).localeCompare(parseDate(a.end || a.endDate)))[0] || null;
}

async function reserve(req, res) {
  const { auth, db, secret } = getServices();
  const today = ciDay();
  const token = bearerToken(req);
  let uid = '';
  let decoded = null;
  if (token) {
    try { decoded = await auth.verifyIdToken(token); uid = decoded.uid; }
    catch (_) {
      const error = new Error('Votre session a expiré. Reconnectez-vous puis réessayez.');
      error.status = 401;
      error.code = 'AUTH_REQUIRED';
      throw error;
    }
  }

  let kind = 'guest';
  let limit = GUEST_LIMIT;
  let usageId;
  let plan = null;
  if (uid) {
    const userRef = db.collection('users').doc(uid);
    const userSnap = await userRef.get();
    const profile = userSnap.exists ? userSnap.data() : {};
    if (profile.blocked === true || String(profile.statut || '').toLowerCase() === 'bloqué') {
      const error = new Error('Ce compte est temporairement bloqué. Contactez l’administrateur.');
      error.status = 403;
      error.code = 'ACCOUNT_BLOCKED';
      throw error;
    }
    const verifiedEmails = [decoded?.email, profile.email].map(value => String(value || '').trim()).filter(Boolean);
    plan = await findActiveSubscription(db, uid, verifiedEmails, today);
    if (plan) {
      kind = 'pro';
      limit = PRO_DAILY_LIMIT;
      usageId = `pro_${uid}_${today}`;
    } else {
      kind = 'free';
      limit = FREE_DAILY_LIMIT;
      usageId = `user_${uid}_${today}`;
    }
  } else {
    usageId = `guest_${guestIdentity(req, res, secret)}`;
  }

  const usageRef = db.collection('aiUsage').doc(usageId);
  let used = 0;
  await db.runTransaction(async tx => {
    const snap = await tx.get(usageRef);
    const current = snap.exists && snap.data().day === today ? Math.max(0, Number(snap.data().count) || 0) : 0;
    if (current >= limit) {
      const error = new Error(kind === 'guest'
        ? 'Vous avez utilisé vos 10 questions gratuites. Inscrivez-vous ou connectez-vous pour continuer.'
        : kind === 'pro'
          ? 'Vous avez atteint vos 70 questions PRO aujourd’hui. Revenez demain.'
          : 'Vous avez atteint vos 20 questions gratuites aujourd’hui. Revenez demain ou activez KalanCI PRO.');
      error.status = 429;
      error.code = kind === 'guest' ? 'GUEST_LIMIT_REACHED' : kind === 'pro' ? 'PRO_DAILY_LIMIT_REACHED' : 'DAILY_LIMIT_REACHED';
      error.quota = { kind, used: current, limit, remaining: 0, day: today };
      throw error;
    }
    used = current + 1;
    tx.set(usageRef, { day: today, count: used, uid: uid || null, kind, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  });

  let released = false;
  return {
    kind, limit, used, remaining: Math.max(0, limit - used), day: today, plan: kind === 'pro' ? normalizedBillingPeriod(plan) : null,
    release: async () => {
      if (released) return;
      released = true;
      await db.runTransaction(async tx => {
        const snap = await tx.get(usageRef);
        if (!snap.exists || snap.data().day !== today) return;
        const current = Math.max(0, Number(snap.data().count) || 0);
        tx.set(usageRef, { count: Math.max(0, current - 1), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      });
    }
  };
}

export async function answerWithQuota(req, res, data, answerFn) {
  const reservation = await reserve(req, res);
  try {
    const answer = await answerFn(data);
    return {
      answer,
      quota: {
        kind: reservation.kind,
        used: reservation.used,
        limit: reservation.limit,
        remaining: reservation.remaining,
        day: reservation.day,
        plan: reservation.plan
      }
    };
  } catch (error) {
    try { await reservation.release(); }
    catch (releaseError) { console.error('[KalanCI] Impossible de libérer une réservation de quota :', releaseError); }
    throw error;
  }
}

export function setQuotaCors(req, res) {
  const allowedOrigins = ['https://trustpdf-afrique.github.io', 'https://ivoirenovaapp.vercel.app'];
  const origin = req.headers.origin;
  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}
