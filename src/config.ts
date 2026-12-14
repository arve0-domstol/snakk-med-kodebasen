/**
 * Config via miljøvariabler (kap. 5 / M1 i plan.md).
 *
 * Hemmeligheter leses kun fra miljø (injisert i sandkassen fra .env-fila
 * som scripts/setup-sbx.sh kopierer inn), aldri fra repoet eller prompter.
 */

export interface Config {
	/** Slack Bot User OAuth Token (xoxb-...) */
	slackBotToken: string;
	/** Slack App-Level Token for Socket Mode (xapp-...) */
	slackAppToken: string;
	/** Slack signing secret (validerer events) */
	slackSigningSecret: string;
	/** Read-only GitHub token (fine-grained PAT) */
	githubToken: string;
	/** Organisasjon hvis repoer skal synces */
	githubOrg: string;
	/** GitHub API base (kan overstyres i tester/mirror) */
	githubApiUrl: string;
	/** Mappe med alle aktive repoer + felles codegraph-indeks */
	kodebaseDir: string;
	/** pi-konfig-mappe (models.json med qwen4-35b) */
	piAgentDir: string;
	/** OpenAI-kompatibel endpoint for qwen4-35b */
	llmBaseUrl: string;
	/** Modell-id i pi (provider "llama.cpp") */
	llmModel: string;
	/** Timeout per KI-spørring (ms) */
	agentTimeoutMs: number;
	/** Intervall for kodearkiv-synk (ms) */
	syncIntervalMs: number;
	/** ndjson-loggfil */
	logFile: string;
	/** Slack user-ID som får varsel ved sikkerhetsbrudd i nattlig revisjon (tom = kun logg) */
	trustButVerifyVarsler: string;
	/** Intervall for nattlig sikkerhetsrevisjon av server.log (ms) */
	revisjonIntervalMs: number;
	/** Utsatt før første sikkerhetsrevisjon etter oppstart (ms) */
	revisjonFørsteMs: number;
	/** Dry-run: ikke snakk med Slack/GitHub, bare logg planer */
	dryRun: boolean;
}

const PAKROTE_MAPPE = new URL("..", import.meta.url).pathname;

function required(env: NodeJS.ProcessEnv, key: string): string {
	const value = env[key]?.trim();
	if (!value) {
		throw new Error(`Manglet miljøvariabel: ${key}`);
	}
	return value;
}

function optional(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
	const value = env[key]?.trim();
	return value && value.length > 0 ? value : fallback;
}

function optionalInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
	const value = env[key]?.trim();
	if (!value) return fallback;
	const n = Number.parseInt(value, 10);
	if (!Number.isFinite(n) || n <= 0) {
		throw new Error(`Miljøvariabel ${key} må være et positivt heltall, fikk: ${value}`);
	}
	return n;
}

/**
 * Liste over påkrevde nøkler for full drift (brukes av index.ts for validationsfeil).
 *
 * GITHUB_TOKEN er bevisst IKKE på lista: i sbx-opplegget ligg GitHub-auth
 * som service-secret i sbx ('sbx secret set github --sandbox …'), som proxyen
 * bruker på vegne av sandkassen. Tokenet skal ikkje finnast i .env inne i
 * sandkassen; config-feltet er berre for drift utanfor sbx.
 *
 * SLACK_SIGNING_SECRET er heller ikkje på lista: i Socket Mode trengst han
 * ikkje i det heile — Bolt verifiserer ikkje signaturar på WS-meldingar,
 * sjølve WS-oppkoplinga er autentisert. Feltet finst berre for drift med
 * HTTP-receiver utanfor sbx.
 */
export const PAKREVDE_NOKLER = [
	"SLACK_BOT_TOKEN",
	"SLACK_APP_TOKEN",
	"GITHUB_ORG",
] as const;

export function manglendeNokler(env: NodeJS.ProcessEnv = process.env): string[] {
	return PAKREVDE_NOKLER.filter((key: (typeof PAKREVDE_NOKLER)[number]) => !env[key]?.trim());
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
	const dryRun = env["DRY_RUN"] === "1" || env["DRY_RUN"] === "true";
	return {
		slackBotToken: optional(env, "SLACK_BOT_TOKEN", ""),
		slackAppToken: optional(env, "SLACK_APP_TOKEN", ""),
		slackSigningSecret: optional(env, "SLACK_SIGNING_SECRET", ""),
		githubToken: optional(env, "GITHUB_TOKEN", ""),
		githubOrg: optional(env, "GITHUB_ORG", ""),
		githubApiUrl: optional(env, "GITHUB_API_URL", "https://api.github.com"),
		kodebaseDir: optional(env, "KODEBASE_DIR", "/kodebase"),
		piAgentDir: optional(env, "PI_CODING_AGENT_DIR", `${PAKROTE_MAPPE}pi-config`),
		llmBaseUrl: optional(env, "LLM_BASE_URL", "http://100.90.19.108:8080/v1"),
		llmModel: optional(env, "LLM_MODEL", "qwen4-35b"),
		agentTimeoutMs: optionalInt(env, "AGENT_TIMEOUT_MS", 5 * 60 * 1000),
		syncIntervalMs: optionalInt(env, "SYNC_INTERVAL_MS", 60 * 60 * 1000),
		logFile: optional(env, "LOG_FILE", "server.log"),
		trustButVerifyVarsler: optional(env, "TRUST_BUT_VERIFY_VARSLER", ""),
		revisjonIntervalMs: optionalInt(env, "TRUST_BUT_VERIFY_INTERVAL_MS", 24 * 60 * 60 * 1000),
		revisjonFørsteMs: optionalInt(env, "TRUST_BUT_VERIFY_FØRSTE_MS", 15 * 60 * 1000),
		dryRun,
	};
}

const KRAV_MOT_FELT: Record<(typeof PAKREVDE_NOKLER)[number], keyof Config> = {
	SLACK_BOT_TOKEN: "slackBotToken",
	SLACK_APP_TOKEN: "slackAppToken",
	GITHUB_ORG: "githubOrg",
};

/** Validér at alt som trengs for full drift er satt; kast med tydelig feilmelding ellers. */
export function validerConfig(config: Config): void {
	const mangel = PAKREVDE_NOKLER.filter((key: (typeof PAKREVDE_NOKLER)[number]) => !config[KRAV_MOT_FELT[key]]);
	if (mangel.length > 0) {
		throw new Error(
			`Manglende konfigurasjon: ${mangel.join(", ")}. ` +
			"Sett disse i .env (se .env.example) — scripts/setup-sbx.sh --run leser den.",
		);
	}
}
