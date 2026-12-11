/**
 * Kodearkiv-modul (kap. 3.2): GitHub-listing → clone/pull → codegraph
 * init/sync i /kodebase (ÉTT felles indeks) → REPOER.md- og TEAMER.md-katalog.
 *
 * Alle eksterne virkemidler (git, codegraph, GitHub-API) injiseres via
 * deps-objektet, slik at modulen kan testes med fakes.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Logger } from "./logger.js";

const execFileAsync = promisify(execFile);

export interface RepoInfo {
	navn: string;
	beskrivelse: string;
	språk: string | null;
	defaultBranch: string;
	url: string;
}

export interface TeamInfo {
	navn: string;
	slug: string;
	beskrivelse: string;
	medlemmer: TeamMemberInfo[];
}

export interface TeamMemberInfo {
	login: string;
	navn: string | null;
	beskrivelse: string | null;
}

export type KommandoKjører = (
	cmd: string,
	args: string[],
	opts?: { cwd?: string; env?: NodeJS.ProcessEnv },
) => Promise<string>;

export interface KodearkivDeps {
	org: string;
	/**
	 * Valgfri GitHub-token. I sbx-opplegget styrer proxyen auth mot github.com
	 * via lagret service-secret (sbx secret set github --sandbox …), slik at
	 * tokenet normalt IKKE finnes i sandkassen. Settes likevel feltet brukes
	 * det i API-kall og clone-URL (utfor sbx).
	 */
	token?: string;
	kodebaseDir: string;
	githubApiUrl: string;
	kjør: KommandoKjører;
	logger: Logger;
	/** Dry-run: logg handlinger, utfør ikke clone/pull/codegraph/sletting. */
	dryRun?: boolean;
}

export interface SyncResultat {
	aktive: RepoInfo[];
	teams: TeamInfo[];
	klonet: string[];
	oppdatert: string[];
	fjernet: string[];
	indeksSyncet: boolean;
}

const standardKjør: KommandoKjører = async (cmd, args, opts) => {
	const { stdout } = await execFileAsync(cmd, args, {
		cwd: opts?.cwd,
		env: opts?.env,
		maxBuffer: 64 * 1024 * 1024,
	});
	return stdout;
};

function githubHeaders(deps: KodearkivDeps): HeadersInit {
	return {
		...(deps.token ? { Authorization: `Bearer ${deps.token}` } : {}),
		Accept: "application/vnd.github+json",
		"X-GitHub-Api-Version": "2022-11-28",
	};
}

async function listGithubPages(
	deps: KodearkivDeps,
	endepunkt: string,
	ressurs: string,
): Promise<Array<Record<string, unknown>>> {
	const alle: Array<Record<string, unknown>> = [];
	let side = 1;
	for (;;) {
		const url = `${deps.githubApiUrl}${endepunkt}?per_page=100&page=${side}`;
		const res = await fetch(url, { headers: githubHeaders(deps) });
		if (!res.ok) {
			throw new Error(`GitHub-API ${res.status} ved listing av ${ressurs} (side ${side}): ${await res.text()}`);
		}
		const data: unknown = await res.json();
		if (!Array.isArray(data) || !data.every((item) => typeof item === "object" && item !== null && !Array.isArray(item))) {
			throw new Error(`Ugyldig GitHub-svar ved listing av ${ressurs} (side ${side}).`);
		}
		const sideData = data as Array<Record<string, unknown>>;
		alle.push(...sideData);
		if (sideData.length < 100) break;
		side += 1;
	}
	return alle;
}

async function hentMedlemsprofil(deps: KodearkivDeps, login: string): Promise<TeamMemberInfo> {
	const res = await fetch(`${deps.githubApiUrl}/users/${encodeURIComponent(login)}`, {
		headers: githubHeaders(deps),
	});
	if (!res.ok) {
		throw new Error(`GitHub-API ${res.status} ved henting av profil for ${login}: ${await res.text()}`);
	}
	const profil: unknown = await res.json();
	if (typeof profil !== "object" || profil === null || Array.isArray(profil)) {
		throw new Error(`Ugyldig GitHub-profil for ${login}.`);
	}
	const felter = profil as Record<string, unknown>;
	const tekst = (verdi: unknown): string | null =>
		typeof verdi === "string" && verdi.trim().length > 0 ? verdi.trim() : null;
	return {
		login,
		navn: tekst(felter["name"]),
		beskrivelse: tekst(felter["bio"]),
	};
}

/**
 * List alle aktive (ikke-arkiverte) repo i organisasjonen, sidevis.
 * GET /orgs/{org}/repos?per_page=100
 */
export async function listActiveRepos(deps: KodearkivDeps): Promise<RepoInfo[]> {
	const org = encodeURIComponent(deps.org);
	const repos = await listGithubPages(deps, `/orgs/${org}/repos`, "repo");
	return repos
		.filter((repo) => repo["archived"] !== true)
		.map((repo) => ({
			navn: String(repo["name"] ?? ""),
			beskrivelse: String(repo["description"] ?? ""),
			språk: (repo["language"] as string | null) ?? null,
			defaultBranch: String(repo["default_branch"] ?? "main"),
			url: String(repo["clone_url"] ?? ""),
		}));
}

