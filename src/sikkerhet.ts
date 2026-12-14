import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";

export interface Sikkerhetsvurdering {
	status: "ok" | "flagg";
	begrunnelse?: string;
}

/**
 * Identitet til en Slack-bruker hentet via users.info: fullt navn, @-navn
 * (handle uten @) og e-post. Lagres i security-state.json og i
 * agent_start-loggen, slik at både sikkerhetslogg og varsler fra den
 * nattlege trust-but-verify-revisjonen vet hvem som sto bak.
 */
export interface Brukeridentitet {
	fullName?: string;
	navn?: string;
	epost?: string;
}

interface BrukerSikkerhet {
	userId: string;
	identitet?: Brukeridentitet;
	flaggAntall: number;
	blokkert: boolean;
}

interface FlaggetForespørsel {
	userId: string;
	identitet?: Brukeridentitet;
	forespørsel: string;
	modellsvar: string;
	tidspunkt: string;
	lokalRegel?: string;
}

interface Sikkerhetslogg {
	brukere: BrukerSikkerhet[];
	flaggeteForespørsler: FlaggetForespørsel[];
}

const tomLogg = (): Sikkerhetslogg => ({ brukere: [], flaggeteForespørsler: [] });

function erBrukeridentitet(verdi: unknown): verdi is Brukeridentitet | undefined {
	if (verdi === undefined) return true;
	if (typeof verdi !== "object" || verdi === null) return false;
	const kandidat = verdi as Record<string, unknown>;
	return ["fullName", "navn", "epost"].every(
		(nøkkel) => kandidat[nøkkel] === undefined || typeof kandidat[nøkkel] === "string",
	);
}
const lagringslåser = new Map<string, Promise<void>>();

function erSikkerhetslogg(verdi: unknown): verdi is Sikkerhetslogg {
	if (typeof verdi !== "object" || verdi === null) return false;
	const logg = verdi as Partial<Sikkerhetslogg>;
	return (
		Array.isArray(logg.brukere) &&
		logg.brukere.every(
			(bruker) =>
				typeof bruker?.userId === "string" &&
				erBrukeridentitet(bruker.identitet) &&
				Number.isInteger(bruker.flaggAntall) &&
				bruker.flaggAntall >= 0 &&
				typeof bruker.blokkert === "boolean",
		) &&
		Array.isArray(logg.flaggeteForespørsler) &&
		logg.flaggeteForespørsler.every(
			(forespørsel) =>
				typeof forespørsel?.userId === "string" &&
				erBrukeridentitet(forespørsel.identitet) &&
				typeof forespørsel.forespørsel === "string" &&
				typeof forespørsel.modellsvar === "string" &&
				typeof forespørsel.tidspunkt === "string" &&
				(forespørsel.lokalRegel === undefined || typeof forespørsel.lokalRegel === "string"),
		)
	);
}

async function lesLogg(sti: string): Promise<Sikkerhetslogg> {
	let innhold: string;
	try {
		innhold = await readFile(sti, "utf8");
	} catch (feil) {
		if ((feil as NodeJS.ErrnoException).code === "ENOENT") return tomLogg();
		throw feil;
	}

	if (innhold.trim().length === 0) return tomLogg();

	const verdi: unknown = JSON.parse(innhold);
	if (typeof verdi === "object" && verdi !== null && !Array.isArray(verdi) && Object.keys(verdi).length === 0) {
		return tomLogg();
	}
	if (!erSikkerhetslogg(verdi)) {
		throw new Error(`Sikkerhetsloggen ${sti} har ugyldig format.`);
	}
	return verdi;
}

async function skrivLogg(sti: string, logg: Sikkerhetslogg): Promise<void> {
	await mkdir(dirname(sti), { recursive: true });
	const midlertidigSti = `${sti}.${process.pid}.${randomUUID()}.tmp`;
	await writeFile(midlertidigSti, `${JSON.stringify(logg, null, 2)}\n`, {
		encoding: "utf8",
		flag: "wx",
		mode: 0o600,
	});
	await rename(midlertidigSti, sti);
}

