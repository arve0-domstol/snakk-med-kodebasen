import test from "node:test";
import assert from "node:assert/strict";
import { lagMarkdownSvarPayload } from "../src/slack-format.ts";
import { lagSporsmaalMedTradshistorikk } from "../src/slack-context.ts";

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
