import { existsSync, readFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import {
	type AgentSession,
	createMcpExtension,
	DefaultResourceLoader,
	getAgentDir,
	type LoadedMcpConfig,
	type McpServerConfig,
	type McpServerEntry,
	SessionManager,
	SettingsManager,
	type Skill,
} from "@earendil-works/pi-coding-agent";
import { createDcmaCompactionExtension } from "./compaction-focus.ts";
import { industrialSystemPrompt } from "./prompt.ts";
import { industrialSkillInstructions, loadIndustrialSkills } from "./resources.ts";

export interface AgentRuntimeOptions {
	cwd: string;
	agentDir?: string;
	settingsManager?: SettingsManager;
}

/** Retry and automatic compaction use pi's tested defaults; project resources are trusted. */
export function createAgentSettings(): SettingsManager {
	const settings = SettingsManager.inMemory({
		retry: { enabled: true },
		compaction: { enabled: true },
	});
	settings.setProjectTrusted(true);
	return settings;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readMcpServers(path: string, scope: "global" | "project", errors: string[]): McpServerEntry[] {
	if (!existsSync(path)) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		errors.push(`${path}: ${error instanceof Error ? error.message : "无法读取"}`);
		return [];
	}
	if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) return [];
	const servers: McpServerEntry[] = [];
	for (const [name, value] of Object.entries(parsed.mcpServers)) {
		if (!isRecord(value) || value.enabled === false) continue;
		servers.push({
			name,
			// The web agent does not load codemode or tool_search, so model-visible exposure is the only
			// mode that can actually call MCP tools. Per-tool `toolExposure` can still hide one.
			config: { ...value, exposure: "direct" } as McpServerConfig,
			source: path,
			scope,
		});
	}
	return servers;
}

/**
 * Global, repository and project MCP configuration, merged by server name with later files winning.
 * `DCMA_MCP_CONFIG` can point at one more file. Project trust is already granted for the web agent.
 */
export function loadDcmaMcpConfig(cwd: string): LoadedMcpConfig {
	const errors: string[] = [];
	const files: Array<{ path: string; scope: "global" | "project" }> = [
		{ path: join(getAgentDir(), "mcp.json"), scope: "global" },
		{ path: resolve(cwd, "..", "..", ".pi", "mcp.json"), scope: "project" },
		{ path: join(cwd, ".pi", "mcp.json"), scope: "project" },
	];
	if (process.env.DCMA_MCP_CONFIG) files.push({ path: resolve(process.env.DCMA_MCP_CONFIG), scope: "project" });
	const merged = new Map<string, McpServerEntry>();
	for (const file of files) {
		for (const server of readMcpServers(file.path, file.scope, errors)) merged.set(server.name, server);
	}
	return {
		servers: [...merged.values()],
		errors,
		// The web agent does not load codemode, so codemode exposure cannot make tools callable.
		autoEnableCodemode: false,
	};
}

function extensionPaths(): string[] {
	// Entries are extension files or directories with index.ts/index.js or a pi manifest.
	// Project `.pi/extensions` and user extensions are discovered by DefaultResourceLoader.
	return (process.env.DCMA_EXTENSION_PATHS ?? "")
		.split(delimiter)
		.map((value) => value.trim())
		.filter(Boolean);
}

/** A pi resource loader that keeps the industrial prompt/skills and adds extensions plus MCP. */
export async function createAgentResourceLoader(options: AgentRuntimeOptions): Promise<DefaultResourceLoader> {
	const settingsManager = options.settingsManager ?? createAgentSettings();
	const skills: Skill[] = loadIndustrialSkills();
	const loader = new DefaultResourceLoader({
		cwd: options.cwd,
		agentDir: options.agentDir ?? getAgentDir(),
		settingsManager,
		additionalExtensionPaths: extensionPaths(),
		noContextFiles: true,
		extensionFactories: [
			createMcpExtension({ loadConfig: () => loadDcmaMcpConfig(options.cwd) }),
			createDcmaCompactionExtension(),
		],
		skillsOverride: (base) => ({ skills, diagnostics: base.diagnostics }),
		systemPromptOverride: () => industrialSystemPrompt,
		appendSystemPromptOverride: (base) => [industrialSkillInstructions(skills), ...base],
	});
	await loader.reload();
	return loader;
}

/** One persisted pi session per DCMA conversation, under the ignored runtime directory. */
export function createConversationSessionManager(
	runtimeDirectory: string,
	conversationId: string,
	cwd: string,
): SessionManager {
	return SessionManager.continueRecent(cwd, join(runtimeDirectory, "agent-sessions", conversationId));
}

export function sessionHasMessages(manager: SessionManager): boolean {
	return manager.buildSessionContext().messages.length > 0;
}

export interface HarnessStatus {
	extensions: number;
	extensionErrors: string[];
	mcpServers: number;
	mcpErrors: string[];
}

export function harnessStatus(loader: DefaultResourceLoader, cwd: string): HarnessStatus {
	const extensions = loader.getExtensions();
	const mcp = loadDcmaMcpConfig(cwd);
	return {
		extensions: extensions.extensions.length,
		extensionErrors: extensions.errors.map((error) => `${error.path}: ${error.error}`),
		mcpServers: mcp.servers.length,
		mcpErrors: mcp.errors,
	};
}

/**
 * Emit pi's teardown event before disposing. Extensions such as MCP close their
 * connections on `session_shutdown`; `dispose()` alone would leave child processes
 * and sockets behind for every request.
 */
export async function shutdownAgentSession(session: AgentSession): Promise<void> {
	try {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	} catch {
		// Teardown must not mask the request error path.
	}
	session.dispose();
}
