/**
 * Slack-listener (kap. 2 / M2): Socket Mode, app_mention/message.im,
 * ⌛/👀-reaksjoner, trådsvar og /synk-kommando.
 *
 * Bolt uses @slack/bolt. All I/O goes through injected deps so the
 * queue/reaction/posting logic can be unit-tested without Slack.
 */

import type { Logger } from "./logger.js";
import { framdriftTekst, TEKST_PROSESSERER, type Framdriftshendelse } from "./framdrift.js";
import { lagKo, type Ko } from "./ko.js";
import type { Brukeridentitet } from "./sikkerhet.js";
import { splitForSlack } from "./split.js";
import { lagSlackAgent, lagSlackRequestInterceptor } from "./proxy.js";
import { lagMarkdownSvarPayload } from "./slack-format.js";
import { lagSporsmaalMedTradshistorikk, parseSporsmaal, type SlackTradsmelding } from "./slack-context.js";
import { svarFeilmelding } from "./slack-feil.js";

export const EMOJI_VENTER = "hourglass_flowing_sand"; // ⌛
export const EMOJI_ARBEIDER = "eyes"; // 👀

export interface SlackDeps {
	botToken: string;
	appToken: string;
	signingSecret: string;
	logger: Logger;
	/** Still ett spørsmål mot agenten (qwen4-35b); onProgress gir framdrift undervegs. */
	stillSporsmaal: (
		sporsmaal: string,
		userId: string,
		onProgress?: (hendelse: Framdriftshendelse) => void,
		brukerForespørsel?: string,
		hentIdentitet?: (userId: string) => Promise<Brukeridentitet | undefined>,
	) => Promise<{ status: "ok" | "advarsel" | "blokkert"; svar: string }>;
	/** Sjekk blokkering før en forespørsel legges i kø. */
	erBrukerBlokkert: (userId: string) => Promise<boolean>;
	/** Kjør kodearkiv-synk (/synk). */
	kjørSynk: () => Promise<unknown>;
	/** Blokkerer til LLM-serveren er ledig (GET /slots, is_processing). */
	ventPåLedigSlot?: () => Promise<void>;
}

export interface SlackClient {
	postMelding(args: { channel: string; thread_ts?: string; text: string }): Promise<void>;
	postMarkdownMelding(args: { channel: string; thread_ts?: string; markdown: string }): Promise<void>;
	postKøMelding(args: { channel: string; thread_ts?: string; text: string }): Promise<string>;
	oppdaterMelding(args: { channel: string; timestamp: string; text: string }): Promise<void>;
	leggTilReaksjon(args: { channel: string; timestamp: string; name: string }): Promise<void>;
	fjernReaksjon(args: { channel: string; timestamp: string; name: string }): Promise<void>;
}

