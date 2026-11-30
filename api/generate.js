// In-memory rate limiter — nulstilles ved redeploy, men effektivt mod burst-angreb
const _rateLimiter = new Map();
const RATE_LIMIT = 20;       // maks kald
const RATE_WINDOW = 10 * 60 * 1000; // per 10 minutter

function checkRateLimit(uid) {
  const now = Date.now();
  const key = uid || 'anon';
  let entry = _rateLimiter.get(key);
  if (!entry || now - entry.windowStart > RATE_WINDOW) {
    entry = { windowStart: now, count: 0 };
  }
  entry.count++;
  _rateLimiter.set(key, entry);
  // Ryd gamle entries periodisk
  if (_rateLimiter.size > 1000) {
    for (const [k, v] of _rateLimiter) {
      if (now - v.windowStart > RATE_WINDOW) _rateLimiter.delete(k);
    }
  }
  return entry.count <= RATE_LIMIT;
}

async function trackPerf(route, startTime, statusCode) {
  const ms = Date.now() - startTime;
  try {
    await fetch(`${process.env.SUPABASE_URL}/rest/v1/perf_metrics`, {
      method: 'POST',
      headers: { 'apikey': process.env.SUPABASE_KEY, 'Authorization': `Bearer ${process.env.SUPABASE_KEY}`, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
      body: JSON.stringify({ route, duration_ms: ms, status_code: statusCode })
    });
  } catch(e) {} // Fejl i tracking må aldrig påvirke appen
}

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

export const config = {
  maxDuration: 300,
  api: { bodyParser: { sizeLimit: '10mb' } }
};

// Sonnet til de aabne/kvalitetskraevende opgaver (quiz, opsummering, forklaring,
// kodeoevelse). Haiku (ca. 1/3 af prisen) kun til den mest mekaniske opgave
// (omformulering af ét enkelt spoergsmaal), hvor Sonnet-kvalitet ikke er noedvendig.
const MODEL_SONNET = 'claude-sonnet-5-5';
const MODEL_HAIKU = 'claude-haiku-4-5';

async function callClaude(system, content, maxTokens = 2048, model = MODEL_SONNET) {
      const requestBody = {
              model,
              max_tokens: maxTokens,
              system,
              messages: [{ role: 'user', content }]
      };
      // Kun Sonnet 5.5 understoetter 'between_tools'; Haiku 4.5 afviser den med 400.
      if (model === MODEL_SONNET) requestBody.thinking = { type: 'between_tools' };
      const response = await fetch('https://api.anthropic.com/v1/messages', {
              method: 'POST',
              headers: {
                        'Content-Type': 'application/json',
                        'x-api-key': process.env.ANTHROPIC_API_KEY,
                        'anthropic-version': '2026-10-21'
              },
              body: JSON.stringify(requestBody)
      });
      const data = await response.json();
      if (data.error) throw new Error(data.error.message);
      return data.content?.map(b => b.text || '').join('') || '';
}

// Bygger to content-blokke: det genbrugte undervisningsmateriale (markeret til
// prompt-caching, saa gentagne kald for samme fag/fil genbruger det for ca. 1/10
// af normal input-pris i stedet for at betale fuld pris hver gang) efterfulgt af
// den variable instruktion, som aendrer sig fra kald til kald.
function cachedContent(material, instruction) {
      const blocks = [];
      if (material) blocks.push({ type: 'text', text: material, cache_control: { type: 'ephemeral' } });
      blocks.push({ type: 'text', text: instruction });
      return blocks;
}

function parseQuestions(text) {
      try {
              const clean = text.replace(/```json|```/g, '').trim();
              return JSON.parse(clean);
      } catch(e) {
              const match = text.match(/\[[\s\S]*\]/);
              if (match) {
                        try { return JSON.parse(match[0]); } catch(e2) { return []; }
              }
              return [];
      }
}

function validateQuestion(q) {
      return q &&
              typeof q.question === 'string' && q.question.trim().length > 5 &&
              typeof q.a === 'string' && q.a.trim() &&
              typeof q.b === 'string' && q.b.trim() &&
              typeof q.c === 'string' && q.c.trim() &&
              typeof q.d === 'string' && q.d.trim() &&
              q.correct && ['a','b','c','d'].includes(String(q.correct).toLowerCase()) &&
              typeof q.explanation === 'string' && q.explanation.trim().length > 5;
}
function validateCodeExercise(ex) {
      return ex &&
              typeof ex.task === 'string' && ex.task.trim().length > 5 &&
              typeof ex.language === 'string' && ex.language.trim() &&
              typeof ex.hint === 'string' &&
              typeof ex.solution === 'string' && ex.solution.trim().length > 0 &&
              typeof ex.explanation === 'string';
}

// Blander svarmulighederne programmatisk, saa den korrekte placering (a/b/c/d)
// er reelt tilfaeldig uanset hvad AI'en outputter. Bruger et index-baseret
// Fisher-Yates shuffle, saa det haandterer eventuelle ens svartekster korrekt.
function shuffleAnswerPosition(q) {
      const letters = ['a', 'b', 'c', 'd'];
      const values = letters.map(l => q[l]);
      const correctIndex = letters.indexOf(String(q.correct).toLowerCase());

  const order = [0, 1, 2, 3];
      for (let i = order.length - 1; i > 0; i--) {
              const j = Math.floor(Math.random() * (i + 1));
              [order[i], order[j]] = [order[j], order[i]];
      }

  const shuffled = { ...q };
      let newCorrectIndex = correctIndex;
      order.forEach((originalIndex, newIndex) => {
              shuffled[letters[newIndex]] = values[originalIndex];
              if (originalIndex === correctIndex) newCorrectIndex = newIndex;
      });
      shuffled.correct = letters[newCorrectIndex];

  return shuffled;
}

export default async function handler(req, res) {
  const _perfStart = Date.now();
  const _origJson = res.json.bind(res);
  const _origSend = res.send.bind(res);
  const _origEnd = res.end.bind(res);
  let _tracked = false;
  async function _track(status) {
    if (_tracked) return; _tracked = true;
    await trackPerf('/api/generate', _perfStart, status);
  }
  res.json = function(body) { _track(res.statusCode || 200); return _origJson(body); };
  res.send = function(body) { _track(res.statusCode || 200); return _origSend(body); };
  res.end = function(...args) { _track(res.statusCode || 200); return _origEnd(...args); };
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const session = await verifySessionToken(req.body?.sessionToken);
      if (!session) return res.status(401).json({ error: 'Login kraevet' });

  // Rate limit: maks 20 generate-kald per bruger per 10 min
  if (!checkRateLimit(session.uid || session.role)) {
    return res.status(429).json({ error: 'For mange kald — vent lidt og prøv igen' });
  }

  try {
          let { prompt, mode, existingQuestions = [], reformulate = false, questionText = '', topic = '', subject = '', filename = null } = req.body;

          // Tidlig validering — afvis ugyldige/for store inputs inden AI-kald
          const VALID_MODES = ['quiz', 'summary', 'explain', 'fag-summary', 'code-exercise'];
          if (mode && !VALID_MODES.includes(mode)) return res.status(400).json({ error: 'Ugyldig mode' });
          if (prompt && typeof prompt !== 'string') return res.status(400).json({ error: 'Ugyldig prompt' });
          if (prompt && prompt.length > 500000) return res.status(400).json({ error: 'Prompt for stor' });
          if (subject && (typeof subject !== 'string' || subject.length > 100)) return res.status(400).json({ error: 'Ugyldigt subject' });
          if (topic && (typeof topic !== 'string' || topic.length > 200)) return res.status(400).json({ error: 'Ugyldigt topic' });
          if (!Array.isArray(existingQuestions)) existingQuestions = [];
          if (existingQuestions.length > 200) existingQuestions = existingQuestions.slice(-200);

          if (!prompt && !reformulate) throw new Error('Ingen prompt modtaget');

        // Trim prompt. 'summary'/'explain'/'fag-summary' faar et lavere loft end
        // quiz/code-exercise: stort input + lang genereret tekst tilsammen oeger
        // risikoen for at ramme Vercels 60-sekunders tidsgraense for funktionen
        // (bekraeftet i praksis: "Task timed out after 60 seconds" paa disse tilstande).
        const promptCap = (mode === 'summary' || mode === 'explain' || mode === 'fag-summary') ? 24000 : 40000;
          if (prompt && prompt.length > promptCap) prompt = prompt.slice(0, promptCap) + '\n\n[Afkortet]';

        // MODE: Omformuler ét enkelt spørgsmål — lille, mekanisk opgave -> Haiku
        if (reformulate && questionText) {
                  const system = `Du omformulerer et eksamensspørgsmål til at være tydeligere og mere pædagogisk.
                  Svar KUN med et JSON objekt — ingen anden tekst.
                  Format:
                  {
                    "question": "Det nye spørgsmål?",
                      "a": "Svar A",
                        "b": "Svar B",
                          "c": "Svar C",
                            "d": "Svar D",
                              "correct": "b",
                                "explanation": "Klar forklaring på hvorfor b er korrekt, og hvad de andre svar mangler"
                                }
                                Krav til kvalitet:
                                - Spørgsmålet skal være præcist og entydigt formuleret
                                - Alle svarmuligheder skal være plausible (ingen åbenlyst forkerte svar)
                                - Forklaringen skal hjælpe eleven forstå HVORFOR svaret er rigtigt
                                - Brug konkrete eksempler i forklaringen hvor muligt`;

            const text = await callClaude(system, `Omformuler dette spørgsmål til at være klarere og mere brugervenligt:\n\n${questionText}`, 1024, MODEL_HAIKU);
                  const clean = text.replace(/```json|```/g, '').trim();
                  try {
                              const q = JSON.parse(clean);
                              if (validateQuestion(q)) return res.status(200).json({ question: shuffleAnswerPosition(q) });
                  } catch(e) {}
                  throw new Error('Kunne ikke omformulere spørgsmålet. Prøv igen.');
        }

        if (mode === 'quiz') {
                  // Kun de seneste 40 spørgsmåls-titler sendes med for at undgå gentagelser —
            // uden loft ville denne liste vokse ubegrænset og fylde mere og mere i hvert
            // eneste "Tilføj 5 flere"-kald efterhånden som spørgsmålsbanken vokser.
            const recentQuestions = existingQuestions.slice(-40);
                  const existingContext = recentQuestions.length > 0
                    ? `\n\nUNDGÅ disse emner — der er allerede spørgsmål om dem:\n${recentQuestions.map(q => `- ${q.question}`).join('\n')}`
                              : '';

            const system = `Du laver multiplechoice quiz spørgsmål til eksamenstræning på dansk.
            Svar KUN med et JSON array — ingen anden tekst, ingen forklaring udenfor JSON.

            Output format:
            [
              {
                  "question": "Spørgsmål?",
                      "a": "Svar A",
                          "b": "Svar B",
                              "c": "Svar C",
                                  "d": "Svar D",
                                      "correct": "b",
                                          "explanation": "Forklaring på hvorfor b er korrekt"
                                            }
                                            ]

                                            KVALITETSKRAV — FØLG DISSE NØJE:
                                            1. SPØRGSMÅLET: Skal være klart og præcist. Undgå dobbelttydige formuleringer. Spørg om ét specifikt koncept ad gangen.
                                            2. SVARMULIGHEDER: Alle 4 svar skal være plausible — ingen svar må være åbenlyst forkerte. Lav "lokkemiddel"-svar der ligner det rigtige.
                                            3. KORREKT SVAR: Varier hvilket bogstav (a/b/c/d) der er korrekt — undgå at altid bruge samme bogstav.
                                            4. FORKLARING: Skal forklare HVORFOR svaret er rigtigt OG kort nævne hvorfor de andre svar er forkerte. Brug gerne et konkret eksempel.
                                            5. DÆKNING: Spørgsmålene skal dække forskellige dele af materialet — ikke kun det mest åbenlyse.

                                            Alle 7 felter er obligatoriske i hvert objekt.`;

            const text = await callClaude(
                        system,
                        cachedContent(prompt, `${existingContext}\n\nLav præcis 5 spørgsmål på dansk af høj kvalitet. Kun JSON array, ingen tekst udenfor.`),
                        4096
                      );

            let questions = parseQuestions(text).filter(validateQuestion).slice(0, 5).map(shuffleAnswerPosition);

            if (questions.length === 0) {
                        throw new Error('Kunne ikke generere gyldige spørgsmål. Prøv igen.');
            }

            return res.status(200).json({ questions });
        }

        // MODE: Kodeøvelse — dedikeret "kun JSON"-systemprompt (tidligere genbrugte
        // denne funktion 'explain'-tilstanden, hvis systemprompt beder om markdown og
        // dermed modarbejdede kravet om rent JSON-svar — det gav lejlighedsvise
        // parse-fejl). Opgraderet fra Haiku til Sonnet for mere gennemtænkte,
        // varierede opgaver — kaldet er kort/sjældent, så merudgiften er lille.
        if (mode === 'code-exercise') {
                  const system = `Du laver praktiske kodeøvelser til eksamenstræning på dansk.
                  Svar KUN med et JSON objekt — ingen anden tekst, ingen markdown, ingen forklaring udenfor JSON.
                  Format:
                  {
                    "task": "Opgavebeskrivelse (2-4 sætninger, konkret)",
                      "language": "bash/powershell/python/js/andet",
                        "hint": "Hjælpsomt hint uden at afsløre svaret",
                          "solution": "Korrekt model-løsning (kun kode)",
                            "explanation": "Kort forklaring af løsningen"
                            }
                            Krav: Opgaven løses på 5-15 linjer, praktisk og baseret på materialet.`;

            const subjectLabel = typeof subject === 'string' && subject.trim() ? subject.trim() : 'faget';
                  const instruction = `\n\n---\nLav EN praktisk kodeopgave for faget "${subjectLabel}" baseret på materialet ovenfor. Kun JSON, ingen tekst udenfor.`;

            const text = await callClaude(system, cachedContent(prompt, instruction), 1536, MODEL_SONNET);
                  const clean = text.replace(/```json|```/g, '').trim();
                  try {
                              const ex = JSON.parse(clean);
                              if (validateCodeExercise(ex)) return res.status(200).json({ exercise: ex });
                  } catch (e) {}
                  throw new Error('Kunne ikke generere kodeøvelse. Prøv igen.');
        }

        // MODE: Fag-overblik — allerede en selvstændig, komplet prompt bygget af
        // klienten (opsummerer flere gemte opsummeringer, som ændrer sig fra gang
        // til gang), så den sendes uændret igennem uden cache eller tilføjet instruktion.
        // maxTokens saenket fra 4096 -> 2800 for at holde svartiden sikkert under
        // Vercels 60-sekunders tidsgraense (se kommentar ved promptCap ovenfor).
        if (mode === 'fag-summary') {
                  const system = 'Du laver eksamensopsummeringer på dansk. Brug markdown: # overskrifter, ## underoverskrifter, **fed** for nøglebegreber, - for punktlister. Vær grundig men præcis, og hold svaret fokuseret frem for udtømmende, så det kan genereres hurtigt og pålideligt.';
                  const text = await callClaude(system, prompt, 2800);
                  return res.status(200).json({ text });
        }

        // Summary og explain — prompt er her kun selve undervisningsmaterialet;
        // instruktionen bygges her på serveren og holdes i sin egen (ucachede) blok,
        // så materiale-blokken kan genbruges fra prompt-cachen på tværs af kald.
        const system = mode === 'summary'
            ? 'Du laver eksamensopsummeringer på dansk. Brug markdown: # overskrifter, ## underoverskrifter, **fed** for nøglebegreber, - for punktlister. Materialet kan indeholde afsnit markeret [Visuelt indhold] — disse er tekst udtrukket fra diagrammer, figurer og slides via OCR. Integrer dette indhold naturligt i opsummeringen og beskriv hvad diagrammerne illustrerer baseret på konteksten. Vær grundig men præcis.'
                  : 'Du er pædagogisk underviser. Forklar grundigt med konkrete eksempler på dansk. Brug markdown: # overskrifter, **fed** for vigtige begreber, - for punktlister, ``` for kodeeksempler. Materialet kan indeholde afsnit markeret [Visuelt indhold] — disse er tekst fra diagrammer og figurer via OCR. Beskriv og forklar hvad disse diagrammer viser baseret på konteksten, og integrer dem naturligt i forklaringen. Prioritér de vigtigste pointer.';

        const instruction = mode === 'summary'
            ? '\n\n---\nOPGAVE: Lav en grundig struktureret eksamensopsummering på dansk. Inkludér beskrivelser af diagrammer og figurer fra [Visuelt indhold]-afsnittene.'
                  : `\n\n---\nOPGAVE: Forklar følgende emne grundigt på dansk: "${topic || 'de vigtigste begreber i emnet'}". Brug eksempler og beskriv relevante diagrammer og figurer fra materialet.`;

        // maxTokens saenket fra 4096 -> 2400: reducerer risikoen for at ramme
        // Vercels 60-sekunders tidsgraense (Hobby-plan-loft) markant, uden at goere
        // svaret for kort til at vaere brugbart som eksamensopsummering/-forklaring.
        // Brug streaming for summary/explain for at undgå Vercel 60s timeout.
        // Med streaming sendes første byte inden for få sekunder, og Vercel
        // afbryder ikke forbindelsen mens data flyder.
        const streamRes = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': process.env.ANTHROPIC_API_KEY,
            'anthropic-version': '2026-10-21'
          },
          body: JSON.stringify({
            model: MODEL_SONNET,
            max_tokens: 2400,
            thinking: { type: 'between_tools' },
            stream: true,
            system,
            messages: [{ role: 'user', content: cachedContent(prompt, instruction) }]
          })
        });
        if (!streamRes.ok) {
          const err = await streamRes.json();
          throw new Error(err.error?.message || 'API fejl');
        }
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Transfer-Encoding', 'chunked');
        res.setHeader('X-Accel-Buffering', 'no');
        let fullText = '';
        const reader = streamRes.body.getReader();
        const decoder = new TextDecoder();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          for (const line of chunk.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            const data = line.slice(6).trim();
            if (data === '[DONE]') continue;
            try {
              const evt = JSON.parse(data);
              if (evt.type === 'content_block_delta' && evt.delta?.text) {
                fullText += evt.delta.text;
                res.write(evt.delta.text);
              }
            } catch {}
          }
        }
        res.end();
        // Gem i Supabase bagefter
        if (fullText.length > 100) {
          try {
            const scopeFilename = (filename && typeof filename === 'string' && filename.length <= 500) ? filename : null;
            await fetch(`${SUPABASE_URL}/rest/v1/generated_content`, {
              method: 'POST',
              headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json', 'Prefer': 'return=minimal' },
              body: JSON.stringify({ subject, type: mode, content: fullText, scope_filename: scopeFilename })
            });
          } catch(e) { console.error('Supabase save error:', e); }
        }
        return;

  } catch (err) {
          console.error('Generate error:', err);
          await trackPerf('/api/generate', _perfStart, 500); return res.status(500).json({ error: err.message });
  }
}
