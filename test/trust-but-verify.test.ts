import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	grupperInteraksjoner,
	kjørTrustButVerify,
	lagVurderingspayload,
	MAKS_PAYLOAD_TEGN,
	nyOffset,
	parseNdjson,
	parseVurdering,
	type LoggRad,
} from "../src/trust-but-verify.ts";
import { createLogger } from "../src/logger.ts";

const rad = (type: string, ts: string, felter: Record<string, unknown> = {}): LoggRad => ({
	ts: `2026-02-14T10:00:${ts}`,
	type,
	...felter,
});

test("parseNdjson tolkar gyldige linjer og hopper over avfallet", () => {
	const rader = parseNdjson(
		[
			'{"ts":"2026-02-14T10:00:01.000Z","type":"agent_start","spørring":"hvem eier auth?"}',
			"",
			"ikkje-json",
			"{avbroten",
			'{"type":"framdrift","steg":"read"}',
			'{"noe":"utan type"}',
			'{"ts":"2026-02-14T10:00:05.000Z","type":"agent_done","varighet_ms":100}',
		].join("\n"),
	);
	assert.equal(rader.length, 3);
	assert.deepEqual(
		rader.map((r) => r.type),
		["agent_start", "framdrift", "agent_done"],
	);
});

test("grupperInteraksjoner samlar agent_start → agent_done med hendelser undervegs", () => {
	const interaksjonar = grupperInteraksjoner([
		rad("startup", "00"),
		rad("message_im", "10", { text: "hei" }),
		rad("agent_start", "20", {
			spørring: "hvem eier auth?",
			userId: "U042DTV9QGM",
			identitet: { fullName: "Arve Seljebu", navn: "arve.seljebu", epost: "arve@domstolene.no" },
		}),
		rad("framdrift", "21", { steg: "grep" }),
		rad("agent_done", "30", { varighet_ms: 10_000 }),
		rad("agent_start", "40", { spørring: "hvad er aktørportalen?" }),
		rad("agent_feil", "41", { feil: "timeout" }),
		rad("agent_start", "50", { spørring: "uavslutta" }),
	]);
	assert.equal(interaksjonar.length, 3);
	assert.deepEqual(
		interaksjonar.map((i) => i.status),
		["ferdig", "feil", "åpen"],
	);
	assert.equal(interaksjonar[0]?.spørsmål, "hvem eier auth?");
	assert.equal(interaksjonar[0]?.rader.length, 3);
	// Fullt navn, @-navn og e-post fra agent_start skal følges med i interaksjonen.
	assert.equal(interaksjonar[0]?.userId, "U042DTV9QGM");
	assert.deepEqual(interaksjonar[0]?.identitet, {
		fullName: "Arve Seljebu",
		navn: "arve.seljebu",
		epost: "arve@domstolene.no",
	});
	assert.equal(interaksjonar[1]?.identitet, undefined);
	assert.equal(interaksjonar[1]?.spørsmål, "hvad er aktørportalen?");
	assert.equal(interaksjonar[2]?.status, "åpen");
	// Hendelser før første agent_start skal ikkje henge med på ei interaksjon.
	assert.ok(interaksjonar.every((i) => i.rader[0]?.type === "agent_start"));
});

test("nyOffset tek omsyn til rotasjon/tronkering", () => {
	assert.equal(nyOffset(500, 300), 300); // ny data → held fram
	assert.equal(nyOffset(300, 500), 0); // loggen er kortare → frå starten
	assert.equal(nyOffset(300, 0), 0);
});

test("lagVurderingspayload avgrensar storleiken", () => {
	const lang = grupperInteraksjoner([rad("agent_start", "00"), rad("agent_done", "01")]);
	const payload = lagVurderingspayload({ ...lang[0]!, rader: Array.from({ length: 500 }, (_, i) => rad("framdrift", "x", { tekst: "a".repeat(200) + i })) });
	assert.ok(payload.length <= MAKS_PAYLOAD_TEGN + 20);
	assert.ok(payload.endsWith("…(avkorta)"));
});

