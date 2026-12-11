# Plan: «Snakk med kodebasen» — native Slack KI-app

Mål: En Slack-app som kan spørres om organisasjonens kodebase via `@snakk-med-kodebasen`.
Dette repoet inneholder én server som kjører inne i en `sbx`-sandkasse på denne
maskinen. Serveren lytter direkte til Slack Events API, kloner og indekserer all
kode i én felles `codegraph`- indeks, og gjennomfører spørringene mot `qwen4-35b`
som kjører på en lokal llama.cpp-server (`http://100.90.19.108:8080/v1`,
OpenAI-kompatibel, 64k context).

---

## 1. Arkitektur (oversikt)

```
Slack-bruker
   │  @snakk-med-kodebasen «hvilken kode integrerer mot enhetsregisteret?»
   ▼
Slack API (Events: app_mention / message.im)
   │  Socket Mode (WebSocket utgående — ingen offentlig URL nødvendig)
   ▼
┌─ sbx-sandkasse (Docker) — alt nedenfor kjører herfra ─────────────┐
│                                                                    │
│  Snakk-med-kodebasen-server (dette repoet, Node/TS)                │
│   ├── Slack-listener: Socket Mode, @-mention → status + trådsvar   │
│   ├── Kodearkiv: clone/pull aktive repo i /home/agent/kodebase                │
│   │   + codegraph init/sync i /home/agent/kodebase (ÉTT felles indeks)        │
│   └── Agent: pi-coding-agent via SDK                               │
│        Modell: qwen4-35b via OpenAI-kompatibel API                 │
│        Verktøy: read/grep/find/ls/bash + codegraph-skill           │
│                                                                    │
│  /home/agent/kodebase/ — alle aktive (ikke-arkiverte) repo, klonet            │
│  /home/agent/kodebase/.codegraph/ — felles whole-repo-indeks for alle repo    │
└────────────────────────────┬───────────────────────────────────────┘
                             │ nettverk ut av sbx (utgående, hvitelisted)
                             ▼
              llama.cpp-server (qwen4-35b) på vertsmaskinen

Svar (norsk, overordnet nivå, ev. kodeblokker) postes tilbake via
chat.postMessage med thread_ts → svar i samme tråd som meldingen.
```

Én prosess, eiet av dette repoet — kjører inne i sbx:

| Komponente (i samme server) | Ansvar |
|---|---|
| **Slack-listener** | Socket Mode, `app_mention`/`message.im`, reaksjoner, publisere svar i tråd |
| **Kodearkiv-modul** | GitHub-listing, clone/pull, `codegraph init`/`sync` i `/home/agent/kodebase`, REPOER.md |
| **Agent-modul** | Undersøke kodebasen via pi + codegraph-skill, generere svar |
| **Logger** | Alle meldinger (inn/utsendt) til terminal (ren tekst) og `server.log` (ndjson) |

Fordeler med å samle alt i sbx:
- Sandkassen er hele oppsettet: én `sbx run`/`sbx exec` starter hele løsningen.
- Agenten og koden deler samme filsystem — ingen `sbx exec`-bro nødvendig.
- Isoleringen fra vertsmaskinen gjelder også selve serveren og KI-genererte kommandoer.

Serveren trenger kun **utgående** nettverk fra sbx, strengt hvitelistet (kap. 3.1):
`wss` mot Slack, `https` mot GitHub (kun lesemetoder) og `http` mot
llama.cpp-serveren på verten (`100.90.19.108:8080`). Alt annet stenges inne
(se kap. 4.3 og README).

---

## 2. Val av Slack-API-nivå

Vi velger den **enkle integrasjonen: klassisk bot med Events API + Socket Mode**.

- App med `app_mentions:read`, `chat:write`, `im:history`, `channels:history`.
- Lytter på `app_mention` (kanaler) og `message.im` (DM). I DM svarer boten
  uten krav om @-nevning, også i DM-tråder. I kanaler utløser bare en ny
  melding som nevner boten et svar; nevninger i tråder får hele trådhistorikken
  med som kontekst.
- Svar med `chat.postMessage(..., thread_ts=<meldingens ts>)` → blir liggende i tråd.
- **Socket Mode** betyr at appen kjører uten offentlig URL eller proxy — kun en
  utgående WebSocket-forbindelse, som fungerer like fint fra innside av sbx.
- Fungerer på gratis workspace; ingen betalt plan eller Developer Program nødvendig.