/** List alle team og synlege medlemmer i organisasjonen, med sidevis listing. */
export async function listOrgTeams(deps: KodearkivDeps): Promise<TeamInfo[]> {
	const org = encodeURIComponent(deps.org);
	const teamRows = await listGithubPages(deps, `/orgs/${org}/teams`, "team");
	const teams: TeamInfo[] = [];
	const profiler = new Map<string, TeamMemberInfo>();

	for (const team of teamRows) {
		const slug = typeof team["slug"] === "string" ? team["slug"] : "";
		if (!slug) {
			throw new Error("Ugyldig GitHub-team uten slug.");
		}
		const memberRows = await listGithubPages(
			deps,
			`/orgs/${org}/teams/${encodeURIComponent(slug)}/members`,
			`medlemmer for team ${slug}`,
		);
		const medlemmer: TeamMemberInfo[] = [];
		for (const member of memberRows) {
			const login = member["login"];
			if (typeof login !== "string" || login.length === 0) {
				throw new Error(`Ugyldig GitHub-medlem i team ${slug}: mangler login.`);
			}
			let profil = profiler.get(login);
			if (!profil) {
				profil = await hentMedlemsprofil(deps, login);
				profiler.set(login, profil);
			}
			medlemmer.push(profil);
		}
		teams.push({
			navn: String(team["name"] ?? slug),
			slug,
			beskrivelse: String(team["description"] ?? ""),
			medlemmer,
		});
	}
	return teams;
}

/** clone_url med token innsprøytet (bare når token er oppgitt; elles står proxyen for auth). */
function cloneUrlMedToken(url: string, token: string): string {
	try {
		const u = new URL(url);
		u.username = "x-access-token";
		u.password = token;
		return u.toString();
	} catch {
		return url;
	}
}

const hemmeligFraser = (s: string, token: string | undefined) =>
	token ? s.split(token).join("***") : s;

async function syncEttRepo(deps: KodearkivDeps, repo: RepoInfo): Promise<"klonet" | "oppdatert"> {
	const mappe = join(deps.kodebaseDir, repo.navn);
	// Uten token innsprøyter sbx-proxyen auth mot github.com — vi brukar rein URL.
	const authUrl = deps.token ? cloneUrlMedToken(repo.url, deps.token) : repo.url;

	if (!existsSync(join(mappe, ".git"))) {
		deps.logger.log("sync", { handling: "clone", repo: repo.navn });
		if (!deps.dryRun) {
			await deps.kjør("git", ["clone", "--branch", repo.defaultBranch, authUrl, mappe]);
		}
		return "klonet";
	}

	deps.logger.log("sync", { handling: "pull", repo: repo.navn });
	if (!deps.dryRun) {
		if (deps.token) {
			// Fjern token fra remote-URL etter clone slik at den ikke ligger i .git/config.
			await deps.kjør("git", ["remote", "set-url", "origin", repo.url], { cwd: mappe }).catch(() =>
				deps.kjør("git", ["remote", "add", "origin", repo.url], { cwd: mappe }),
			);
		}
		await deps.kjør("git", ["fetch", "origin"], { cwd: mappe });
		await deps.kjør("git", ["reset", "--hard", `origin/${repo.defaultBranch}`], { cwd: mappe });
	}
	return "oppdatert";
}

/** Generer REPOER.md — maskin-/modelllesbar katalog (navn, beskrivelse, språk). */
export function buildREPOERmd(repos: RepoInfo[]): string {
	const linjer: string[] = [
		"# REPOER.md — katalog over organisasjonens kodebase",
		"",
		`Disse repoene er synket til kodebasen. Indekset dekker ALLE repoene nedenfor.`,
		`Antall aktive repo: ${repos.length}`,
		"",
		"| Repo | Beskrivelse | Primærspråk |",
		"| --- | --- | --- |",
	];
	for (const r of [...repos].sort((a, b) => a.navn.localeCompare(b.navn))) {
		const beskrivelse = (r.beskrivelse || "—").replace(/\|/g, "\\|").replace(/\n/g, " ");
		linjer.push(`| ${r.navn} | ${beskrivelse} | ${r.språk ?? "—"} |`);
	}
	linjer.push("");
	return linjer.join("\n");
}

function inlineCode(value: string): string {
	return `\`${value.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\s+/g, " ").trim()}\``;
}