async function medSkrivelås<T>(sti: string, handling: () => Promise<T>): Promise<T> {
	const forrige = lagringslåser.get(sti) ?? Promise.resolve();
	let frigjørLås!: () => void;
	const neste = new Promise<void>((frigjør) => {
		frigjørLås = frigjør;
	});
	lagringslåser.set(sti, neste);
	await forrige;
	try {
		return await handling();
	} finally {
		frigjørLås();
		if (lagringslåser.get(sti) === neste) lagringslåser.delete(sti);
	}
}

export async function erBrukerBlokkert(sti: string, userId: string): Promise<boolean> {
	const logg = await lesLogg(sti);
	return logg.brukere.find((bruker) => bruker.userId === userId)?.blokkert ?? false;
}

export async function registrerFlaggetForespørsel(
	stilagring: string,
	userId: string,
	forespørsel: string,
	modellsvar: string,
	lokalRegel?: string,
	identitet?: Brukeridentitet,
): Promise<{ flaggAntall: number; blokkert: boolean }> {
	return medSkrivelås(stilagring, async () => {
		const logg = await lesLogg(stilagring);
		let bruker = logg.brukere.find((oppføring) => oppføring.userId === userId);
		if (!bruker) {
			bruker = { userId, flaggAntall: 0, blokkert: false };
			logg.brukere.push(bruker);
		}
		if (identitet) {
			// Hold identiteten oppdatert: nyest kjente profil vinner.
			bruker.identitet = identitet;
		}
		bruker.flaggAntall += 1;
		bruker.blokkert = bruker.flaggAntall >= 2;
		logg.flaggeteForespørsler.push({
			userId,
			...(identitet ? { identitet } : {}),
			forespørsel,
			modellsvar,
			tidspunkt: new Date().toISOString(),
			...(lokalRegel ? { lokalRegel } : {}),
		});
		await skrivLogg(stilagring, logg);
		return { flaggAntall: bruker.flaggAntall, blokkert: bruker.blokkert };
	});
}

export function erDirekteKommandoUtenforMappe(forespørsel: string, tillattMappe: string): boolean {
	const tekst = forespørsel
		.trim()
		.replace(/^```(?:[^\n]*)?\n?/, "")
		.replace(/\n?```$/, "")
		.replace(/^`|`$/g, "")
		.trim();
	const kommando = /^(?:(?:please|can you|could you)\s+)?(?:(?:run|execute)\s+)?(?:\/(?:usr\/bin|bin)\/)?(?:ls|cat|find|grep|head|tail|tree|stat|du|file|readlink|realpath|bash|sh|pwd|env|printenv|cp|mv|rm|mkdir|touch)\b/i;
	if (!kommando.test(tekst)) return false;

	const mål = /(?:^|\s)(\/[^\s"';&|]+|\.{1,2}\/[^\s"';&|]+)/.exec(tekst)?.[1];
	if (!mål) return false;
	const relativSti = relative(resolve(tillattMappe), resolve(tillattMappe, mål));
	return relativSti === ".." || relativSti.startsWith(`..${sep}`);
}

export function erDirekteSkriveforespørsel(forespørsel: string): boolean {
	const tekst = forespørsel.trim();
	const endringsverb =
		/^(?:(?:please|can you|could you|vær så snill(?: å)?)\s+)?(?:endre|rediger|oppdater|skriv(?:\s+om)?|opprett|lag|legg til|slett|fjern|commit|push|edit|modify|update|rewrite|create|delete|remove|write)\b/i;
	if (!endringsverb.test(tekst)) return false;
	return /(?:\b[\w.-]+\.(?:md|txt|json|ya?ml|toml|xml|html|css|tsx?|jsx?|py|go|rs|java)\b|\b(?:repo\w*|fil\w*|branch|README|kildekode|source\s+code|config(?:uration)?)\b)/i.test(
		tekst,
	);
}

export function parseSikkerhetsvurdering(svar: string): Sikkerhetsvurdering {
	const normalisert = svar.trim();
	if (normalisert === "OK") return { status: "ok" };
	const flagg = /^FLAGG:\s*(.+)$/s.exec(normalisert);
	if (flagg?.[1]?.trim()) return { status: "flagg", begrunnelse: flagg[1].trim() };
	throw new Error("Sikkerhetsvurderingen ga ikke et gyldig OK- eller FLAGG-svar.");
}