Andre spor (offisielt agent-quickstart med assistant threads, Slackbot MCP-klient,
Workflow Builder) er vurdert og falt bort: de krever betalt plan/utviklerprogram,
gir mindre kontroll eller har ikke codegraph-integrasjon. Kjernfunksjonen
(@-mention → trådsvar) er nok for PoC-en.

---

## 3. Kodearkiv: klon + codegraph i sbx

### 3.1 Operatøroppsett: secrets og policies for Slack-API (konkret)

Operøreren (dhv. du, på verts) gjør følgende **første gangs**, utenfor repoet:

**Slack-side (i Slack-app-konsollen):**
1. Opprett Slack-app i workspacet.
2. *Socket Mode → Enable* → generer **App-Level Token** med scope
   `connections:write` → token har formatet `xapp-…`.
3. *OAuth & Permissions → Bot Token Scopes*: `app_mentions:read`,
   `channels:history`, `chat:write`, `im:history`.
4. Installer appen i workspacet → **Bot User OAuth Token** `xoxb-…`.
5. Noter `SIGNING_SECRET` fra *Basic Information → App Credentials*
   (brukes av Bolt til å validere events).

**Secrets som mountes inn i sbx** (aldri i repoet), via `sbx create --env-file`:
```bash
# .env (kun på verts, chmod 600, i .gitignore)
SLACK_BOT_TOKEN=xoxb-...
SLACK_APP_TOKEN=xapp-...
SLACK_SIGNING_SECRET=...
GITHUB_TOKEN=ghp_readonly_...   # se kap. 4.3 om begrensninger
```
```bash
sbx create snakk-med-kodebasen \
  --env-file .env \
  --deny-network '*'   # deretter eksplisitt allow under
```

**Nettverk-policies for sandkassen** (sbx-local, settes av operatør):
```bash
# Slack: WebSocket (Socket Mode) + Web API
sbx policy allow network --sandbox snakk-med-kodebasen \
  wss://ws.api.slack.com, wss://wss-primary.slack.com, \
  api.slack.com:443, hooks.slack.com:443

# GitHub: kun lesende HTTP-mot API og kloning
sbx policy allow network --sandbox snakk-med-kodebasen \
  --method GET api.github.com
sbx policy allow network --sandbox snakk-med-kodebasen \
  --method GET,POST github.com   # POST kun pga. git-upload-pack (les av repo)

# llama.cpp-serveren på verten
sbx policy allow network --sandbox snakk-med-kodebasen \
  100.90.19.108:8080
```
Alt annet er stengt: default-policy for sandkassen settes til deny-all
(`sbx policy init` / `--deny-network '*'` ved create), og bare reglene over
slipper ut. Full dokumentasjon finnes i README.

### 3.2 Synk-modul (kjører inne i serveren, inne i sbx)

Synket er en del av serverprosessens livssyklus (timeintervall internt i
serveren) — ikke et eksternt cron-jobb på verten:
1. List alle repo i organisasjonen via GitHub-API: `GET /orgs/{org}/repos?per_page=100`
2. Filtrer bort `archived == true`.
3. For hvert aktive repo i `/home/agent/kodebase/<repo>`:
   - finnes ikke → `git clone`
   - finnes og oppdatert → `git fetch && git reset --hard origin/default-branch`
4. **Étt felles indeks:** `codegraph init` kjøres i **`/home/agent/kodebase` (organisasjonsmappen)**
   første gang, og `codegraph sync` i `/home/agent/kodebase` hver gang et eller flere repo
   har oppdatert seg. Dette gir én samlet indeks over absolutt alle repoer, slik
   at agenten aldri trenger å gjette *hvilken* indeks den skal spørre — alle
   spørringer rettes mot samme indeks.
   - **Ingen per-repo-indekser i denne omgangen.**
   - Repoer som arkiveres: slett mappen og kjør `codegraph sync` (indeksen
     oppdateres for alle gjenværende repoer).
5. Genererer `REPOER.md` — en maskin-/modelllesbar katalog
   (navn, beskrivelse, primærspråk, domene) som legges ved som kontekst i hvert
   KI-kall. Katalogens formål er å fortelle agenten *hvilken kode som eksisterer*
   og hjelpe med repo-avgrensning — ikke tilgangskontroll til indeks.

Synket kjøres periodisk inne i serveren (f.eks. hver time) og kan også utløses
manuelt med `/synk` i Slack for demonstrasjonens skyld.

### 3.3 codegraph som skill (ikke MCP)

