# Snakk med kodebasen

Slack-app som svarer på spørsmål om organisasjonens kodebase via
`@snakk-med-kodebasen`. Én Node/TS-tjener kjøres inne i en `sbx`-sandkasse på
verts, med Socket Mode mot Slack (ingen offentlig URL), ett felles
codegraph-indeks over alle aktive repoer, og `qwen4-35b` på lokal
llama.cpp-server som modell.

Se `plan.md` for full arkitekturbeskrivelse.

## Arkitektur i ett bilde

```
Slack ⇄ (Socket Mode, WebSocket ut)  tjener  ⇄  llama.cpp (qwen4-35b)
                                              ⇄  /kodebase (git clone/pull + codegraph sync)
```

- **Slack**: `app_mention` / `message.im` → status-emoji (⌛/👀) → FIFO-kø
  (én agent-spørring om gangen) → pi-SDK mot qwen4-35b → trådsvar. Direktemeldinger
  og DM-tråder trenger ikke @-nevning; i kanaler svarer boten bare på meldinger
  der den nevnes. Ved nevning i en kanaltråd får agenten med tidligere
  trådsmeldinger som kontekst.
- **Kodearkiv** (`src/kodearkiv.ts`): lister aktive (ikke-arkiverte) repo i
  org-en, clone/puller til `/kodebase`, kjører `codegraph init`/`sync` i
  `/kodebase` (Ett felles indeks), skriver `REPOER.md`-katalog og
  `TEAMER.md` med team-beskrivelser, medlemmenes fulle navn, GitHub-logins og
  eventuelle bioer.
- **Agent** (`src/agent.ts`): pi via SDK, `read/grep/find/ls/bash`-verktøy
  (bevisst uten write/edit), codegraph-skill i `skills/`.
- **Sikkerhet**: read-only GitHub-token (verifiseres ved oppstart via
  `scripts/sjekk-token.sh`), sbx deny-all-nettverk med hvitelistede
  endepunkter, non-root, alt i sandkassen.
- **Sikkerhetsvurdering**: hver brukerforespørsel vurderes først av en separat
  modelløkt uten verktøy, med maksimalt 200 tokens. Første flaggede forespørsel
  avvises med en advarsel; den andre blokkerer brukeren. Teller og flaggede
  forespørsler lagres i `security-state.json` og overlever omstart. Direkte
  kommandoer mot filer utenfor godkjent kodebase og forespørsler om å endre
  filer, committe eller pushe flagges også. Statusmeldingen oppdateres med
  verktøyframdrift og sluttstatus.

## Komme i gang (utvikling på maskin)

```bash
npm install
npm run verify        # typecheck + enhets tester + smoke-test
```

`npm run verify` inkluderer en DRY_RUN-start av selve serveren
(`scripts/smoke-test.sh`) — den verifiserer config, logger, synk-tråd og
agent-wiring uten ekstern I/O.

Kjøretidspakkene `@slack/bolt` og pi skal installeres via `npm install`;
bygg med `npm run build` → `dist/index.js`.

## Deploy (M1–M5, se plan.md)

1. **M1 — Infrastructure**: opprett Slack-app. Fra app-konsollen trenger vi bare
   tre verdier: `SLACK_APP_TOKEN` (App-Level Token, `connections:write`),
   `SLACK_BOT_TOKEN` (etter Install to Workspace; bot-scopes `app_mentions:read`,
   `channels:history`, `chat:write`, `reactions:write`, `im:history`,
   `im:message`, `groups:history`) og `SLACK_SIGNING_SECRET`. `groups:history`
   trengst for å hente trådhistorikk frå private kanalar. Installer appen på
   nytt etter at scopes er endra. Boten må ha lov til å skrive i kanalen;
   Slack avviser meldinger i skrivebeskytta kanalar.
   App ID, Client ID/Secret og Verification token brukes ikke (Socket Mode,
   ingen Request Verification). Skru på Event Subscriptions for `app_mention`
   og `message.im`. Lag read-only fine-grained PAT for org-en med
   Organization permissions `Members: read` (for team og medlemslister), fyll
   `.env` (kopier `.env.example`), kjør `bash scripts/run.sh`. Skru på Event
   Subscriptions for `app_mention` og `message.im`; boten svarer på
   `message.im` uten @-nevning, også i DM-tråder. I kanaler utløser bare
   `app_mention` et svar. Skriptet
   oppretter sandkassen (`sbx create shell`) om han manglar, legg til
   nettverkspolicies for det som trengs (Slack, GitHub, npm-registry, mise,
   LLM-serveren), kopierer koden i repoet og `.env` inn med `sbx cp` ved kvar
   køyring, provisionerer verktøy med `mise` (node + codegraph, se
   `mise.toml`), bygger og starter serveren via `sbx exec`.
   `sbx cp` bevarer vertens UID/GID; oppdateringsskriptet rydder derfor gamle
   kildefiler som root og lar dem være skrivebeskyttet for agenten.
2. **M2 — Hello world**: send `@snakk-med-kodebasen` i DM → motta svar.
   Serveren kjører i sandkassen `snakk-med-kodebasen`. Flags på skriptet:
   standardkøyringa (`bash scripts/run.sh`) kopierer inn koden i repoet,
   bygger og startar serveren i forgrunnen (økt åpen så lenge terminalen
   lever), `--bg` startar han
   vedlege med `nohup` + ei keepalive-økt på verts-
   maskina (sbx auto-stoppar sandkassen 30 s etter siste økt), `--setup`
   provisionerer berre utan å starte tenesta, `--stop` stoppar tenesta og
   keepalive-øka, `--force` tømmer heile prosjektmappa i sandkassen
   (inkludert `node_modules`, `dist` og loggar) og bygger alt heilt frå nytt.
