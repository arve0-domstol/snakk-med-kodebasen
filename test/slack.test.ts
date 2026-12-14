import test from "node:test";
import assert from "node:assert/strict";
import { svarFeilmelding } from "../src/slack-feil.ts";
import { lagMarkdownSvarPayload } from "../src/slack-format.ts";
import { lagSporsmaalMedTradshistorikk } from "../src/slack-context.ts";

test("feilsvar bruker standardteksten i tråden", async () => {
	const meldinger: Array<{ channel: string; thread_ts?: string; text: string }> = [];
	const logger = { log() {}, lukk() {} };
	await svarFeilmelding(
		{ postMelding: async (melding) => void meldinger.push(melding) },
		logger,
		{ channel: "C1", thread_ts: "123.456" },
	);

	assert.deepEqual(meldinger, [{ channel: "C1", thread_ts: "123.456", text: "🧨 noe feilet 💥" }]);
});

test("feilsvaringsfeil logges og håndteres", async () => {
	const loggar: Array<{ type: string; felter: Record<string, unknown> | undefined }> = [];
	const logger = { log(type: string, felter?: Record<string, unknown>) { loggar.push({ type, felter }); }, lukk() {} };
	await svarFeilmelding(
		{ postMelding: async () => { throw new Error("restricted_action_read_only_channel"); } },
		logger,
		{ channel: "C1" },
	);

	assert.equal(loggar[0]?.type, "error");
	assert.equal(loggar[0]?.felter?.["handling"], "error_reply");
	assert.equal(loggar[0]?.felter?.["feil"], "restricted_action_read_only_channel");
});

test("Slack Markdown-svar bruker markdown-blokk og lesbar reservetekst", () => {
	const markdown = "## Overskrift\n\n**Fet tekst** og `foo_bar`\n[Lenke](https://example.com)";
	const payload = lagMarkdownSvarPayload(markdown);

	assert.deepEqual(payload.blocks, [{ type: "markdown", text: markdown }]);
	assert.equal(payload.text, "Overskrift\n\nFet tekst og foo_bar\nLenke (https://example.com)");
});

test("reserveteksten bevarer tegn i kodeblokker", () => {
	const kode = "```ts\nconst **verdi** = foo_bar;\n```";
	assert.equal(lagMarkdownSvarPayload(kode).text, "const **verdi** = foo_bar;\n");
});

test("spørsmål i kanaltråd får tidligere trådsmeldinger som kontekst", () => {
	assert.equal(
		lagSporsmaalMedTradshistorikk(
			"Hvor ligger den?",
			[
				{ ts: "1", user: "U1", text: "Vi ser på <@U2> autentisering." },
				{ ts: "2", bot_id: "B1", text: "Autentisering ligger i auth-modulen." },
				{ ts: "3", user: "U1", text: "<@B1> Hvor ligger den?" },
			],
			"3",
		),
		"Kontekst fra Slack-tråden (eldste først):\nBruker (U1): Vi ser på autentisering.\nBot: Autentisering ligger i auth-modulen.\n\nNytt spørsmål:\nHvor ligger den?",
	);
});

test("spørsmål uten tidligere trådhistorikk forblir uendret", () => {
	assert.equal(lagSporsmaalMedTradshistorikk("Hva er dette?", [], "3"), "Hva er dette?");
});