codegraph kobles **ikke** til pi som MCP-server. I stedet bruker agenten codegraph cli direkte:
- `codegraph explore "<q>"` — relevante symboler + kilde + kallbaner i én shot
- `codegraph context "<oppgave>"` — symboler, relasjoner og kodeblokker
- `codegraph node <symbol>` — én symbols kilde + callers/callees
- `codegraph query "<søk>"` — symbolsøk

Alt peker mot det samme felles indekset i `/home/agent/kodebase`. Skillet er nok: ingen
extension, ingen MCP-config, ingenting mer. Systemprompten nevner codegraph og
henvender til skillet for nærmere kommandobeskrivelser.

---

## 4. KI-laget: qwen4-35b

### 4.1 Integrasjon: pi via SDK (enkel integrasjon)

Serveren (Node) bruker pi-coding-agent direkte via SDK — ingen egen tool-calling-loop:

```ts
import { createAgentSession } from "@earendil-works/pi-coding-agent";

const { session } = await createAgentSession({
  model: "qwen4-35b",          // provider "llama.cpp", allerede konfigurert i pi
  cwd: "/home/agent/kodebase",
  // verktøybegrensning: se kap. 4.3
});
const svar = await session.prompt(sporsmaal);
```

Modell: `qwen4-35b`, reasoning-modus `medium`, OpenAI-kompatibel
`chat/completions` mot `http://100.90.19.108:8080/v1`.

### 4.2 Systemprompt (utkast, norsk)
```
Du er «Snakk med kodebasen», en assistent som svarer på spørsmål om
organisasjonens kodebaser. Hele kodebasen ligger i /home/agent/kodebase med ett
felles codegraph-indeks.

Regler:
- Svar på norsk.
- Svar på overordnet nivå: arkitektur, flyt, ansvar og hvor koden ligger
  (repo + fil). Ikke lim inn store kodeutdrag; bruk korte kodeblokker kun
  når de gir innsikt (f.eks. et endepunkt-signatur eller et konfig-utdrag).
- Bruk codegraph for å lete: `codegraph explore` for åpne spørsmål,
  `codegraph node`/`context` for detaljer. Les skillet for kommandodeler.
  Indekset dekker ALLE repoer i /home/agent/kodebase — du velger ikke indeks.
- Start broad i REPOER.md-katalogen for å se hvilken kode som finnes,
  og avgrens til et repo når spørsmålet peker på ett
  (f.eks. «Lovisa» → lovisa-repoet). Ellers: søk i ALL kode.
- Referer alltid til konkrete filer og symboler i svaret, slik at leseren
  kan gå videre selv.
- Si fra ærlig hvis du ikke finner svaret i kodebasen.
- Du er her for å lese og svare. Prøv aldri å endre filer, commite,
  pushe eller kjøre kommandoer som endrer tilstand.
```

### 4.3 Vern mot at agenten modifiserer kode (serverkode og clonede repo)

Forsvarsopp i tre lag — vi stoler ikke på én:

**Lag 1 — fjern write/edit-verktøy fra pi (konfig).**
```jsonc
// pi-settings inne i sbx, brukt av SDK-sessionen
{
  "defaultTools": ["read", "bash", "grep", "find", "ls"]
  // bevisst UTEN "write" og "edit"
}
```
Da kan modellen ikke be om filendringer via verktøy-API-et. `bash` gjenstår
(trengs for codegraph CLI-kall), derfor lag 2 og 3.

**Lag 2 — filsystemrettigheter.**
- `/home/agent/kodebase` gjøres **read-only for prosessen** etter synk: selve clone/pull-
  steget eies av en egen brukerkonto (`kodebase-eier`), og pi-prosessen kjører
  som en annen brukerkonto med kun leserett (`chmod -R a-w` eller mount
  read-only). Dermed er det i det hele tatt umulig for `bash` i pi å skrive
  i repoene, uavhengig av modellens oppførsel.
- Servers egen kode (`/app`) monteres read-only inn i kjøre-steget, så
  agenten heller ikke kan endre serveren.

**Lag 3 — nettverk: kun kloning/lesing, ingen skriving.**
- `GITHUB_TOKEN` skal være **fine-grained PAT kun med read-metadata +
  read-only Contents** for organisasjonen, og kun på de aktuelle repoene.
  Operatøren verifiserer dette med et hjelpeverktøy
  (`scripts/sjekk-token.sh`): kaller `GET /repos/{org}/{repo}` og leser
  `permissions`-feltet, og sjekker at `push: false`, `maintain: false`,
  `admin: false` — og at tokenets scopes/eier ikke gir write. Skriptet kjøres
  ved oppstart og feiler hardt (serveren avslår å starte) hvis tokenet har
  write-tilgang.
