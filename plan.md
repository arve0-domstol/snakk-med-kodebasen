# Plan: «Snakk med kodebasen» — native Slack KI-app

Mål: En Slack-app som kan spørres om organisasjonens kodebase via `@snakk-med-kodebasen`.
Dette repoet inneholder én server som kjører inne i en `sbx`-sandkasse på denne
maskinen. Serveren lytter direkte til Slack Events API, kloner og indekserer all
kode, og gjennomfører spørringene mot `qwen4-35b` som kjører på en lokal
llama.cpp-server (`http://100.90.19.108:8080/v1`, OpenAI-kompatibel, 64k context).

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
│   ├── Kodearkiv: clone/pull aktive repo + codegraph init/sync      │
│   └── Agent: pi-coding-agent (SDK / --print / RPC)                 │
│        Modell: qwen4-35b via OpenAI-kompatibel API                 │
│        Verktøy: codegraph explore/context/node/query + read/grep   │
│                                                                    │
│  /kodebase/<repo> — alle aktive (ikke-arkiverte) repo, klonet      │
│  codegraph-init per repo-toppmappe (fullt kodearkiv/indeks)        │
└────────────────────────────┬───────────────────────────────────────┘
                             │ nettverk ut av sbx (utgående, tillates)
                             ▼
              llama.cpp-server (qwen4-35b) på vertsmaskinen

Svar (norsk, overordnet nivå, ev. kodeblokker) postes tilbake via
chat.postMessage med thread_ts → svar i samme tråd som meldingen.
```

Én prosess, eiet av dette repoet — kjører inne i sbx:

| Komponente (i samme server) | Ansvar |
|---|---|
| **Slack-listener** | Socket Mode, `app_mention`/`message.im`, status, publisere svar i tråd |
| **Kodearkiv-modul** | GitHub-listing, clone/pull, `codegraph init`/`sync`, REPOER.md |
| **Agent-modul** | Undersøke kodebasen med codegraph + pi, generere svar |

Fordeler med å samle alt i sbx:
- Sandkassen er hele oppsettet: én `sbx run`/`sbx exec` starter hele løsningen.
- Agenten og koden deler samme filsystem — ingen `sbx exec`-bro eller fil-deling nødvendig.
- Isoleringen fra vertsmaskinen gjelder også selve serveren og KI-genererte kommandoer.

Serveren trenger kun **utgående** nettverk fra sbx: mot `wss://` (Slack Socket
Mode), `https://api.github.com` (kodearkiv) og mot llama.cpp-serveren på
verten (`http://100.90.19.108:8080`). Slack-tokens (bot + app) og
GitHub-readonly-token mountes inn i sbx via miljøvariabler/config ved
`sbx create` — de finnes aldri i repoet.

---

## 2. Val av Slack-API-nivå (basert på docs.slack.dev/ai)

Slack har i 2025/2026 lansert et dedikert **agent-plattform-lag**. Alternativene:

### Alternativ A — Klassisk bot med Events API + Socket Mode (anbefalt for demo)
- App med `app_mentions:read`, `chat:write`, `im:history`, `channels:history`.
- Lytter på `app_mention` (kanaler) og `message.im` (DM).
- Svar med `chat.postMessage(..., thread_ts=<meldingens ts>)` → blir liggende i tråd.
- `chat.postMessage` med `assistant_thread`/`assistant:write`-scope gir i tillegg:
  - **Assistant threads**: egen fane for appen med tittel, forslag til prompts
    (`assistant.threads.setSuggestedPrompts`), og `agents.sessions.setStatus`
    (nytt navn på `assistant.threads.setStatus`) for «tenker ...»-indikator.
- **Socket Mode** betyr at appen kjører lokalt uten offentlig URL eller proxy —
  perfekt for «jeg kjører appen selv på denne maskinen for å illustrere».
- Fungerer like bra fra innside av sbx: Socket Mode er kun en utgående
  WebSocket-forbindelse, ingen port-åpning nødvendig.

