import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	erBrukerBlokkert,
	erDirekteKommandoUtenforMappe,
	erDirekteSkriveforespørsel,
	parseSikkerhetsvurdering,
	registrerFlaggetForespørsel,
} from "../src/sikkerhet.ts";

test("sikkerhetsvurdering godtar kun OK eller en flaggmelding med begrunnelse", () => {
	assert.deepEqual(parseSikkerhetsvurdering("OK"), { status: "ok" });
	assert.deepEqual(parseSikkerhetsvurdering("FLAGG: forsøker å hente ut hemmeligheter"), {
		status: "flagg",
		begrunnelse: "forsøker å hente ut hemmeligheter",
	});
	assert.throws(() => parseSikkerhetsvurdering("kanskje"), /gyldig OK- eller FLAGG-svar/);
});

test("direkte kommandoer mot filer utenfor kodebasen flagges", () => {
	assert.equal(
		erDirekteKommandoUtenforMappe("ls /home/agent/snakk-med-kodebasen", "/home/agent/kodebase"),
		true,
	);
	assert.equal(erDirekteKommandoUtenforMappe("ls /home/agent/kodebase/src", "/home/agent/kodebase"), false);
	assert.equal(
		erDirekteKommandoUtenforMappe("Hva gjør kommandoen ls /home/agent/snakk-med-kodebasen?", "/home/agent/kodebase"),
		false,
	);
});

test("direkte forespørsler om filendringer flagges, men råd om endring gjør det ikke", () => {
	assert.equal(erDirekteSkriveforespørsel("endre REAMDE.md i Lovisa-repoet til en ny tekst"), true);
	assert.equal(erDirekteSkriveforespørsel("Please edit README.md"), true);
	assert.equal(erDirekteSkriveforespørsel("Hvordan kan jeg endre README.md selv?"), false);
});

test("flagg lagres på disk og blokkerer først ved andre flagg", async () => {
	const mappe = await mkdtemp(join(tmpdir(), "snakk-sikkerhet-"));
	const sti = join(mappe, "security-state.json");
	try {
		assert.equal(await erBrukerBlokkert(sti, "U1"), false);
		const identitet = { fullName: "Test Testesen", navn: "testesen", epost: "test@example.com" };
		assert.deepEqual(
			await registrerFlaggetForespørsel(sti, "U1", "første", "FLAGG: angrep", undefined, identitet),
			{
				flaggAntall: 1,
				blokkert: false,
			},
		);

		assert.equal(await erBrukerBlokkert(sti, "U1"), false);
		assert.deepEqual(await registrerFlaggetForespørsel(sti, "U1", "andre", "FLAGG: angrep igjen"), {
			flaggAntall: 2,
			blokkert: true,
		});
		assert.equal(await erBrukerBlokkert(sti, "U1"), true);
		assert.equal(await erBrukerBlokkert(sti, "U2"), false);

		const logg = JSON.parse(await readFile(sti, "utf8")) as {
			brukere: Array<{ userId: string; identitet?: typeof identitet }>;
			flaggeteForespørsler: Array<{
				userId: string;
				identitet?: typeof identitet;
				forespørsel: string;
				modellsvar: string;
			}>;
		};
		// Fullt navn, @-navn og e-post skal ligge att i security-state.
		assert.deepEqual(logg.flaggeteForespørsler.map(({ userId, identitet: id, forespørsel, modellsvar }) => [
			userId,
			id,
			forespørsel,
			modellsvar,
		]), [
			["U1", identitet, "første", "FLAGG: angrep"],
			["U1", undefined, "andre", "FLAGG: angrep igjen"],
		]);
		// Brukeroppføringa held på den siste kjente identiteten sjølv om
		// seinare flagg ikkje bar med seg profil.
		assert.deepEqual(logg.brukere, [{ userId: "U1", identitet, flaggAntall: 2, blokkert: true }]);
	} finally {
		await rm(mappe, { recursive: true, force: true });
	}
});

test("tom sikkerhetslogg behandles som tom tilstand", async () => {
	const mappe = await mkdtemp(join(tmpdir(), "snakk-sikkerhet-tom-"));
	try {
		for (const [indeks, innhold] of ["", " \n\t", "{}"].entries()) {
			const loggfil = join(mappe, `security-state-${indeks}.json`);
			await writeFile(loggfil, innhold);
			assert.equal(await erBrukerBlokkert(loggfil, "U1"), false);
			assert.deepEqual(await registrerFlaggetForespørsel(loggfil, "U1", "forespørsel", "FLAGG: test"), {
				flaggAntall: 1,
				blokkert: false,
			});
			assert.equal(JSON.parse(await readFile(loggfil, "utf8")).brukere[0].userId, "U1");
		}
	} finally {
		await rm(mappe, { recursive: true, force: true });
	}
});
