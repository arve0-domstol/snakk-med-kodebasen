/**
 * Oppstart (M1/M5): config → token-sjekk → kodearkiv-synk (første gang +
 * timevis) → Slack-listener → agent-kall via pi SDK.
 *
 * DRY_RUN=1: utfør ingen ekstern I/O; logg planene og avslutt. Brukes av
 * smoke-test som verifikasjon på at oppstartstråden virker.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stillKlassifisering, stillSporsmaal, type AgentDeps } from "./agent.js";
import { loadConfig, validerConfig, type Config } from "./config.js";
import { rensHemmeligheterFraMiljø } from "./hemmeligheter.js";
import { kjørSynk, standardKjør, type KodearkivDeps } from "./kodearkiv.js";
import { createLogger } from "./logger.js";
import { normaliserHttpDispatcher, unntaLlmFraProxy } from "./nettverk.js";
import { lagSlotvakt } from "./slot.js";
import { erBrukerBlokkert } from "./sikkerhet.js";
import { lagSlackAgent, lagSlackRequestInterceptor } from "./proxy.js";
import { startSlack, type SlackDeps } from "./slack.js";
import { REVISJON_SYSTEMPROMPT, startNattligRevisjon } from "./trust-but-verify.js";

const PAKROTE = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * Kap. 4.3 / M3: verifiser at GITHUB_TOKEN kun har read-only-tilgang ved å
 * kjøre scripts/sjekk-token.sh. Feiler hardt — serveren avslår å starte —
 * hvis tokenet kan skrive.
 */
export async function sjekkGitHubToken(config: Config, logger: ReturnType<typeof createLogger>): Promise<void> {
	if (config.dryRun) {
		logger.log("varsel", { handling: "token_sjekk", status: "hoppet_over_dry_run" });
		return;
	}
	// I sbx-opplegget ligg GitHub-auth som service-secret i proxyen — då finst
	// ingen token i prosessen å verifisere, og read-only-garantien ligg på
	// sjølve secreten (sett via 'sbx secret set github --sandbox …').
	if (!config.githubToken) {
		logger.log("varsel", { handling: "token_sjekk", status: "hoppet_over_github_secret" });
		return;
	}
	const script = join(PAKROTE, "scripts", "sjekk-token.sh");
	if (!existsSync(script)) {
		throw new Error(`Finner ikke ${script} — kan ikke verifisere read-only-tilgang for GITHUB_TOKEN.`);
	}
	await new Promise<void>((løfter, kast) => {
		const barn = spawn("bash", [script], {
			env: { ...process.env, GITHUB_TOKEN: config.githubToken, GITHUB_ORG: config.githubOrg, GITHUB_API_URL: config.githubApiUrl },
			stdio: ["ignore", "inherit", "inherit"],
		});
		barn.on("error", kast);
		barn.on("exit", (kode) => {
			if (kode === 0) løfter();
			else kast(new Error(`sjekk-token.sh avslapp med kode ${kode} — GITHUB_TOKEN har ikke verifiserbar read-only-tilgang. Avslår oppstart.`));
		});
	});
	logger.log("startup", { komponent: "token_sjekk", status: "ok" });
}