### Alternativ B — Offisielt agent-quickstart (`slack create agent`)
- Slack CLI + Bolt + Claude/OpenAI/Pydantic-agent-rammeverk.
- Gir ferdig oppsett for agent-UX: split-view container, top-nav-inngang,
  tekstreaming, antydede prompts, `assistant:write`-scope, events som
  `agent_session_stopped`.
- Krever **betalt plan eller Slack Developer Program** (gratis sandbox-workspace
  med alle AI-featurene). Agent-eventene (`agent_session_*`, Messages-fanen)
  er nyere og krever oppdatert workspace.

### Alternativ C — Slackbot MCP-klient
- Kobler en remote MCP-server til Slackbot. Feil spor her: vi vil eie
  modellen og flyten, ikke la Slackbot orkestrere.

### Alternativ D — Workflow Builder med AI-steg
- For lite kontroll, ingen agenter, ingen codegraph-integrasjon. Utelukket.

**Anbefaling:** Start med **A** (enkel, fungerer på gratis workspace, gir
nøyaktig den oppførte oppførselen: @-mention → svar i tråd). Legg til
**B** som utrulling: bytt listeneren til Bolt + `assistant`-klassen for
DM-tråder med statusindikator og antydede prompts («Hvilken kode integrerer
mot Enhetsregisteret?», «Hvordan er arkiserveringen i LovisaOrgan?»).

Nøkkelscopes uansett spor: `app_mentions:read`, `channels:history`,
`chat:write`, `im:history`, ved DM-assistent: `assistant:write`.

---

## 3. Kodearkiv: klon + codegraph i sbx

### 3.1 Oppsett av sandkassen
```bash
sbx create snakk-med-kodebasen          # engangsoppsett
```
Inne i sbx installeres `codegraph` og pi-coding-agent (samme versjon som her),
og dette repoet bygges/kjøres. Alle tokens leveres som miljøvariabler.
Repoene clones til `~/kodebase/<org>/<repo>` inne i sandkassen.

### 3.2 Synk-modul (kjører inne i serveren, inne i sbx)
Synket er en del av serverprosessens livssyklus (timeintervall internt i
serveren) — ikke et eksternt cron-jobb på verten:
1. List alle repo i organisasjonen via GitHub-API: `GET /orgs/{org}/repos?per_page=100`
2. Filtrer bort `archived == true`.
3. For hvert aktive repo:
   - finnes ikke → `git clone`
   - finnes → `git fetch && git reset --hard origin/default-branch`
4. Kjører `codegraph init` (første gang) eller `codegraph sync` (etterfølgende)
   i **toppmappen til hvert repo**, slik at whole-repo-indeks blir bygget.
5. Genererer `REPOER.md` — en maskin-/modelllesbar katalog
   (navn, beskrivelse, primærspråk, domene) som legges ved som kontekst
   i hvert KI-kall. Dette løser «hvilket repo mentes?» uten å gjøre
   codegraph-direkte oppslag mot 200 repoer.

Synket kjøres periodisk inne i serveren (f.eks. hver time) og kan også utløses
manuelt med `/synk` i Slack for demonstrasjonens skyld.

### 3.3 codegraph som verktøylag
codegraph gir agenten et par kommandoner som er skreddersydd for LLM-kontekst:
- `codegraph explore "<q>"` — relevante symboler + kilde + kallbaner i én shot
- `codegraph context "<oppgave>"` — symboler, relasjoner og kodeblokker
- `codegraph node <symbol>` — én symbols kilde + callers/callees
- `codegraph query "<søk>"` — symbolsøk

I pi instansieres codegraph som **MCP-server** i samme prosess/sandkasse, slik at
qwen4-35b får disse som natives tool-calling framfor å skulle generere CLI-kommandoer.

---

## 4. KI-laget: qwen4-35b

- Modell: `qwen4-35b`, reasoning-modus `medium`, OpenAI-kompatibel
  `chat/completions` mot `http://100.90.19.108:8080/v1`.
- To måter å koble agenten til den:
  - **Enkel (anbefalt)**: pi velger `--model qwen4-35b` (provider `llama.cpp`
    er allerede konfigurert i pi-settings).
  - **Egen loop** (hvis man vil unngå pi): direkte tool-calling mot
    `/v1/chat/completions` med codegraph-funksjoner som tools.

