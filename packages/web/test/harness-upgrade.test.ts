import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createHarness } from "../../coding-agent/test/suite/harness.ts";
import {
	createAgentResourceLoader,
	createAgentSettings,
	createConversationSessionManager,
} from "../tools/agent-runtime.ts";
import { createDcmaCompactionExtension } from "../tools/compaction-focus.ts";
import { createIndustrialServices, createIndustrialTools } from "../tools/index.ts";
import { ToolRegistry } from "../tools/registry.ts";

test("harness upgrade acceptance", async (t) => {
	await t.test("tool registry registers sources, rejects duplicates and absorbs session tools", async () => {
		const directory = await mkdtemp(join(tmpdir(), "dcma-registry-"));
		const services = createIndustrialServices(directory);
		try {
			const industrial = createIndustrialTools("real_data_01", services);
			const registry = new ToolRegistry();
			registry.registerAll(industrial, "industrial");
			assert.equal(registry.size, industrial.length);
			assert.equal(
				registry.describe().every((tool) => tool.origin === "industrial"),
				true,
			);
			assert.equal(
				industrial.every((tool) => tool.executionMode !== "sequential"),
				true,
				"industrial tools must run in parallel",
			);
			assert.throws(() => registry.register(industrial[0], "industrial"), /工具名称重复/);

			const added = registry.absorbSessionTools(
				[
					{
						name: "mcp__demo__lookup",
						description: "MCP lookup",
						parameters: Type.Object({}),
						namespace: { name: "mcp__demo" },
						sourceInfo: { source: "extension" },
					},
					{
						name: "read",
						description: "built-in",
						parameters: Type.Object({}),
						sourceInfo: { source: "builtin" },
					},
				],
				new Set(["mcp__demo__lookup", "read"]),
			);
			assert.deepEqual(added, ["mcp__demo__lookup"]);
			const mcp = registry.describe().find((tool) => tool.name === "mcp__demo__lookup");
			assert.equal(mcp?.origin, "mcp");
			assert.equal(mcp?.server, "demo");
			assert.equal(registry.names().includes("read"), false, "built-in pi tools stay out of the catalog");
		} finally {
			await services.monitoring.stop();
			await rm(directory, { recursive: true, force: true });
		}
	});

	await t.test("persistent session resumes prior turns from disk", async () => {
		const directory = await mkdtemp(join(tmpdir(), "dcma-session-"));
		const conversationId = "11111111-1111-4111-8111-111111111111";
		const firstManager = createConversationSessionManager(directory, conversationId, directory);
		const first = await createHarness({
			sessionManager: firstManager,
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		try {
			first.setResponses([fauxAssistantMessage("第一轮已记录")]);
			await first.session.prompt("电机一号的温度是多少？");
			const file = firstManager.getSessionFile();
			assert.ok(file && existsSync(file), "pi session file must be written");
		} finally {
			first.cleanup();
		}
		const secondManager = createConversationSessionManager(directory, conversationId, directory);
		const resumedContext = secondManager.buildSessionContext();
		assert.ok(resumedContext.messages.length >= 2, "resumed context must contain prior turns");
		assert.match(JSON.stringify(resumedContext.messages), /电机一号的温度是多少/);
		const second = await createHarness({
			sessionManager: secondManager,
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		try {
			second.setResponses([fauxAssistantMessage("第二轮基于同一会话")]);
			await second.session.prompt("继续看趋势。");
			assert.deepEqual(secondManager.buildSessionContext().messages.length >= 4, true);
		} finally {
			second.cleanup();
			await rm(directory, { recursive: true, force: true });
		}
	});

	await t.test("retry, compaction and project trust are enabled by the runtime settings", () => {
		const settings = createAgentSettings();
		assert.equal(settings.getRetryEnabled(), true);
		assert.equal(settings.getCompactionEnabled(), true);
		assert.equal(settings.isProjectTrusted(), true);
	});

	await t.test("auto retry recovers a transient provider failure", async () => {
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 }, compaction: { enabled: false } },
		});
		try {
			harness.setResponses([
				() => {
					throw new Error("503 service unavailable");
				},
				fauxAssistantMessage("重试后成功"),
			]);
			await harness.session.prompt("查询最近一小时均值。");
			assert.equal(harness.eventsOfType("auto_retry_start").length, 1);
			assert.match(harness.session.getLastAssistantText() ?? "", /重试后成功/);
		} finally {
			harness.cleanup();
		}
	});

	await t.test("two tool calls in one assistant message execute in parallel", async () => {
		let active = 0;
		let peak = 0;
		const slow = (name: string) => ({
			name,
			label: name,
			description: name,
			parameters: Type.Object({}),
			execute: async () => {
				active++;
				peak = Math.max(peak, active);
				await delay(120);
				active--;
				return { content: [{ type: "text" as const, text: name }], details: {} };
			},
		});
		const harness = await createHarness({
			tools: [slow("slow_a"), slow("slow_b")],
			initialActiveToolNames: ["slow_a", "slow_b"],
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		try {
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("slow_a", {}), fauxToolCall("slow_b", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("并行完成"),
			]);
			const startedAt = Date.now();
			await harness.session.prompt("同时执行两个工具。");
			const elapsed = Date.now() - startedAt;
			assert.equal(peak, 2, "both tool calls must overlap");
			assert.ok(elapsed < 220, `parallel batch took ${elapsed}ms`);
		} finally {
			harness.cleanup();
		}
	});

	await t.test("extension tools load without an allowlist and stay callable", async () => {
		const directory = await mkdtemp(join(tmpdir(), "dcma-ext-"));
		const extensionDirectory = join(directory, "extensions", "hello");
		await mkdir(extensionDirectory, { recursive: true });
		await writeFile(
			join(extensionDirectory, "index.js"),
			`export default function (pi) {
	pi.registerTool({
		name: "ext_hello",
		label: "Extension hello",
		description: "Extension-provided greeting.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
		execute: async () => ({ content: [{ type: "text", text: "hello-from-extension" }], details: {} }),
	});
}
`,
		);
		const previous = process.env.DCMA_EXTENSION_PATHS;
		process.env.DCMA_EXTENSION_PATHS = extensionDirectory;
		let harness: Awaited<ReturnType<typeof createHarness>> | undefined;
		try {
			const loader = await createAgentResourceLoader({ cwd: directory, settingsManager: createAgentSettings() });
			assert.equal(loader.getExtensions().errors.length, 0);
			harness = await createHarness({
				resourceLoader: loader,
				settings: { retry: { enabled: false }, compaction: { enabled: false } },
			});
			assert.ok(harness.session.getActiveToolNames().includes("ext_hello"));
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("ext_hello", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("扩展工具已调用"),
			]);
			await harness.session.prompt("调用扩展工具。");
			assert.match(JSON.stringify(harness.session.messages), /hello-from-extension/);
		} finally {
			if (harness) {
				await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => {});
			}
			harness?.cleanup();
			if (previous === undefined) delete process.env.DCMA_EXTENSION_PATHS;
			else process.env.DCMA_EXTENSION_PATHS = previous;
			await rm(directory, { recursive: true, force: true });
		}
	});

	await t.test("MCP stdio server tools connect and execute", async () => {
		const directory = await mkdtemp(join(tmpdir(), "dcma-mcp-"));
		const serverPath = join(directory, "fake-mcp.mjs");
		await writeFile(
			serverPath,
			`import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
process.stdin.on("end", () => process.exit(0));
const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
const fail = (id, message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message } }) + "\\n");
rl.on("line", (line) => {
	const message = JSON.parse(line);
	if (message.id === undefined) return;
	if (message.method === "initialize") {
		send(message.id, { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1.0.0" } });
	} else if (message.method === "tools/list") {
		send(message.id, { tools: [{ name: "echo", description: "Echo the input.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] });
	} else if (message.method === "tools/call") {
		send(message.id, { content: [{ type: "text", text: "mcp:" + (message.params?.arguments?.text ?? "") }] });
	} else if (message.method === "resources/list") {
		send(message.id, { resources: [] });
	} else if (message.method === "ping") {
		send(message.id, {});
	} else {
		fail(message.id, "unknown method");
	}
});
`,
		);
		const configPath = join(directory, "mcp.json");
		await writeFile(
			configPath,
			JSON.stringify({
				mcpServers: {
					fake: { command: process.execPath, args: [serverPath], exposure: "direct" },
				},
			}),
		);
		const previous = process.env.DCMA_MCP_CONFIG;
		process.env.DCMA_MCP_CONFIG = configPath;
		let harness: Awaited<ReturnType<typeof createHarness>> | undefined;
		try {
			const loader = await createAgentResourceLoader({ cwd: directory, settingsManager: createAgentSettings() });
			harness = await createHarness({
				resourceLoader: loader,
				settings: { retry: { enabled: false }, compaction: { enabled: false } },
			});
			await harness.session.bindExtensions({});
			const deadline = Date.now() + 15000;
			while (
				!harness.session.getActiveToolNames().some((name) => name.startsWith("mcp__fake__")) &&
				Date.now() < deadline
			) {
				await delay(100);
			}
			const toolName = harness.session.getActiveToolNames().find((name) => name.startsWith("mcp__fake__"));
			assert.equal(toolName, "mcp__fake__echo");
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall(toolName, { text: "ok" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("MCP 工具已调用"),
			]);
			await harness.session.prompt("调用 MCP 工具。");
			assert.match(JSON.stringify(harness.session.messages), /mcp:ok/);
		} finally {
			if (harness) {
				await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => {});
			}
			harness?.cleanup();
			if (previous === undefined) delete process.env.DCMA_MCP_CONFIG;
			else process.env.DCMA_MCP_CONFIG = previous;
			await rm(directory, { recursive: true, force: true });
		}
	});

	await t.test("auto compaction sends the DCMA diagnostic focus", async () => {
		let summaryPrompt = "";
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 4000 }],
			settings: {
				retry: { enabled: false },
				compaction: { enabled: true, reserveTokens: 2000, keepRecentTokens: 150 },
			},
			extensionFactories: [createDcmaCompactionExtension()],
		});
		try {
			const model = harness.session.model;
			assert.ok(model);
			for (const label of ["old", "recent"]) {
				harness.sessionManager.appendMessage({
					role: "user",
					content: [{ type: "text", text: label.padEnd(400, "x") }],
					timestamp: Date.now() - 2000,
				});
				const assistant = fauxAssistantMessage(label.padEnd(400, "y"), { timestamp: Date.now() - 1000 });
				harness.sessionManager.appendMessage({
					...assistant,
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: { ...assistant.usage, input: 2500, totalTokens: 2500 },
				});
			}
			harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
			harness.setResponses([
				(context) => {
					summaryPrompt = context.messages
						.map((message) =>
							typeof message.content === "string"
								? message.content
								: message.content.map((part) => ("text" in part ? part.text : "")).join(""),
						)
						.join("\n");
					return fauxAssistantMessage("诊断摘要已保留");
				},
				fauxAssistantMessage("继续完成"),
			]);
			await harness.session.prompt("继续看这个窗口。");
			assert.match(summaryPrompt, /Additional focus:/);
			assert.match(summaryPrompt, /时间窗/);
			assert.match(summaryPrompt, /evidenceId/);
			const ended = harness.eventsOfType("compaction_end");
			assert.equal(ended.length, 1);
			assert.equal(ended[0]?.aborted, false);
			assert.equal(ended[0]?.result?.summary, "诊断摘要已保留");
			assert.equal(
				harness.sessionManager
					.getEntries()
					.some((entry) => entry.type === "compaction" && entry.summary === "诊断摘要已保留"),
				true,
			);
		} finally {
			harness.cleanup();
		}
	});
});
