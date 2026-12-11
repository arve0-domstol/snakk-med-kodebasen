/**
 * Agent-modul (kap. 4): pi via SDK mot qwen4-35b.
 *
 * Verktøybegrensning (kap. 4.3, lag 1): read/grep/find/ls/bash — bevisst UTEN
 * write/edit. bash trengs for codegraph CLI-kall; filsystem- og nettverkslagene
 * i planens kap. 4.3/6 gir defense-in-depth.
 */

import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { Logger } from "./logger.js";
import { detaljForVerktøy, type Framdriftshendelse } from "./framdrift.js";

export { type Framdriftshendelse };

export interface AgentDeps {
	/** /kodebase — cwd for agenten og roten til codegraph-indekset */
	kodebaseDir: string;
	/** pi-konfig-mappe med models.json (qwen4-35b via llama.cpp-provider) */
	piAgentDir: string;
	/** sti til prompt/systemprompt.md */
	systemPromptPath: string;
	/** provider-id i models.json */
	llmProvider: string;
	/** modell-id, f.eks. qwen4-35b */
	llmModel: string;
	/** maksimumsventetid per spørring (ms) */
	timeoutMs: number;
	logger: Logger;
}

const LESENDE_VERKTØY = ["read", "grep", "find", "ls", "bash"];

let cachedSystemPrompt: string | null = null;

async function lastSystemPrompt(deps: AgentDeps): Promise<string> {
	if (cachedSystemPrompt !== null) return cachedSystemPrompt;
	const bunn = await readFile(deps.systemPromptPath, "utf8");
	cachedSystemPrompt = bunn;
	return bunn;
}

/** Les REPOER.md fra /kodebase hvis den finnes (katalog-kontekst per spørring). */
async function lesREPOER(kodebaseDir: string): Promise<string> {
	const sti = join(kodebaseDir, "REPOER.md");
	if (!existsSync(sti)) return "";
	try {
		return await readFile(sti, "utf8");
	} catch {
		return "";
	}
}

export interface SpørreResultat {
	svar: string;
	varighetMs: number;
}


/**
 * Still ett spørsmål mot qwen4-35b via en fersk, engangs pi-session
 * (in-memory — ingen session-filer pennes til disk for hver spørring).
 */
export async function stillSporsmaal(
	deps: AgentDeps,
	sporsmaal: string,
	onProgress?: (hendelse: Framdriftshendelse) => void,
): Promise<SpørreResultat> {
	const start = Date.now();
	deps.logger.log("agent_start", { spørring: sporsmaal.slice(0, 500) });

	const basePrompt = await lastSystemPrompt(deps);
	const repoKatalog = await lesREPOER(deps.kodebaseDir);
	const systemPrompt = [
		basePrompt,
		repoKatalog.length > 0
			? `## Katalog over tilgjengelig kode (REPOER.md)\n\n${repoKatalog}`
			: "## Katalog over tilgjengelig kode\n\n(REPOER.md finnes ikke ennå — kodearkiv-synk kan ikke ha kjørt enda.)",
	].join("\n\n");

	const modelRuntime = await ModelRuntime.create({
		modelsPath: join(deps.piAgentDir, "models.json"),
		authPath: join(deps.piAgentDir, "auth.json"),
	});
	const model = modelRuntime.getModel(deps.llmProvider, deps.llmModel);
	if (!model) {
		throw new Error(
			`Modellen ${deps.llmProvider}/${deps.llmModel} ble ikke funnet i ${deps.piAgentDir}/models.json.`,
		);
	}

	const resourceLoader = new DefaultResourceLoader({
		cwd: deps.kodebaseDir,
		agentDir: deps.piAgentDir,
		systemPromptOverride: () => systemPrompt,
		// Unngå at ~/.pi/agent/APPEND_SYSTEM.md eller lign. leptes inn.
		appendSystemPromptOverride: () => [],
	});
	await resourceLoader.reload();

	const { session } = await createAgentSession({
		cwd: deps.kodebaseDir,
		agentDir: deps.piAgentDir,
		modelRuntime,
		model,
		// qwen4-35b via llama.cpp avviser reasoning_effort (400), så thinkin er skrudd av.
		thinkingLevel: "off",
		// Lag 1 i forsvarsoppet: ingen write/edit i det hele tatt.
		tools: LESENDE_VERKTØY,
		excludeTools: ["write", "edit"],
		sessionManager: SessionManager.inMemory(),
		resourceLoader,
	});

	// framdrift: verktøykall undervegs — loggast og sendt til kalldar (Slack).
	session.subscribe((e) => {
		if (e.type === "tool_execution_start") {
			const hendelse: Framdriftshendelse = {
				type: "tool_start",
				toolName: e.toolName,
				detalj: detaljForVerktøy(e.toolName, e.args),
			};
			deps.logger.log("framdrift", { fase: "tool_start", verktøy: hendelse.toolName, detalj: hendelse.detalj });
			onProgress?.(hendelse);
		} else if (e.type === "tool_execution_end") {
			// Berre logga — Slack viser kun kommandoar som køyrer, ikkje utfallet.
			deps.logger.log("framdrift", {
				fase: "tool_slutt",
				verktøy: e.toolName,
				varighet_ms: e.durationMs ?? 0,
				feil: e.isError || undefined,
			});
		}
	});

	let timer: NodeJS.Timeout | undefined;
	try {
		const timeout = new Promise<never>((_, avlys) => {
			timer = setTimeout(() => avlys(new Error(`Timeout: agent tok lengre enn ${deps.timeoutMs} ms`)), deps.timeoutMs);
			timer.unref?.();
		});
		await Promise.race([session.prompt(sporsmaal), timeout]);
		// pi kaster ikke på API-feil — feilen står som assistant-melding med
		// stopReason "error". Utan denne sjekken ville vi sett et tomt svar.
		for (let i = session.state.messages.length - 1; i >= 0; i--) {
			const m = session.state.messages[i] as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
			if (m?.role !== "assistant") continue;
			if (m.stopReason === "error" && m.errorMessage) {
				throw new Error(`LLM-feil: ${m.errorMessage.slice(0, 500)}`);
			}
			break;
		}
		const svar = session.getLastAssistantText()?.trim() ?? "";
		if (svar.length === 0) {
			throw new Error("Agenten ga tomt svar");
		}
		deps.logger.log("agent_done", { varighet_ms: Date.now() - start, svar_tegn: svar.length });
		return { svar, varighetMs: Date.now() - start };
	} catch (e) {
		deps.logger.log("agent_feil", { feil: e instanceof Error ? e.message : String(e), varighet_ms: Date.now() - start });
		throw e;
	} finally {
		if (timer) clearTimeout(timer);
		session.dispose();
	}
}