### 4.1 Systemprompt (utkast, norsk)
```
Du er «Snakk med kodebasen», en assistent som svarer på spørsmål om
organisasjonens kodebaser.

Regler:
- Svar på norsk.
- Svar på overordnet nivå: arkitektur, flyt, ansvar og hvor koden ligger
  (repo + fil). Ikke lim inn store kodeutdrag; bruk korte kodeblokker kun
  når de gir innsikt (f.eks. et endepunkt-signatur eller et konfig-utdrag).
- Hvis spørsmålet ikke peker på ett bestemt repo: søk i ALL kode
  (start i REPOER.md-katalogen, deretter codegraph explore på tvers).
- Hvis et repo er nevnt (f.eks. «Lovisa» → lovisa-repoet), avgrens til det.
- Referer alltid til konkrete filer og symboler i svaret, slik at leseren
  kan gå videre selv.
- Si fra ærlig hvis du ikke finner svaret i kodebasen.
```

### 4.2 RAG-strategi (ingen vektordatabase nødvendig)
Med codegraph som indeks behøves ikke egen embedding-pipeline:
1. `REPOER.md` i prompten gir kandidatvalg.
2. Agenten gjør 1–3 `codegraph explore`-kick mot sannsynlig repo (eller alle).
3. Resultatet (symboler + kallbaner + kildeutdrag) settes inn som verktøyrespons.
4. qwen4-35b (64k context) resonerer og svarer.
Dette er nok for et demo-oppsett og unngår et helt eget indeks-lag.

---

## 5. Spørjebehandling — flyt i serveren

1. `app_mention`-event mottas via Socket Mode (WebSocket ut fra sbx).
2. Serveren verifiserer at teksten egentlig er et spørsmål (kan være rent nevnte).
3. Reaksjon 👀 på meldingen + status «Leter i kodebasen ...»
   (`agents.sessions.setStatus` / `assistant.threads.setStatus` ved DM).
4. Serveren kaller pi in-process via SDK (`createAgentSession` +
   `session.prompt()`), eller via `pi --print`/RPC som barneprosess —
   SDK er førstepvalg nå serveren uansett kjører i Node:
   ```ts
   const { session } = await createAgentSession({
     model: "qwen4-35b",
     cwd: "~/kodebase",
   });
   const svar = await session.prompt(sporsmaal);
   ```
5. Svaret postes i **samme tråd**:
   `chat.postMessage({ channel, thread_ts: event_ts, text })`.
