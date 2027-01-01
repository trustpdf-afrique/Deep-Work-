import { answerWithGroq, handleError } from '../_lib/gemini.js';
import { answerWithQuota, setQuotaCors } from '../_lib/quota.js';

export default async function handler(req, res) {
  setQuotaCors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return res.status(405).json({ error: 'Méthode non autorisée.' });
  }
  try {
    const result = await answerWithQuota(req, res, req.body || {}, answerWithGroq);
    return res.status(200).json(result);
  } catch (error) {
    return handleError(error, res);
  }
}