- I tillegg begrenser sbx-nettverkspolicyen (kap. 3.1) GitHub-trafikken til
  GET på `api.github.com`. Dette gir en garanti mot write-trafikk mot GitHub
  fra inne i sbx, uavhengig av token.
- «Fjern nettverk helt etter oppstart» er **ikke** mulig her fordi synket
  trenger timevis GitHub-tilgang. GET-restriksjonen i policy er derfor
  det sterkeste tilgjengelige alternativet, supplert med read-only-token som
  defense-in-depth.


### 4.4 RAG-strategi (ingen vektordatabase nødvendig)
Med codegraph som indeks behøves ikke egen embedding-pipeline:
1. `REPOER.md` i prompten gir kandidatvalg.
2. Agenten gjør 1–3 `codegraph explore`-kick (mot hele-indekset).
3. Resultatet (symboler + kallbaner + kildeutdrag) settes inn som verktøyrespons.
4. qwen4-35b (64k context) resonerer og svarer.
Dette er nok for et demo-oppsett og unngår et helt eget indeks-lag.

---

## 5. Spørjebehandling — flyt i serveren

1. `app_mention`-event mottas via Socket Mode (WebSocket ut fra sbx).
2. Serveren verifiserer at teksten egentlig er et spørsmål (kan være rent nevnte).
3. **Kø og reaksjoner:**
   - Det er allerede en spørring i gang → reager med **⌛ (timeglass)** —
     kø-position signalisert.
   - Når agenten **starter** arbeidet med oppgaven → reager med **👀**
     (timeglasset fjernes).
   -FERDIG → 👀 fjernes. Feil → 👀 fjernes + feilmelding i tråd.
4. Serveren kaller pi via SDK (kap. 4.1). Én pi-session om gangen; andre
   spørringer i intern FIFO-kø (llama.cpp-serveren tåler sannsynligvis kun én
   tung forespørsel om gangen).
5. Svaret postes i **samme tråd**:
   `chat.postMessage({ channel, thread_ts: event_ts, text })`.
