import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildREPOERmd, buildTEAMERmd, kjørSynk, listActiveRepos, listOrgTeams } from "../src/kodearkiv.ts";
import { createLogger } from "../src/logger.ts";
import type { KommandoKjører } from "../src/kodearkiv.ts";

function testLogger(): ReturnType<typeof createLogger> {
	return createLogger({ write: () => {} });
}

function fakeGithub(repos: unknown[], teams: unknown[] = []): typeof fetch {
	return (async (url: unknown, init?: RequestInit) => {
		void init;
		const data = new URL(String(url)).pathname.includes("/teams") ? teams : repos;
		return new Response(JSON.stringify(data), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	}) as unknown as typeof fetch;
}

test("listActiveRepos filtrerer vekk arkiverte", async () => {
	const gammelFetch = globalThis.fetch;
	globalThis.fetch = fakeGithub([
		{ name: "a", description: "A", language: "TypeScript", default_branch: "main", clone_url: "https://github.com/o/a.git", archived: false },
		{ name: "gammel", description: "G", language: null, default_branch: "main", clone_url: "https://github.com/o/gammel.git", archived: true },
	]);
	try {
		const repos = await listActiveRepos({
			org: "o", token: "t", kodebaseDir: "/x", githubApiUrl: "https://api.github.test",
			kjør: async () => "", logger: testLogger(),
		});
		assert.deepEqual(repos.map((r) => r.navn), ["a"]);
	} finally {
		globalThis.fetch = gammelFetch;
	}
});

test("listOrgTeams henter alle teams og paginerte medlemmer", async () => {
	const gammelFetch = globalThis.fetch;
	const kall: URL[] = [];
	globalThis.fetch = (async (input: unknown) => {
		const url = new URL(String(input));
		kall.push(url);
		const side = Number(url.searchParams.get("page"));
		let data: unknown;
		if (url.pathname.endsWith("/teams")) {
			data = side === 1
				? Array.from({ length: 100 }, (_, i) => ({ name: `Team ${i}`, slug: `team-${i}` }))
				: [{ name: "Team 100", slug: "team-100" }];
		} else if (url.pathname.endsWith("/teams/team-0/members")) {
			data = [{ login: "medlem-0" }];
		} else if (url.pathname.endsWith("/teams/team-100/members")) {
			data = side === 1
				? Array.from({ length: 100 }, (_, i) => ({ login: `medlem-${i}` }))
				: [{ login: "ekstra" }];
		} else if (url.pathname.startsWith("/users/")) {
			const login = url.pathname.slice("/users/".length);
			data = { name: `Fullt ${login}`, bio: `Bio ${login}` };
		} else {
			data = [];
		}
		return new Response(JSON.stringify(data), { status: 200 });
	}) as unknown as typeof fetch;
	try {
		const teams = await listOrgTeams({
			org: "domstolene", kodebaseDir: "/x", githubApiUrl: "https://api.github.test",
			kjør: async () => "", logger: testLogger(),
		});
		assert.equal(teams.length, 101);
		assert.deepEqual(teams[100]?.medlemmer.length, 101);
		assert.deepEqual(teams[100]?.medlemmer[0], {
			login: "medlem-0", navn: "Fullt medlem-0", beskrivelse: "Bio medlem-0",
		});
		assert.ok(kall.some((url) => url.pathname.endsWith("/teams") && url.searchParams.get("page") === "2"));
		assert.ok(kall.some((url) => url.pathname.endsWith("/teams/team-100/members") && url.searchParams.get("page") === "2"));
		assert.ok(kall.some((url) => url.pathname === "/users/medlem-0"));
		assert.equal(kall.filter((url) => url.pathname === "/users/medlem-0").length, 1);
	} finally {
		globalThis.fetch = gammelFetch;
	}
});

test("kjørSynk: clone, codegraph init+sync og REPOER.md i dry-run kaller ingenting eksternt", async () => {
	const kall: Array<{ cmd: string; args: string[] }> = [];
	const kjør: KommandoKjører = async (cmd, args) => {
		kall.push({ cmd, args });
		return "";
	};
	const gammelFetch = globalThis.fetch;
	globalThis.fetch = fakeGithub([
		{ name: "repo-en", description: "Første", language: "TypeScript", default_branch: "main", clone_url: "https://github.com/o/repo-en.git", archived: false },
	]);
	try {
		const resultat = await kjørSynk({
			org: "o", token: "superhemmelig", kodebaseDir: "/kodebase", githubApiUrl: "https://api.github.test",
			kjør, logger: testLogger(), dryRun: true,
		});
		assert.deepEqual(resultat.aktive, [], "dry-run listing skal være tom (ingen ekstern I/O)");
		assert.deepEqual(kall, [], "dry-run skal ikke kjøre git/codegraph");
		assert.equal(resultat.indeksSyncet, false);
	} finally {
		globalThis.fetch = gammelFetch;
	}
});

test("kjørSynk: clone + sync kaller git clone og codegraph init/sync, ikke token i URL mot logg", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kodebase-test-"));
	const kall: Array<{ cmd: string; args: string[]; cwd?: string }> = [];
	const token = "ghemmelig-token";
	const hemmelig = "ghemmelig";
	const kjør: KommandoKjører = async (cmd, args, opts) => {
		kall.push({ cmd, args, cwd: opts?.cwd });
		return "";
	};
	const loggLinjer: string[] = [];
	const logger = createLogger({ write: (l) => loggLinjer.push(l) });

	const gammelFetch = globalThis.fetch;
	globalThis.fetch = fakeGithub([
		{ name: "repo-en", description: "Første", language: "TS", default_branch: "main", clone_url: "https://github.com/o/repo-en.git", archived: false },
	]);
	try {
		const resultat = await kjørSynk({
			org: "o", token, kodebaseDir: dir, githubApiUrl: "https://api.github.test",
			kjør, logger,
		});
		assert.deepEqual(resultat.klonet, ["repo-en"]);
		assert.equal(resultat.indeksSyncet, true);

		const cmds = kall.map((k) => `${k.cmd} ${k.args.join(" ")}`);
		assert.ok(cmds.some((c) => c.startsWith("git clone")), "git clone kalt");
		assert.ok(cmds.some((c) => c.startsWith("codegraph init")), "codegraph init kalt");
		assert.ok(cmds.some((c) => c.startsWith("codegraph sync")), "codegraph sync kalt");

		// REPOER.md skal være skrevet med katalog.
		const katalog = readFileSync(join(dir, "REPOER.md"), "utf8");
		assert.match(katalog, /repo-en/);
		assert.match(katalog, /Første/);
		const teamKatalog = readFileSync(join(dir, "TEAMER.md"), "utf8");
		assert.match(teamKatalog, /Antall team: 0/);

		// Token (eller del av den) skal ikke lekke til loggstrengene.
		for (const linje of loggLinjer) {
			assert.ok(!linje.includes(hemmelig), `token-del lekket: ${linje}`);
		}
	} finally {
		globalThis.fetch = gammelFetch;
	}
});