/** Bolt-adapter: mapper SlackClient-metodene til chat.postMessage + reactions. */
export async function startSlack(deps: SlackDeps): Promise<void> {
	const { App } = await import("@slack/bolt");

	// @slack/web-api set proxy: false internt, så vi må gi WebClient ein
	// eksplisitt proxy-agent elles når proxyen skal bytte plasshaldarar.
	// Socket Mode-opprettinga av apps.connections.open går gjennom ein eigen
	// WebClient som berre får agent via installerOptions.clientOptions —
	// difor må agenten setterast i begge-stadene.
	// Bolt legg òg med token i request-bodyen; plasshaldarane må fjernast frå
	// bodyen sidan proxyen berre byter dei i Authorization-headeren.
	const agent = lagSlackAgent();
	const plasshaldarar = [deps.botToken, deps.appToken].filter((v) => v.startsWith("sbx-cs-"));
	const requestInterceptor = lagSlackRequestInterceptor(plasshaldarar);
	const app = new App({
		token: deps.botToken,
		appToken: deps.appToken,
		signingSecret: deps.signingSecret,
		socketMode: true,
		clientOptions: { agent, requestInterceptor },
		installerOptions: { clientOptions: { agent, requestInterceptor } },
	});
	// Fullt navn, @-navn (handle) og e-post via users.info — caches per
	// bruker slik at sikkerhetslogg og trust-but-verify-varsel kan identifisere
	// personen bak ein interaksjon. users.info krev users:read-scope.
	const identitetsCache = new Map<string, Brukeridentitet>();
	const hentIdentitet = async (userId: string): Promise<Brukeridentitet | undefined> => {
		const cached = identitetsCache.get(userId);
		if (cached) return cached;
		try {
			const response = await app.client.users.info({ user: userId });
			const user = response.user;
			const identitet: Brukeridentitet = {
				fullName: user?.real_name?.trim() || undefined,
				navn: user?.name?.trim() || undefined,
				epost: user?.profile?.email?.trim() || undefined,
			};
			if (identitet.fullName || identitet.navn || identitet.epost) {
				identitetsCache.set(userId, identitet);
			}
			return identitet.fullName || identitet.navn || identitet.epost ? identitet : undefined;
		} catch (error) {
			deps.logger.log("error", {
				handling: "user_info",
				user: userId,
				feil: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
	};

	// Grind: sjekk GET /slots før kvar agent-forespørsel, slik at vi ikkje
	// legg oss oppå andre klientar som deler same server. /synk hoppar over.
	const ko: Ko = lagKo(deps.ventPåLedigSlot);

	const client: SlackClient = {
		async postMelding(args) {
			await app.client.chat.postMessage(args as never);
		},
		async postMarkdownMelding(args) {
			await app.client.chat.postMessage({
				channel: args.channel,
				thread_ts: args.thread_ts,
				...lagMarkdownSvarPayload(args.markdown),
			});
		},
		async postKøMelding(args) {
			const response = await app.client.chat.postMessage(args as never);
			if (!response.ts) throw new Error("Slack returnerte ikke tidsstempel for kømeldingen");
			return response.ts;
		},
		async oppdaterMelding(args) {
			await app.client.chat.update({ channel: args.channel, ts: args.timestamp, text: args.text });
		},
		async leggTilReaksjon(args) {
			// Reaksjoner er pynt: manglende scopes eller fjernede reaksjoner
			// skal aldri stoppe selve spørringshåndteringen.
			try {
				await app.client.reactions.add(args);
			} catch (e) {
				deps.logger.log("slack_reaksjon_feil", { name: args.name, feil: e instanceof Error ? e.message : String(e) });
			}
		},
		async fjernReaksjon(args) {
			try {
				await app.client.reactions.remove(args);
			} catch {
				// Reaksjonen kan mangle — ikke feil.
			}
		},
	};

	async function svarITrad(
		channel: string,
		threadTs: string | undefined,
		tekst: string,
		brukMarkdown = false,
	): Promise<void> {
		for (const del of splitForSlack(tekst)) {
			if (brukMarkdown) {
				await client.postMarkdownMelding({ channel, thread_ts: threadTs, markdown: del });
			} else {
				await client.postMelding({ channel, thread_ts: threadTs, text: del });
			}
			deps.logger.log("slack_post", { channel, thread_ts: threadTs, tegn: del.length });
		}
	}

	async function hentTradshistorikk(channel: string, threadTs: string): Promise<SlackTradsmelding[]> {
		const meldinger: SlackTradsmelding[] = [];
		let cursor: string | undefined;
		do {
			try {
				const response = await app.client.conversations.replies({
					channel,
					ts: threadTs,
					limit: 1000,
					...(cursor ? { cursor } : {}),
				});
				for (const melding of response.messages ?? []) {
					meldinger.push({
						ts: melding.ts,
						text: melding.text,
						user: melding.user,
						bot_id: melding.bot_id,
					});
				}
				cursor = response.response_metadata?.next_cursor || undefined;
			} catch (e) {
				deps.logger.log("error", {
					handling: "thread_history",
					channel,
					thread_ts: threadTs,
					feil: e instanceof Error ? e.message : String(e),
				});
				throw e;
			}
		} while (cursor);
		return meldinger;
	}

	async function håndterSpørring(event: {
		channel: string;
		ts: string;
		thread_ts?: string;
		user?: string;
		text: string;
	}): Promise<void> {
		if (!event.user) throw new Error("Slack-hendelsen mangler bruker-ID.");
		if (await deps.erBrukerBlokkert(event.user)) {
			await svarITrad(event.channel, event.thread_ts ?? event.ts, "Du er blokkert. Ta kontakt med @Arve Seljebu for å låse deg opp igjen.");
			return;
		}

		const sporsmaal = parseSporsmaal(event.text);
		const type = event.channel.startsWith("D") ? "message_im" : "app_mention";
		const threadTs = event.thread_ts ?? event.ts;

		if (sporsmaal.length === 0) {
			deps.logger.log(type, { channel: event.channel, user: event.user, text: "(tom spørring)" });
			await svarITrad(event.channel, threadTs, "Jeg forstod ikke et spørsmål — skriv f.eks. `@snakk-med-kodebasen hva gjør repoX?`");
			return;
		}

		const threadHistory = event.thread_ts ? await hentTradshistorikk(event.channel, event.thread_ts) : [];
		const agentSporsmaal = lagSporsmaalMedTradshistorikk(sporsmaal, threadHistory, event.ts);

		deps.logger.log(type, { channel: event.channel, thread_ts: threadTs, user: event.user, text: sporsmaal });

		// Kø-position: ⌛ hvis noe allerede kjører/venter, ellers gå direkte i gang.
		const ventende = ko.antaVenter() + (ko.størrelse() > 0 ? 1 : 0);
		if (ventende > 0) {
			await client.leggTilReaksjon({ channel: event.channel, timestamp: event.ts, name: EMOJI_VENTER });
			deps.logger.log("ko", { channel: event.channel, kø: ko.størrelse() });
		}

		const erDm = event.channel.startsWith("D");
		const userId = event.user;

		let køMeldingTs: string | undefined;
		let køMeldingKlar: Promise<void> = Promise.resolve();
		let oppdateringer = Promise.resolve();
		const oppdaterKømelding = (posisjon: number): void => {
			const oppdatering = oppdateringer.then(async () => {
				const text = `Du er nummer ${posisjon} i køen`;
				if (køMeldingTs) {
					await client.oppdaterMelding({ channel: event.channel, timestamp: køMeldingTs, text });
				} else {
					køMeldingTs = 					await client.postKøMelding({
						channel: event.channel,
						thread_ts: threadTs,
						text,
					});
				}
			});
			const håndtertOppdatering = oppdatering.catch((e: unknown) => {
				deps.logger.log("error", {
					channel: event.channel,
					feil: e instanceof Error ? e.message : String(e),
				});
			});
			køMeldingKlar = håndtertOppdatering;
			oppdateringer = håndtertOppdatering;
		};

		// Same job message is updated from the safety check through completion.
		let jobbMeldingTs: string | undefined;
		let jobbSekvens = Promise.resolve();
		const jobbSteg = (steg: () => Promise<void>): void => {
			jobbSekvens = jobbSekvens.then(steg).catch((e: unknown) => {
				deps.logger.log("error", {
					channel: event.channel,
					feil: `jobb-melding: ${e instanceof Error ? e.message : String(e)}`,
				});
			});
		};
		const jobbOppdater = (tekst: string): void => {
			jobbSteg(async () => {
				if (jobbMeldingTs) {
					await client.oppdaterMelding({ channel: event.channel, timestamp: jobbMeldingTs, text: tekst });
				} else {
					jobbMeldingTs = await client.postKøMelding({ channel: event.channel, thread_ts: event.ts, text: tekst });
				}
			});
		};
		await ko.enqueue(async () => {
			if (await deps.erBrukerBlokkert(userId)) {
				await svarITrad(event.channel, threadTs, "Du er blokkert. Ta kontakt med @Arve Seljebu for å låse deg opp igjen.");
				return;
			}
			await køMeldingKlar;
			await client.fjernReaksjon({ channel: event.channel, timestamp: event.ts, name: EMOJI_VENTER });
			await client.leggTilReaksjon({ channel: event.channel, timestamp: event.ts, name: EMOJI_ARBEIDER });
			deps.logger.log("ko", { channel: event.channel, status: "starter" });

			if (erDm && køMeldingTs) {
				jobbMeldingTs = køMeldingTs;
				await client.oppdaterMelding({
					channel: event.channel,
					timestamp: køMeldingTs,
					text: "🥸 sikkerhetsvurderer forespørselen",
				});
			} else {
				jobbOppdater("🥸 sikkerhetsvurderer forespørselen");
			}

			const onFramdrift = (hendelse: Framdriftshendelse): void => {
				jobbOppdater(framdriftTekst(hendelse));
			};

			try {
				const { svar, status } = await deps.stillSporsmaal(
					agentSporsmaal,
					userId,
					onFramdrift,
					sporsmaal,
					hentIdentitet,
				);
				await svarITrad(event.channel, threadTs, svar, true);
				const statusTekst =
					status === "ok" ? "✅ Ferdig" : status === "advarsel" ? "⚠️ Forespørselen ble flagget" : "⛔ Bruker blokkert";
				jobbOppdater(statusTekst);
			} finally {
				await client.fjernReaksjon({ channel: event.channel, timestamp: event.ts, name: EMOJI_ARBEIDER });
				await jobbSekvens;
			}
		}, oppdaterKømelding);
	}

	async function håndterSpørringMedFeilsvar(event: {
		channel: string;
		ts: string;
		thread_ts?: string;
		user?: string;
		text: string;
	}): Promise<void> {
		try {
			await håndterSpørring(event);
		} catch (e) {
			deps.logger.log("error", {
				channel: event.channel,
				feil: e instanceof Error ? e.message : String(e),
			});
			await svarFeilmelding(client, deps.logger, {
				channel: event.channel,
				thread_ts: event.thread_ts ?? event.ts,
			});
		}
	}

	asyncSynk(app, deps, client, ko);

	app.event("app_mention", async ({ event }) => {
		const e = event as { channel: string; ts: string; thread_ts?: string; user?: string; text: string };
	await håndterSpørringMedFeilsvar(e);
	});

	app.event("message", async ({ event }) => {
		const e = event as {
			channel: string;
			ts: string;
			thread_ts?: string;
			user?: string;
			text: string;
			channel_type?: string;
			subtype?: string;
		};
		if (e.subtype && e.subtype !== "thread_broadcast") return; // kun nye meldinger
		if (e.channel_type !== "im") return; // DM-kanaler
		if (!e.user || e.user.startsWith("B")) return; // ignorer bot-meldinger
		await håndterSpørringMedFeilsvar(e);
	});

	await app.start();
	deps.logger.log("startup", { komponent: "slack", modus: "socket_mode" });
}

/** /synk som slash-kommando og som tekst "/synk" i melding. */
async function asyncSynk(app: unknown, deps: SlackDeps, client: SlackClient, ko: Ko): Promise<void> {
	const app2 = app as {
		command: (name: string, handler: (args: never) => Promise<void>) => void;
	};
	app2.command("/synk", async ({ ack, respond, body }: never) => {
		const b = body as { channel_id: string; user_id?: string; response_url?: string };
		await (ack as () => Promise<void>)();
		deps.logger.log("sync", { handling: "manuell", user: b.user_id });
		void ko.enqueue(
			async () => {
				try {
					await deps.kjørSynk();
				await (respond as (t: string) => Promise<void>)("✅ Kodearkiv-synk ferdig.");
				} catch (e) {
					await (respond as (t: string) => Promise<void>)(`❌ Synk feilet: ${e instanceof Error ? e.message : e}`);
				}
			},
			undefined,
			{ hoppOverSlot: true },
		);
	});
}

export { TEKST_PROSESSERER, framdriftTekst };

export { parseSporsmaal as _testParseSporsmaal } from "./slack-context.js";
