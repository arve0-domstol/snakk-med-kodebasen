import test from "node:test";
import assert from "node:assert/strict";
import { lagMarkdownSvarPayload } from "../src/slack-format.ts";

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
