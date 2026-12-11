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
import { stillSporsmaal, type AgentDeps } from "./agent.js";
import { loadConfig, validerConfig, type Config } from "./config.js";
import { rensHemmeligheterFraMiljø } from "./hemmeligheter.js";
import { kjørSynk, standardKjør, type KodearkivDeps } from "./kodearkiv.js";
import { createLogger } from "./logger.js";
import { normaliserHttpDispatcher, unntaLlmFraProxy } from "./nettverk.js";
import { lagSlotvakt } from "./slot.js";
import { startSlack, type SlackDeps } from "./slack.js";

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
		stillSporsmaal: async (sporsmaal, onProgress) => stillSporsmaal(agentDeps, sporsmaal, onProgress),
		ventPåLedigSlot: async () =>
			lagSlotvakt({ llmBaseUrl: config.llmBaseUrl, modell: config.llmModel, logger }).ventTilLedig(),
		kjørSynk: async () => {
			await kjørSynk(kodearkivDeps);
		},
	};

	await startSlack(slackDeps);
	logger.log("startup", { komponent: "server", status: "klar" });

	const avbryt = () => {
		logger.log("startup", { komponent: "server", hendelse: "avbryter" });
		clearInterval(interval);
		logger.lukk();
		process.exit(0);
	};
	process.on("SIGINT", avbryt);
	process.on("SIGTERM", avbryt);
}

// Kun kjør direkte (ikke ved import i tester).
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
	main().catch((e) => {
		process.stderr.write(`Oppstart feilet: ${e instanceof Error ? e.message : String(e)}\n`);
		process.exit(1);
	});
}
