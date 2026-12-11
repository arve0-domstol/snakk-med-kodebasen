// Debug: køy ein pi-session mot qwen4-35b og logg alle event.
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";

const agentDir = "pi-config";
const kodebaseDir = process.env["KODEBASE_DIR"] ?? "/home/agent/kodebase";

const modelRuntime = await ModelRuntime.create({
	modelsPath: `${agentDir}/models.json`,
	authPath: `${agentDir}/auth.json`,
});
const model = modelRuntime.getModel("llama.cpp", "qwen4-35b");
console.log("modell:", model ? `${model.provider}/${model.id}` : null);

const resourceLoader = new DefaultResourceLoader({
	cwd: kodebaseDir,
	agentDir,
	systemPromptOverride: () => readFileSync("prompt/systemprompt.md", "utf8"),
	appendSystemPromptOverride: () => [],
});
await resourceLoader.reload();

const { session } = await createAgentSession({
	cwd: kodebaseDir,
	agentDir,
	modelRuntime,
	model,
	thinkingLevel: "off",
	tools: ["read", "grep", "find", "ls", "bash"],
	excludeTools: ["write", "edit"],
	sessionManager: SessionManager.inMemory(),
	resourceLoader,
});

session.subscribe((e) => {
	console.log("EVENT:", e.type, JSON.stringify(e).slice(0, 400));
});

try {
	await session.prompt("Svar kun med ordet OK, ikkje bruk verktøy.");
} catch (e) {
	console.log("PROMPT_FEIL:", e?.message, e?.cause?.message ?? "");
}
console.log("siste:", JSON.stringify(session.getLastAssistantText()?.slice(0, 200) ?? null));
session.dispose();