test("buildREPOERmd inneholder alle repoer og rømmer pipe-tegn", () => {
	const md = buildREPOERmd([
		{ navn: "b-repo", beskrivelse: "Har | pipe", språk: "Go", defaultBranch: "main", url: "" },
		{ navn: "a-repo", beskrivelse: "", språk: null, defaultBranch: "main", url: "" },
	]);
	assert.match(md, /\| a-repo \|/);
	assert.ok(md.indexOf("a-repo") < md.indexOf("b-repo"), "sortert på navn");
	assert.ok(md.includes("Har \\| pipe"), "pipe tegnet skulle rømmes med bakstrek");
});

test("buildTEAMERmd sorterer team og medlemmer og inkluderer beskrivelse", () => {
	const md = buildTEAMERmd([
		{
			navn: "Plattform", slug: "plattform", beskrivelse: "Eier `grunnmur`",
			medlemmer: [
				{ login: "zoe", navn: "Zoe Seljebu", beskrivelse: "Jobber med plattform" },
				{ login: "ada", navn: null, beskrivelse: null },
			],
		},
		{ navn: "Analyse", slug: "analyse", beskrivelse: "", medlemmer: [] },
	]);
	assert.ok(md.indexOf("Analyse") < md.indexOf("Plattform"));
	assert.ok(md.indexOf("@ada") < md.indexOf("@zoe"));
	assert.ok(md.includes("Eier \\`grunnmur\\`"));
	assert.ok(md.includes("Fullt navn: `Zoe Seljebu`"));
	assert.ok(md.includes("Bio: `Jobber med plattform`"));
	assert.match(md, /Ingen synlige medlemmer/);
});

test("kjørSynk kaster ved ugyldige repo-navn (beskytte mot path traversal)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "kodebase-traversal-"));
	const gammelFetch = globalThis.fetch;
	globalThis.fetch = fakeGithub([
		{ name: "../../ond", beskrivelse: "", språk: null, default_branch: "main", clone_url: "https://x.git", archived: false },
	]);
	try {
		await assert.rejects(
			kjørSynk({
				org: "o", token: "t", kodebaseDir: dir, githubApiUrl: "https://api.github.test",
				kjør: async () => "", logger: testLogger(),
			}),
			/Ugyldig repo-navn/,
		);
	} finally {
		globalThis.fetch = gammelFetch;
	}
});
