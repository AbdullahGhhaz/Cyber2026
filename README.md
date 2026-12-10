# Cyber2026
Forberedelse til undervisningen og eksamen

## Sådan hænger siden sammen
- `index.html`: hele frontenden (fag, upload, quiz, eksamen, kodeøvelser, opsummering, gentagelse).
- `api/login.js`: login, invitationer, brugerstyring og log ud (HMAC-signerede session-tokens).
- `api/db.js`: proxy til Supabase. Serveren bestemmer, hvilke tabeller og metoder hver rolle må bruge.
- `api/generate.js`: AI-generering af quiz, opsummering, forklaring og kodeøvelser.
- `api/perf.js`: performance-dashboard til admin.

## Huskemaskine: plan
**Fase 1 (bygget):**
- Leitner-gentagelse: hvert svar gemmes pr. bruger i `quiz_progress`. Rigtigt svar rykker spørgsmålet en kasse op (1, 3, 7, 14, 30 dage), forkert sender det tilbage til kasse 1.
- "Dagens gentagelse" på tværs af fag, med nye spørgsmål blandet ind.
- Fremgang pr. fag (bjælke i sidemenuen og oversigt i Gentag).
- Sikkerhed: rollebaserede rettigheder i `/api/db`, krav om filter ved PATCH/DELETE, rigtig log ud, RLS på `perf_metrics`.
- Hastighed: fagskift henter ikke længere de originale filer (ca. 17 MB i alt).

**Fase 2 (næste):** labs med trin og kommandoer, visuelle cheat sheets, fag fra 2. år.

**Fase 3:** eksamensnedtælling pr. fag og en ugentlig fremgangsrapport.