export async function main(): Promise<void> {
	const config = loadConfig();
	const logger = createLogger({ file: config.logFile });

	// inne i sbx-sandkassen: pi sin globale dispatcher bryter TLS mot
	// gateway-proxyen — nullstill til en vanlig EnvHttpProxyAgent, og la
	// LLM-trafikk gå direkte (IKKE via proxyen).
	unntaLlmFraProxy(config.llmBaseUrl);
	normaliserHttpDispatcher();

	logger.log("startup", {
		komponent: "index",
		dry_run: config.dryRun,
		kodebase: config.kodebaseDir,
		modell: config.llmModel,
		org: config.githubOrg,
	});

	if (!config.dryRun) {
		validerConfig(config);
	}

	// Tryggleik: fjern hemmelige nøkler frå prosessmiljøet så barneprosessar
	// (agenten sin bash, git, codegraph) og vilkårlege printenv ikkje ser dei.
	// Verdiene er allereie lesne av loadConfig og ligg i config/deps.
	const fjernet = rensHemmeligheterFraMiljø();
	if (fjernet.length > 0) {
		logger.log("startup", { komponent: "miljø", hendelse: "hemmeligheter_fjerna", nøkler: fjernet });
	}

	const kodearkivDeps: KodearkivDeps = {
		org: config.githubOrg,
		token: config.githubToken,
		kodebaseDir: config.kodebaseDir,
		githubApiUrl: config.githubApiUrl,
		kjør: standardKjør,
		logger,
		dryRun: config.dryRun,
	};

	const kjørSynkMedyg = async (): Promise<void> => {
		try {
			await kjørSynk(kodearkivDeps);
		} catch (e) {
			const årsak = e instanceof Error ? (e.cause instanceof Error ? `${e.message}: ${e.cause.message}` : e.message) : String(e);
			logger.log("sync_feil", { feil: årsak });
		}
	};

	if (config.dryRun) {
		// Verifikasjonssti: vis at synk-tråden og agent-wiringen initieres uten ekstern I/O.
		logger.log("startup", { komponent: "dry_run", steg: "synk_plan" });
		await kjørSynkMedyg();
		logger.log("startup", { komponent: "dry_run", steg: "ferdig", melding: "DRY_RUN — ingen Slack-start, ingen ekstern I/O." });
		logger.lukk();
		return;
	}

	// M3: hard verifikasjon av read-only GitHub-token før noe annet kjører.
	await sjekkGitHubToken(config, logger);

	const agentDeps: AgentDeps = {
		kodebaseDir: config.kodebaseDir,
		piAgentDir: config.piAgentDir,
		systemPromptPath: join(PAKROTE, "prompt", "systemprompt.md"),
		llmProvider: "llama.cpp",
		llmModel: config.llmModel,
		timeoutMs: config.agentTimeoutMs,
		sikkerhetsloggFil: join(PAKROTE, "security-state.json"),
		logger,
	};

	// Første synk + periodisk timevis inne i serveren (kap. 3.2).
	void kjørSynkMedyg();
	const interval = setInterval(() => void kjørSynkMedyg(), config.syncIntervalMs);
	interval.unref();

	const slackDeps: SlackDeps = {
		botToken: config.slackBotToken,
		appToken: config.slackAppToken,
		signingSecret: config.slackSigningSecret,
		logger,
		stillSporsmaal: async (sporsmaal, userId, onProgress, brukerForespørsel, hentIdentitet) =>
			stillSporsmaal(agentDeps, sporsmaal, userId, onProgress, brukerForespørsel, hentIdentitet),
		erBrukerBlokkert: async (userId) => erBrukerBlokkert(agentDeps.sikkerhetsloggFil, userId),
		ventPåLedigSlot: async () =>
			lagSlotvakt({ llmBaseUrl: config.llmBaseUrl, modell: config.llmModel, logger }).ventTilLedig(),
		kjørSynk: async () => {
			await kjørSynk(kodearkivDeps);
		},
	};

	await startSlack(slackDeps);
	logger.log("startup", { komponent: "server", status: "klar" });

	// Trust-but-verify: nattlegrunnsjekk av loggen — kvar interaksjon
	// (agent_start → agent_done/agent_feil) vert vurdert av agenten for
	// sikkerheitsbrudd; brudd varslar konfigurert Slack-bruker i DM.
	const stoppRevisjon = startNattligRevisjon(
		{
			loggFil: config.logFile,
			stateFil: join(PAKROTE, "trust-but-verify-state.json"),
			logger,
			stillVurdering: (payload) => stillKlassifisering(agentDeps, REVISJON_SYSTEMPROMPT, payload, 300),
			varsleBrudd: (info) => varselOmBruddPåSlack(config, logger, info),
		},
		config.revisjonIntervalMs,
		config.revisjonFørsteMs,
	);
	logger.log("startup", {
		komponent: "revisjon",
		status: "planlagt",
		interval_ms: config.revisjonIntervalMs,
		varsler: config.trustButVerifyVarsler || "(ingen — berre logg)",
	});

	const avbryt = () => {
		logger.log("startup", { komponent: "server", hendelse: "avbryter" });
		clearInterval(interval);
		stoppRevisjon();
		logger.lukk();
		process.exit(0);
	};
	process.on("SIGINT", avbryt);
	process.on("SIGTERM", avbryt);
}

/**
 * Varsle konfigurert Slack-brukar (typisk @Arve Seljebu) i DM om eit
 * oppdaga sikkerheitsbrudd. WebClienten må få same proxy-agent og
 * requestInterceptor som resten av Slack-trafikken — elles blir ikkje
 * plasshaldarane bytta av proxyen og authen svikter (sjå src/proxy.ts).
 */
export async function varselOmBruddPåSlack(
	config: Config,
	logger: ReturnType<typeof createLogger>,
	info: {
		begrunnelse: string;
		startTs?: string;
		spørsmål?: string;
		userId?: string;
		identitet?: { fullName?: string; navn?: string; epost?: string };
	},
): Promise<void> {
	if (!config.trustButVerifyVarsler) {
		logger.log("revisjon", { handling: "varsling_hoppet_over", grunn: "TRUST_BUT_VERIFY_VARSLER er ikkje sett" });
		return;
	}
	const { WebClient } = await import("@slack/web-api");
	const agent = lagSlackAgent();
	const plasshaldarar = [config.slackBotToken].filter((v) => v.startsWith("sbx-cs-"));
	const klient = new WebClient(config.slackBotToken, {
		agent,
		requestInterceptor: lagSlackRequestInterceptor(plasshaldarar),
	});
	const dm = await klient.conversations.open({ users: config.trustButVerifyVarsler });
	const kanalId = (dm.channel as { id?: string } | undefined)?.id;
	if (!kanalId) throw new Error("conversations.open returnerte ikkje ein DM-kanal");
	// Fullt navn, @-navn og e-post til brukaren bak interaksjonen — loggene
	// frå eldre server.runnar har ikkje identitet, då fell vi på user-ID.
	const id = info.identitet;
	const delar: string[] = [];
	if (id?.fullName) delar.push(`navn: ${id.fullName}`);
	if (id?.navn) delar.push(`@${id.navn}`);
	if (id?.epost) delar.push(`epost: ${id.epost}`);
	const identitetsTekst = delar.length > 0 ? delar.join(", ") : (info.userId ?? "(ukjend brukar)");
	const tekst = [
		`⚠️ <@${config.trustButVerifyVarsler}> Mogeleg sikkerheitsbrudd oppdaga i kodebase-assistenten:`,
		`• *Hending:* ${info.startTs ?? "(ukjend tidspunkt)"}`,
		`• *Brukar:* ${identitetsTekst}`,
		`• *Grunn:* ${info.begrunnelse}`,
		`• *Førespurnad:* ${(info.spørsmål ?? "(ukjend)").slice(0, 300)}`,
	].join("\n");
	await klient.chat.postMessage({ channel: kanalId, text: tekst });
	logger.log("revisjon", { handling: "varslet", bruker: config.trustButVerifyVarsler });
}

// Kun kjør direkte (ikke ved import i tester).
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
	main().catch((e) => {
		process.stderr.write(`Oppstart feilet: ${e instanceof Error ? e.message : String(e)}\n`);
		process.exit(1);
	});
}