/** Generer TEAMER.md med team, medlemsnavn, GitHub-logins og bio. */
export function buildTEAMERmd(teams: TeamInfo[]): string {
	const sorterte = [...teams].sort((a, b) => a.navn.localeCompare(b.navn));
	const linjer = [
		"# TEAMER.md — organisasjonsteam og medlemmer",
		"",
		`Antall team: ${sorterte.length}`,
		"",
	];
	for (const team of sorterte) {
		const medlemmer = [...team.medlemmer].sort((a, b) => a.login.localeCompare(b.login));
		linjer.push(`## ${inlineCode(team.navn)} (${inlineCode(team.slug)})`, "");
		if (team.beskrivelse.trim()) {
			linjer.push(`Beskrivelse: ${inlineCode(team.beskrivelse)}`, "");
		}
		linjer.push(`Medlemmer (${medlemmer.length}):`);
		if (medlemmer.length === 0) {
			linjer.push("- Ingen synlige medlemmer.");
		} else {
			linjer.push(...medlemmer.map((medlem) => {
				const detaljer = [
					medlem.navn ? `Fullt navn: ${inlineCode(medlem.navn)}` : "",
					medlem.beskrivelse ? `Bio: ${inlineCode(medlem.beskrivelse)}` : "",
				].filter(Boolean).join(" · ");
				return `- ${inlineCode(`@${medlem.login}`)}${detaljer ? ` — ${detaljer}` : ""}`;
			}));
		}
		linjer.push("");
	}
	return linjer.join("\n");
}

/**
 * Full synk-syklus:
 * 1. List aktive repo, team og medlemmer
 * 2. clone/pull hvert repo
 * 3. Slett mapper for repo som ikke lenger er aktive (arkivert)
 * 4. codegraph init (første gang) / codegraph sync i /kodebase — ETT felles indeks
 * 5. Skriv REPOER.md og TEAMER.md
 */
export async function kjørSynk(deps: KodearkivDeps): Promise<SyncResultat> {
	const start = Date.now();
	deps.logger.log("sync", { handling: "start", org: deps.org });

	// Dry-run: ingen ekstern I/O — verifiser bare tråden offline.
	const [aktive, teams] = deps.dryRun
		? [[] as RepoInfo[], [] as TeamInfo[]]
		: await Promise.all([listActiveRepos(deps), listOrgTeams(deps)]);

	// Valider at alle repo-navn er trygge mapenavn (ingen ../ m.m.).
	for (const r of aktive) {
		if (!/^[A-Za-z0-9._-]+$/.test(r.navn) || r.navn.startsWith("-") || r.navn === "." || r.navn === "..") {
			throw new Error(`Ugyldig repo-navn fra GitHub-listing: ${JSON.stringify(r.navn)}`);
		}
	}

	const resultat: SyncResultat = { aktive, teams, klonet: [], oppdatert: [], fjernet: [], indeksSyncet: false };

	for (const repo of aktive) {
		try {
			const handling = await syncEttRepo(deps, repo);
			if (handling === "klonet") resultat.klonet.push(repo.navn);
			else resultat.oppdatert.push(repo.navn);
		} catch (e) {
			const melding = e instanceof Error ? hemmeligFraser(e.message, deps.token) : String(e);
			deps.logger.log("sync_feil", { repo: repo.navn, feil: melding });
			//ett repo som feiler skal ikke stoppe resten av synket.
		}
	}

	// Fjern repoer som er arkivert eller slettet (finnes som mappe, men ikke i listen).
	if (!deps.dryRun) {
		const { readdirSync } = await import("node:fs");
		let eksisterende: string[] = [];
		try {
			eksisterende = readdirSync(deps.kodebaseDir, { withFileTypes: true })
				.filter((d) => d.isDirectory() && d.name !== ".codegraph")
				.map((d) => d.name);
		} catch {
			// mappen finnes kanskje ikke ennå
		}
		const aktiveNavn = new Set(aktive.map((r) => r.navn));
		for (const navn of eksisterende) {
			if (!aktiveNavn.has(navn)) {
				deps.logger.log("sync", { handling: "fjern_arkivert", repo: navn });
				await deps.kjør("rm", ["-rf", join(deps.kodebaseDir, navn)]);
				resultat.fjernet.push(navn);
			}
		}
	}

	// Étt felles indeks i /kodebase (kap. 3.2): init første gang, sync ellers.
	if (!deps.dryRun) {
		const kodebaseMappe = join(deps.kodebaseDir, ".codegraph");
		if (!existsSync(kodebaseMappe)) {
			deps.logger.log("sync", { handling: "codegraph_init", mappe: deps.kodebaseDir });
			await deps.kjør("codegraph", ["init"], { cwd: deps.kodebaseDir });
		}
		deps.logger.log("sync", { handling: "codegraph_sync", mappe: deps.kodebaseDir });
		await deps.kjør("codegraph", ["sync"], { cwd: deps.kodebaseDir });
		resultat.indeksSyncet = true;
	}

	// Katalogene genereres alltid (også i dry-run, men ikke på disk i dry-run).
	const katalog = buildREPOERmd(aktive);
	const teamKatalog = buildTEAMERmd(teams);
	if (!deps.dryRun) {
		const { writeFile } = await import("node:fs/promises");
		await writeFile(join(deps.kodebaseDir, "REPOER.md"), katalog, "utf8");
		await writeFile(join(deps.kodebaseDir, "TEAMER.md"), teamKatalog, "utf8");
	}

	deps.logger.log("sync", {
		handling: "ferdig",
		teams: teams.length,
		klonet: resultat.klonet.length,
		oppdatert: resultat.oppdatert.length,
		fjernet: resultat.fjernet.length,
		indeks: resultat.indeksSyncet,
		varighet_ms: Date.now() - start,
	});
	return resultat;
}

export { standardKjør };