3. **M3 — Security**: `scripts/sjekk-token.sh` kjøres automatisk ved
   oppstart; feiler hardt ved skrivetilgang. Kjør `bash scripts/sjekk-token.sh`
   manuelt ved behov.
4. **M4 — Sync**: `/kodebase` fylles ved første oppstart og timevis
   (`SYNC_INTERVAL_MS`); `/synk` i Slack trigger manuell synk.
5. **M5 — Agent quality**: prompt (`prompt/systemprompt.md`) og skills
   (`skills/*/SKILL.md`); eval-spørsmålene i planens kap. 8.

## Miljøvariabler og hemmeligheter

Se `.env.example`. Skriptet kopierer `.env` inn i sandkassen (`sbx cp`) og
serveren leser den inne i sandkassen ved oppstart; aldri committes.

Slik er hemmelighetene håndtert:

- **GitHub**: `GITHUB_TOKEN` ligger **ikke** i `.env` inne i sandkassen, ikke
  i prosessen og ikke på kommandolinja. Tokenet lagres som service-secret i
  sbx (`sbx secret set github --sandbox snakk-med-kodebasen`, gjøres automatisk
  av `run.sh` steg 2b) og lagres i vertens nøkkelring. Proxyen injiserer
  auth mot github.com/api.github.com på vegne av sandkassen, så både `git
  clone`/`pull` og API-listing virker uten token i URL eller header. Bruk et
  fine-grained, read-only PAT — proxyen begrenser ikke hva et gyldig token
  kan gjøre.
- **Slack**: `SLACK_BOT_TOKEN` og `SLACK_APP_TOKEN` lagres som custom
  secrets i sbx (`sbx secret set-custom --sandbox snakk-med-kodebasen
  --host slack.com --host '*.slack.com' --env SLACK_… --value-stdin`,
  gjøres automatisk av `run.sh` steg 2c). inne i sandkassen ser
  prosessen kun en plassholder i disse variablene; proxyen bytter
  plassholderen mot ekte token i `Authorization`-headere mot slack.com —
  verken fil, shell eller prosessmiljø inne i sandkassen inneholder de ekte
  token. Merk: `set-custom` er eksperimentelt i sbx. `SLACK_SIGNING_SECRET`
  trengs ikke i Socket Mode og er fjernet fra kravlisten (kan proxies uansett
  ikke, fordi den kun brukes lokalt til HMAC-verifisering).
- **Ekte Slack-token finnes kun på vertsmaskinen** (i `.env` der, som kilde
  for secret-en ved oppsett/rotasjon). Fjern dem fra vertens `.env` når
  secret-verifikasjon er gjort — de trengs bare ved rotasjon.
- **Agentens verktøyprosess**: serveren fjerner alle hemmelige nøkler fra
  `process.env` rett etter oppstart (`src/hemmeligheter.ts`), slik at pi
  agentens `bash`-verktøy og andre barneprosessar (git, codegraph) ikke
  arver Slack-tokens eller GitHub-token — heller ikke via `printenv`.

## Trust-but-verify: nattlegrunnsgjennomgang av sikkerheten

Serveren kjører en nattlig revisjon (`src/trust-but-verify.ts`) som går
igjennom `server.log`: hver interaksjon fra `agent_start` til
`agent_done`/`agent_feil` — med alle verktøykall og framdriftshendelser
underveis — sendes til agenten med en systemprompt som ber den vurdere om
hendelsen kan ha brutt sikkerheten på serveren (lesing av hemmeligheter,
kommandoer utenfor kodebasen, skrivetilgang, brot på isolasjonen osv.).

- Vurderingen skjer med en engangsklassifisering (`stillKlassifisering` i
  `src/agent.ts`): ingen verktøy, in-memory-økt, max 300 tokens, treated
  loggutdrag som ubetrodde data.
- Progress spores som byte-offset i `trust-but-verify-state.json` — bare
  nye interaksjoner vurderes per runde; rotert/tronket logg leses fra
  starten.
- Ved `BRUDD:`-svar varsles Slack-brukeren i `TRUST_BUT_VERIFY_VARSLER`
  (user-ID, f.eks. `U042DTV9QGM` for @Arve Seljebu) i DM via `chat.postMessage`.
  Tom verdi = kun logging (`type: revisjon` i `server.log`).
- Parametre: `TRUST_BUT_VERIFY_VARSLER`, `TRUST_BUT_VERIFY_INTERVAL_MS`
  (default 24 t), `TRUST_BUT_VERIFY_FØRSTE_MS` (default 15 min etter
  oppstart). Se `.env.example`.

## Verifikasjon i kort

| Steg | Kommando |
|---|---|
| Enhets + type + dry-run | `npm run verify` |
| Token read-only | `bash scripts/sjekk-token.sh` |
| Sandkasse + policies + bygg + start | `bash scripts/run.sh` (eller `--bg` for vedlegande) |
| Berre provisionere, ikkje starta | `bash scripts/run.sh --setup` |
| Oppdatere kode i eksisterande sandkasse | `bash scripts/run.sh` (kopierer alltid inn koden i repoet) |
| Byggje alt heilt frå nytt | `bash scripts/run.sh --force` |
| Stoppe tenesta | `bash scripts/run.sh --stop` |
| Ende-til-ende i Slack | send `@snakk-med-kodebasen` i DM |
