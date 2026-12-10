const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;

async function verifySessionToken(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [payloadB64, sig] = token.split('.');
    const secret = process.env.SESSION_SECRET;
    if (!secret) return null;
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const expectedBuf = await crypto.subtle.sign('HMAC', key, enc.encode(payloadB64));
    const expected = Array.from(new Uint8Array(expectedBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
    if (expected.length !== sig.length) return null;
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
    if (diff !== 0) return null;
    let payload;
    try {
          payload = JSON.parse(Buffer.from(payloadB64, 'base64').toString('utf8'));
          if (!payload.exp || payload.exp < Date.now()) return null;
    } catch (e) { return null; }
    if (payload.uid) {
          try {
                  const r = await fetch(`${SUPABASE_URL}/rest/v1/users?id=eq.${payload.uid}&select=active,token_version`, {
                            headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` }
                  });
                  const rows = await r.json();
                  if (!rows.length || !rows[0].active || (rows[0].token_version || 0) !== (payload.tv || 0)) return null;
           } catch (e) { return null; }
    }
    return payload;
}

// Rettigheder pr. rolle. Brugere (role=user) maa laese alt delt indhold og
// tilfoeje nye quizspoergsmaal/genereret indhold, men kun admin maa rette,
// slette eller uploade dokumenter. Tidligere blev det kun haandhaevet i
// browseren, saa en inviteret bruger kunne slette alt via /api/db direkte.
const PERMISSIONS = {
      admin: {
            documents: ['GET', 'POST', 'PATCH', 'DELETE'],
            generated_content: ['GET', 'POST', 'DELETE'],
            quiz_questions: ['GET', 'POST', 'PATCH', 'DELETE'],
            quiz_progress: ['GET', 'POST', 'PATCH', 'DELETE'],
      },
      user: {
            documents: ['GET'],
            generated_content: ['GET', 'POST'],
            quiz_questions: ['GET', 'POST'],
            quiz_progress: ['GET', 'POST', 'PATCH', 'DELETE'],
      },
};

// Tabeller hvor hver bruger kun maa se og aendre sine egne raekker.
// Serveren saetter selv user_id ud fra den signerede session.
const USER_SCOPED = new Set(['quiz_progress']);

function isRequestAllowed(path, method, role) {
      if (typeof path !== 'string' || !path) return false;
      const table = path.split('?')[0];
      if (!/^[a-zA-Z_]+$/.test(table)) return false;
      const perms = PERMISSIONS[role === 'admin' ? 'admin' : 'user'];
      const allowedMethods = perms[table];
      if (!allowedMethods || !allowedMethods.includes(method)) return false;
      // PATCH/DELETE uden et eq-filter ville ramme hele tabellen
      if ((method === 'PATCH' || method === 'DELETE') && !/[?&][a-z_]+=eq\./.test(path)) return false;
      return true;
}

function sessionUserId(session) {
      return session.uid ? String(session.uid) : 'admin';
}

function scopePath(path, uid) {
      // Fjern et evt. user_id-filter fra klienten og tving brugerens eget paa
      const [table, query = ''] = path.split('?');
      const params = query.split('&').filter(p => p && !/^user_id=/.test(p));
      params.push('user_id=eq.' + encodeURIComponent(uid));
      return table + '?' + params.join('&');
}

function scopeBody(body, uid) {
      if (Array.isArray(body)) return body.map(r => ({ ...r, user_id: uid }));
      if (body && typeof body === 'object') return { ...body, user_id: uid };
      return body;
}

function validateOrigin(req) {
  const origin = req.headers['origin'] || req.headers['referer'] || '';
  if (!origin) return false; // Bloker kald uden origin (direkte curl/script-angreb)
  const allowed = process.env.ALLOWED_ORIGIN || '';
  if (allowed) return origin.startsWith(allowed);
  // Fallback: tillad kun vercel.app og localhost (development)
  return /^https:\/\/[a-z0-9-]+\.vercel\.app/.test(origin) ||
         origin.startsWith('http://localhost:') ||
         origin.startsWith('http://127.0.0.1:');
}

function sanitizePath(path) {
  if (typeof path !== 'string' || path.length > 500) return false;
  // Bloker potentielt farlige tegn i path/query params
  if (/['";\\<>\x00-\x1f]/.test(path)) return false;
  return true;
}

export default async function handler(req, res) {
      if (req.method !== 'POST') return res.status(405).end();

      // CSRF: tjek origin
      if (!validateOrigin(req)) return res.status(403).json({ error: 'Forbidden' });

    const { path, method = 'GET', body, headers: extraHeaders = {}, sessionToken } = req.body;

    // Input sanitering
    if (!sanitizePath(path)) return res.status(400).json({ error: 'Ugyldig sti' });

    const session = await verifySessionToken(sessionToken);
      if (!session) return res.status(401).json({ error: 'Login kraevet' });

    if (!isRequestAllowed(path, method, session.role)) {
                  return res.status(403).json({ error: 'Ikke tilladt' });
    }

    let finalPath = path;
    let finalBody = body;
    const table = path.split('?')[0];
    if (USER_SCOPED.has(table)) {
          const uid = sessionUserId(session);
          if (method === 'POST') {
                // POST maa godt bruge on_conflict til upsert, men aldrig filtre
                finalBody = scopeBody(body, uid);
          } else {
                finalPath = scopePath(path, uid);
          }
          if (method === 'PATCH' && finalBody && typeof finalBody === 'object') {
                const { user_id, ...rest } = finalBody;
                finalBody = rest;
          }
    }

      const safeHeaders = {};
        if (typeof extraHeaders.Prefer === 'string') safeHeaders.Prefer = extraHeaders.Prefer;

        try {
                    const r = await fetch(`${SUPABASE_URL}/rest/v1/${finalPath}`, {
                                        method,
                                        headers: {
                                                                      'apikey': SUPABASE_KEY,
                                                                      'Authorization': `Bearer ${SUPABASE_KEY}`,
                                                                      'Content-Type': 'application/json',
                                                                      'Prefer': 'return=representation',
                                                                      ...safeHeaders
                                        },
                                                body: finalBody ? JSON.stringify(finalBody) : undefined
                    });

            const text = await r.text();
                    res.status(r.status).json(text ? JSON.parse(text) : []);
        } catch (e) {
                    res.status(500).json({ error: e.message });
        }
}
