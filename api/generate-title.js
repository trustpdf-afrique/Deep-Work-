import { setCors } from './_lib/gemini.js';

const MODEL = 'openai/gpt-oss-120b';
const GREETINGS = /^(?:salut|bonjour|bonsoir|coucou|cc)[.!?\s]*$/i;

export default async function handler(req, res) {
  setCors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return res.status(405).json({ error: 'Méthode non autorisée.' });
  }

  const firstMessage = String(req.body?.firstMessage || req.body?.message || '').trim();
  const aiResponse = String(req.body?.aiResponse || req.body?.response || '').trim();
  if (!firstMessage || !aiResponse) {
    return res.status(400).json({ error: 'Le premier message et la réponse de l’IA sont requis.' });
  }
  if (GREETINGS.test(firstMessage)) return res.status(200).json({ title: 'Nouvelle discussion' });

  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'Clé Groq absente sur le serveur.' });

  try {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0.2,
        max_tokens: 40,
        messages: [
          { role: 'system', content: 'Tu génères uniquement le titre court d’une conversation. Analyse le véritable sujet de l’échange utilisateur/assistant. Réponds en français simple avec 3 à 5 mots maximum. Aucun guillemet, aucun préfixe, aucun point final, aucun commentaire. Si l’échange ne contient qu’une salutation sans sujet, réponds exactement : Nouvelle discussion.' },
          { role: 'user', content: `Message de l’utilisateur :\n${firstMessage}\n\nRéponse de l’intelligence artificielle :\n${aiResponse}\n\nDonne uniquement le titre.` }
        ]
      })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error?.message || 'Le service de génération de titres est indisponible.');
    let title = String(data.choices?.[0]?.message?.content || '').trim();
    title = title.replace(/^titre\s*:\s*/i, '').replace(/["“”'’]/g, '').replace(/[.!?]+$/g, '').replace(/\s+/g, ' ').trim();
    const words = title.split(' ').filter(Boolean);
    if (!title || /^nouvelle discussion$/i.test(title)) title = 'Nouvelle discussion';
    else title = words.slice(0, 5).join(' ');
    return res.status(200).json({ title });
  } catch (error) {
    console.error('Erreur génération titre IVOIRENOVA :', error.message);
    return res.status(502).json({ error: 'La génération du titre a échoué. La conversation reste disponible.' });
  }
}