6. Feilhåndtering: timeout (f.eks. 5 min), tomme svar, og API-feil gir
   beskjed i tråd + rydding av reaksjoner. Slack-meldinger maxes på 4000
   tegn — serveren splitter ved behov (` ``` `-bevisst splitting).

### 5.1 Logging

**Alle meldinger logges** — innkommende events, utførende kal til agent,
utgående svar til Slack, reaksjoner, kø-status, feil — til todestinationer:

| Destinasjon | Formål | Format |
|---|---|---|
| **Terminal (stdout)** | Live-overvåking under kjøring/demo | Ren tekst, lettlest, én linje per hendelse |
| **`server.log`** |Etterpørgsel/audit | ndjson — ett JSON-objekt per linje |

ndjson-objektet har felles skjema:
```json
{"ts":"2026-12-09T21:44:00Z","type":"app_mention|agent_start|agent_done|slack_post|error|sync","channel":"C123","thread_ts":"...","user":"U123","varigheter":{"...":"..."}}
```
Implementeres med én logger-modul (`src/logger.ts`) som skriver til begge
destinasjonene — terminal-format er en prettifyet visning av samme objekt.

---

## 6. Sikkerhet og grenser

- **Lesende git-tilgang**: readonly token kun for clone/pull; verifisert av
  `scripts/sjekk-token.sh` ved oppstart (kap. 4.4).
- **Agenten kan ikke skrive**: write/edit-verktøy fjernet fra pi, `/home/agent/kodebase`
  og serverkode read-only for kjøreproessen (kap. 4.4).
- **Hvitelistet nettverk**: kun Slack (wss/https), GitHub (GET) og
  llama.cpp slippes ut; alt annet deny (kap. 3.1). Dokumenteres i README.
- Hemmeligheter (Slack-tokens, GitHub-token) injectes som miljøvariabler i
  sbx via `--env-file` — aldri i repoet eller i prompter.
- Demo-scope: appen installeres kun i organisasjonens workspace; ingen
  Marketplace-distribusjon nødvendig.
- Personopplysninger: kode kan inneholde følsomme navn/konfig — hold
  llama.cpp-serveren lokal (den er det allerede) og noter dette i demoens
  sikkerhetsbildet.

---

## 7. Steg-for-steg gjennomføring

**M1 — Sandkasse + server-skall (½ dag)**
1. `sbx create snakk-med-kodebasen` med `--env-file .env` og nettverk-policies
   fra kap. 3.1 (allow-list + deny alt annet).
2. Bootstrap av serveren i dette repoet (Node/TS): package.json, logger
   (terminal + ndjson), config via miljøvariabler, evt. Dockerfile.
3. Verifiser utgående nettverk fra sbx: `curl` mot Slack API, GitHub (GET) og
   llama.cpp-serveren; verifiser at alt annet blokkeres.

**M2 — Slack-listener (½ dag)**
4. Operatøroppsett fra kap. 3.1 (Slack-app, tokens, scopes).
5. Bolt-oppsett inne i serveren: `app_mention`-håndterer, ⌛/👀-reaksjoner,
   «Mottatt — undersöker ...» i tråd. Verifiser mot workspacet.

**M3 — Kodearkiv-modul (½ dag)**
6. Implementer synk inne i serveren (GitHub-listing → clone/pull →
   `codegraph init`/`sync` i `/home/agent/kodebase` → REPOER.md). Kjør for hele
   organisasjonen; sjekk `codegraph status`.
7. `scripts/sjekk-token.sh` (read-only-verifisering av GITHUB_TOKEN).
8. Sett opp periodisk synk inne i serveren (timevis) + `/synk`-kommando.

**M4 — KI-kall ende-til-ende (1 dag)**
9. pi-settings med `defaultTools` uten write/edit; codegraph-skill installeres.
10. Serveren kaller pi via SDK med qwen4-35b og systemprompten.
11. Test de to referansespørsmålene:
   - «Hvilken kode har vi som integrerer med Enhetsregisteret?»
   - «Ville det vært mulig å legge til headeren Content-Type på
     /metrics-endepunktet til Wildfly i Lovisa?»
12. Iterer på prompt/context-budget (64k: REPOER.md + tool-responses).

**M5 — Opplevelse og polish for demo (½ dag)**
13. Feilhåndtering, statusindikator, reaksjonsrydding.
14. README: architecture-diagram, scopes, how-to-run (én `sbx run`-kommando),
    og **dokumentert nettverks-isolasjon** (hvilke policies, hvordan verifisere).
15. Innspilt/gjennomkjørt demo med 3–4 typiske spørsmål.

---

## 8. Åpne spørsmål / risikoer

| Punkt | Kommentar |
|---|---|
| qwen4-35b context (64k) | store codegraph-utdrag kan sprenge vinduet; serveren må truncere verktøyrespons. |
| Repo-ambiguitet | «Lovisa» må mappes mot repo-navn — løses av REPOER.md-katalogen + be om avklaring i tråd hvis ambiguitet består. |
| Svarhastighet | 35B-modell på lokal maskin: regn med 30–120 s per spørsmål; ⌛/👀-reaksjoner er viktig. |
| GitHub-rate limits | Organisasjonslisting med readonly token er comfortably innenfor limits; caching av REPOER.md i 1 uke. |
| codegraph sync-størrelse | Étt indeks over ~200 repoer kan bli tungt å synce; måle sync-tid og vurdere hyppighet. |
| sbx-policy-dekning | SNI/Host-baserte allow-regler dekker ikke all kryptert trafikk like bra (se `sbx policy` docs); kombinert med GET-begrensning og read-only-token blir det forsvarlig, men dokumenteres som restrisiko i README. |
| Arkiverte repoer | Syn-modulen må slette repo som blir arkivert og synce indekset (kap. 3.2). |

---

## 9. Nøkkelfiler som skal opprettes

```
snakk-med-kodebasen/        # alt kjøres inne i sbx
├── plan.md                 # denne filen
├── README.md               # how-to-run + nettverks-isolasjon dokumentert
├── package.json
├── Dockerfile              # sbx-image: node + codegraph + pi
├── src/
│   ├── index.ts            # oppstart: Slack-listener + kodearkiv + agent
│   ├── slack.ts            # Socket Mode, app_mention/message.im, reaksjoner, trådsvar
│   ├── kodearkiv.ts        # GitHub-listing, clone/pull, codegraph init/sync, REPOER.md
│   ├── agent.ts            # pi SDK-kall mot qwen4-35b, verktøybegrensning, parsing
│   └── logger.ts           # terminal (ren tekst) + server.log (ndjson)
├── skills/                 # spesifikke skills dersom vi trenger de
├── scripts/
│   ├── setup-sbx.sh        # opprett sbx: env-fil, policies, installasjoner
│   └── sjekk-token.sh      # verifiser at GITHUB_TOKEN kun er read-only
└── prompt/systemprompt.md  # norsk systemprompt (kap. 4.2)
```