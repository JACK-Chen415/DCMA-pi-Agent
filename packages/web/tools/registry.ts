import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

/** Where a model-visible tool came from. */
export type ToolOrigin = "industrial" | "extension" | "mcp";

export interface RegisteredTool {
	name: string;
	label: string;
	description: string;
	parameters: ToolDefinition["parameters"];
	origin: ToolOrigin;
	/** MCP server name for tools whose namespace is `mcp__<server>`. */
	server?: string;
	/** Present for tools this process registered itself; extension/MCP tools are described only. */
	definition?: ToolDefinition;
}

export interface ToolDescription {
	name: string;
	label: string;
	description: string;
	parameters: ToolDefinition["parameters"];
	origin: ToolOrigin;
	server?: string;
}

/**
 * A session-independent view of the tools the agent may call. Industrial tools are
 * registered explicitly; tools contributed by pi extensions and MCP servers are
 * absorbed from the live session after `bindExtensions()`.
 */
export class ToolRegistry {
	private readonly entries = new Map<string, RegisteredTool>();

	register(definition: ToolDefinition, origin: ToolOrigin = "industrial", server?: string): void {
		if (this.entries.has(definition.name)) throw new Error(`工具名称重复：${definition.name}`);
		this.entries.set(definition.name, {
			name: definition.name,
			label: definition.label,
			description: definition.description,
			parameters: definition.parameters,
			origin,
			...(server ? { server } : {}),
			definition,
		});
	}

	registerAll(definitions: readonly ToolDefinition[], origin: ToolOrigin = "industrial"): void {
		for (const definition of definitions) this.register(definition, origin);
	}

	/**
	 * Copy tools that the live session exposes. Existing entries keep their detailed
	 * definition; new names (extension tools and MCP tools) are added with the schema the
	 * session reports. Built-in pi tools are never absorbed because the web agent does not
	 * expose them.
	 */
	absorbSessionTools(
		tools: ReadonlyArray<{
			name: string;
			description: string;
			parameters: ToolDefinition["parameters"];
			namespace?: { name: string };
			sourceInfo?: { source?: string };
		}>,
		activeNames: ReadonlySet<string>,
	): string[] {
		const added: string[] = [];
		for (const tool of tools) {
			if (this.entries.has(tool.name) || !activeNames.has(tool.name)) continue;
			if (tool.sourceInfo?.source === "builtin") continue;
			const mcpServer = tool.namespace?.name.startsWith("mcp__")
				? tool.namespace.name.slice("mcp__".length)
				: undefined;
			this.entries.set(tool.name, {
				name: tool.name,
				label: tool.name,
				description: tool.description,
				parameters: tool.parameters,
				origin: mcpServer ? "mcp" : "extension",
				...(mcpServer ? { server: mcpServer } : {}),
			});
			added.push(tool.name);
		}
		return added;
	}

	get(name: string): RegisteredTool | undefined {
		return this.entries.get(name);
	}

	names(): string[] {
		return [...this.entries.keys()];
	}

	/** Definitions this process can pass to `createAgentSession`. Absorbed tools have none. */
	definitions(): ToolDefinition[] {
		return [...this.entries.values()].flatMap((entry) => (entry.definition ? [entry.definition] : []));
	}

	describe(): ToolDescription[] {
		return [...this.entries.values()].map(({ name, label, description, parameters, origin, server }) => ({
			name,
			label,
			description,
			parameters,
			origin,
			...(server ? { server } : {}),
		}));
	}

	get size(): number {
		return this.entries.size;
	}
}