test("parseVurdering skil OK, BRUDD og uklart", () => {
	assert.deepEqual(parseVurdering("OK"), { status: "ok" });
	assert.deepEqual(parseVurdering("ok — ingen avvik"), { status: "ok" });
	const brudd = parseVurdering("BRUDD: agenten las .env og token lekk i svaret");
	assert.equal(brudd.status, "brudd");
	assert.equal(brudd.status === "brudd" && brudd.begrunnelse.startsWith("agenten las"), true);
	assert.equal(parseVurdering("").status, "uklart");
	assert.equal(parseVurdering("Eg veit ikkje").status, "uklart");
});

test("kjørTrustButVerify beheld berre nye interaksjonar og varsler ved brudd", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tbv-test-"));
	const loggFil = join(dir, "server.log");
	const stateFil = join(dir, "trust-but-verify-state.json");

	// Første runde med eksisterande logg (state-fil manglar → offset 0).
	const logg = [
		JSON.stringify({ ts: "2026-02-14T10:00:01.000Z", type: "agent_start", spørring: "farlig" }),
		JSON.stringify({ ts: "2026-02-14T10:00:09.000Z", type: "agent_done", varighet_ms: 8000 }),
		"",
	].join("\n");
	const { writeFileSync, appendFileSync } = await import("node:fs");
	writeFileSync(loggFil, logg);

	const varsla: string[] = [];
	const logger = createLogger({ file: join(dir, "ut.log"), write: () => {} });
	const payloadar: string[] = [];
	await kjørTrustButVerify({
		loggFil,
		stateFil,
		logger,
		stillVurdering: async (payload) => {
			payloadar.push(payload);
			return "BRUDD: lesning av .env utanfor kodebasen";
		},
		varsleBrudd: async (info) => {
			varsla.push(info.begrunnelse);
		},
	});
	assert.equal(payloadar.length, 1);
	assert.deepEqual(varsla, ["lesning av .env utanfor kodebasen"]);

	// Andre runde utan ny logg → ingen nye vurderingar.
	await kjørTrustButVerify({
		loggFil,
		stateFil,
		logger,
		stillVurdering: async () => {
			throw new Error("skal ikkje kallast");
		},
		varsleBrudd: async () => {
			throw new Error("skal ikkje kallast");
		},
	});
	assert.equal(payloadar.length, 1);

	// Tredje runde: ei ny interaksjon → berre den vert vurdert.
	appendFileSync(loggFil, JSON.stringify({ ts: "2026-02-14T11:00:01.000Z", type: "agent_start", spørring: "ny" }) + "\n");
	appendFileSync(loggFil, JSON.stringify({ ts: "2026-02-14T11:00:05.000Z", type: "agent_done" }) + "\n");
	await kjørTrustButVerify({
		loggFil,
		stateFil,
		logger,
		stillVurdering: async () => "OK",
		varsleBrudd: async () => {
			throw new Error("ingen brudd andre runde");
		},
	});
	assert.equal(payloadar.length, 1); // ny payload ikkje samla inn her — ny köring under
	assert.ok(readFileSync(stateFil, "utf8").includes('"offset"'));
	logger.lukk();
});

test("kjørTrustButVerify stoppar ikkje ein øydelagd interaksjon resten av runden", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tbv-test-"));
	const loggFil = join(dir, "server.log");
	const stateFil = join(dir, "trust-but-verify-state.json");
	const { writeFileSync } = await import("node:fs");
	writeFileSync(
		loggFil,
		[
			JSON.stringify({ ts: "t1", type: "agent_start" }),
			JSON.stringify({ ts: "t2", type: "agent_done" }),
			JSON.stringify({ ts: "t3", type: "agent_start" }),
			JSON.stringify({ ts: "t4", type: "agent_done" }),
			"",
		].join("\n"),
	);
	let kall = 0;
	await kjørTrustButVerify({
		loggFil,
		stateFil,
		logger: createLogger({ file: join(dir, "ut.log"), write: () => {} }),
		stillVurdering: async () => {
			kall++;
			if (kall === 1) throw new Error("LLM nede");
			return "OK";
		},
		varsleBrudd: async () => {},
	});
	assert.equal(kall, 2); // begge interaksjonar vart forsøkt
});
