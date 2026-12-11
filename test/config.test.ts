import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig, manglendeNokler } from "../src/config.ts";

const fullstendig = {
	SLACK_BOT_TOKEN: "xoxb-test",
	SLACK_APP_TOKEN: "xapp-test",
	SLACK_SIGNING_SECRET: "sec",
	GITHUB_TOKEN: "tok",
	GITHUB_ORG: "domstolene",
} as const;

test("default-verdier etter plan.md", () => {
	const config = loadConfig({ ...fullstendig } as unknown as NodeJS.ProcessEnv);
	assert.equal(config.kodebaseDir, "/kodebase");
	assert.equal(config.llmBaseUrl, "http://100.90.19.108:8080/v1");
	assert.equal(config.llmModel, "qwen4-35b");
	assert.equal(config.agentTimeoutMs, 300000);
	assert.equal(config.syncIntervalMs, 3600000);
	assert.equal(config.dryRun, false);
});

test("miljøvariabler over styrer defaults", () => {
	const config = loadConfig({
		...fullstendig,
		AGENT_TIMEOUT_MS: "1000",
		KODEBASE_DIR: "/tmp/kodebase",
		DRY_RUN: "1",
	} as unknown as NodeJS.ProcessEnv);
	assert.equal(config.agentTimeoutMs, 1000);
	assert.equal(config.kodebaseDir, "/tmp/kodebase");
	assert.equal(config.dryRun, true);
});

test("ugyldig tall kastes tydelig", () => {
	assert.throws(
		() => loadConfig({ ...fullstendig, SYNC_INTERVAL_MS: "ikke-tall" } as unknown as NodeJS.ProcessEnv),
		/SYNC_INTERVAL_MS/,
	);
});

test("manglendeNokler finner det som mangler", () => {
	const mangel = manglendeNokler({ SLACK_BOT_TOKEN: "x" } as unknown as NodeJS.ProcessEnv);
	for (const key of ["SLACK_APP_TOKEN", "GITHUB_ORG"]) {
		assert.ok(mangel.includes(key), `${key} burde mangle`);
	}
	assert.ok(!mangel.includes("SLACK_BOT_TOKEN"));
	// GitHub-token er valfritt i sbx-opplegget (proxyen har service-secret).
	assert.ok(!mangel.includes("GITHUB_TOKEN"));
	// Signing secret trengst ikkje i Socket Mode (verifiserer ikkje signaturar på WS).
	assert.ok(!mangel.includes("SLACK_SIGNING_SECRET"));
});

test("config eksponerer tomme strengverier i dry-run uten fulle secrets", () => {
	const config = loadConfig({} as NodeJS.ProcessEnv);
	assert.equal(config.slackBotToken, "");
	assert.equal(config.dryRun, false); // DRY_RUN settes eksplisitt, ikke her
});