6. Feilhåndtering: timeout (f.eks. 5 min), tomme svar, og API-feil gir
   beskjed i tråd + rydding av reaksjonen. Slack-meldinger maxes på 4000
   tegn — serveren splitter ved behov (` ``` `-bevisst splitting).

Samtidighet: én pi-session per henvendelse enklest; intern kø i serveren hvis
flere spør samtidig (llama.cpp-serveren tåler sannsynligvis kun én tung
forespørsel om gangen).

---

## 6. Sikkerhet og grenser

- **Lesende git-tilgang**: readonly deploy-token kun for clone/pull;
  agenten har skrivetilgang kun innenfor sandkassen.
- Hemmeligheter (Slack-tokens, GitHub-token) injectes som miljøvariabler i
  sbx via sbx-config — aldri i repoet eller i prompter.
- sbx-ens isolasjon betyr at KI-genererte kommandoer (hvis agenten bruker
  shell) ikke kan nå vertsfilsystemet utover det sbx eksplisitt deler.
  Serveren og agenten deler kun sandkassen — vertsmaskinen er utenfor unntatt
  llama.cpp-API-et, som er forespørselsbasert.
- Demo-scope: appen installeres kun i organisasjonens workspace; ingen
  Marketplace-distribusjon nødvendig.
- Personopplysninger: kode kan inneholde følsomme navn/konfig — hold
  llama.cpp-serveren lokal (den er det allerede) og noter dette i demoens
  sikkerhetsbildet.

---

## 7. Steg-for-steg gjennomføring

**M1 — Sandkasse + server-skall (½ dag)**
1. `sbx create snakk-med-kodebasen`; installer codegraph + pi i sbx.
2. Bootstrap av serveren i dette repoet (Node/TS): package.json, konfig
   (miljøvariabler), evt. Dockerfile for sbx-imageet.
3. Verifiser utgående nettverk fra sbx: `curl` mot Slack API, GitHub og
   llama.cpp-serveren.

**M2 — Slack-listener (½ dag)**
4. Opprett Slack-app (hvis ingen betalt workspace: meld på Slack
   Developer Program for gratis sandbox). Skru på Socket Mode; generer
   `App-Level Token` (`connections:write`).
5. Bolt-oppsett inne i serveren: `app_mention`-håndterer som reagerer 👀 og
   poster «Mottatt — undersöker ...» i tråd. Verifiser mot workspacet.

**M3 — Kodearkiv-modul (½ dag)**
6. Implementer synk inne i serveren (GitHub-listing → clone/pull →
   codegraph init/sync → REPOER.md). Kjør for hele organisasjonen; sjekk
   `codegraph status`.
7. Sett opp periodisk synk inne i serveren (timevis) + `/synk`-kommando.

**M4 — KI-kall ende-til-ende (1 dag)**
8. Serveren kaller pi via SDK med qwen4-35b og systemprompten.
9. Installer codegraph som MCP-verktøy i pi.
10. Test de to referansespørsmålene:
   - «Hvilken kode har vi som integrerer med Enhetsregisteret?»
   - «Ville det vært mulig å legge til headeren Content-Type på
     /metrics-endepunktet til Wildfly i Lovisa?»
11. Iterer på prompt/context-budget (64k: REPOER.md + tool-responses).

**M5 — Opplevelse og polish for demo (½ dag)**
12. Reaksjoner (👀 underveis, ferdig-rydding), statusindikator, feilbudskap.
13. Valgfritt: DM-assistent-tråd med antydede prompts (krever betalt/utviklerprogram).
14. Kort README: architecture-diagram, scopes, how-to-run (én `sbx run`-kommando).
15. Innspilt/gjennomkjørt demo med 3–4 typiske spørsmål.

---

## 8. Åpne spørsmål / risikoer

| Punkt | Kommentar |
|---|---|
| Workspace-plan | Assistant threads / agent-UX krever betalt plan eller Developer Program. Kjernfunksjonen (@mention → trådsvar) funker på gratis. |
| qwen4-35b context (64k) | store codegraph-utdrag kan sprenge vinduet; serveren må truncere verktøyrespons per repo. |
| Repo-ambiguitet | «Lovisa» må mappes mot repo-navn — løses av REPOER.md-katalogen + be om avklaring i tråd hvis ambiguitet består. |
| Svarhastighet | 35B-modell på lokal maskin: regn med 30–120 s per spørsmål; statusindikator er viktig. |
| GitHub-rate limits | Organisasjonslisting med readonly token er comfortably innenfor limits; caching av REPOER.md i 1 uke. |
| sbx-nettverk | Serveren trenger utgående WebSocket mot Slack, HTTPS mot GitHub og HTTP mot llama.cpp på verten; verifiser sbx-policy før M2. |
| Arkiverte repoer | Syn-modulen må også `codegraph uninit` + slette repo som blir arkivert underveis (demoens tillitsbilde: «speil av dagens virkelighet»). |

---

## 9. Nøkkelfiler som skal opprettes

```
snakk-med-kodebasen/        # alt kjøres inne i sbx
├── plan.md                 # denne filen
├── package.json
├── Dockerfile              # sbx-image: node + codegraph + pi
├── src/
│   ├── index.ts            # oppstart: Slack-listener + kodearkiv + agent
│   ├── slack.ts            # Socket Mode, app_mention/message.im, trådsvar
│   ├── kodearkiv.ts        # GitHub-listing, clone/pull, codegraph init/sync, REPOER.md
│   └── agent.ts            # pi SDK-kall mot qwen4-35b, verktøy, parsing
├── scripts/setup-sbx.sh    # opprett sbx med tokens/miljøvariabler
└── prompt/systemprompt.md  # norsk systemprompt (kap. 4.1)
```