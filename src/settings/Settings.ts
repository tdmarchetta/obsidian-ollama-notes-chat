import { isLoopbackUrl } from "../util/loopback";

export type ContextMode = "none" | "current-note" | "current-selection" | "linked-notes" | "current-folder" | "retrieval";

export type FontSize = "inherit" | "small" | "medium" | "large";
export type ChatProvider = "ollama" | "strata";

export interface SlashCommand {
	name: string;
	template: string;
}

export interface ModelContextLimit {
	model: string;
	limit: number;
}

export interface OllamaChatSettings {
	provider: ChatProvider;
	strataBaseUrl: string;
	strataModel: string;
	// The original URL and model stay with Ollama, including its embedder.
	baseUrl: string;
	// When false (default), the plugin refuses to connect to anything but this
	// computer's loopback interface — note content never leaves the machine.
	// Turn on to reach an Ollama server on another machine on the LAN.
	allowRemoteHost: boolean;
	model: string;
	systemPrompt: string;
	temperature: number;
	maxTokens: number;
	modelContextLimits: ModelContextLimit[];
	defaultContextMode: ContextMode;
	truncationLimit: number;
	includeFrontmatter: boolean;
	saveFolder: string;
	filenameTemplate: string;
	autoSaveEvery: number;
	slashCommands: SlashCommand[];
	compactMode: boolean;
	fontSize: FontSize;
	defaultModelContextLimit: number;
	embedderModel: string;
	ragTopK: number;
	ragChunkSize: number;
	ragChunkOverlap: number;
	ragAutoIndex: boolean;
	rewriteSystemPrompt: string;
	rewriteTemperature: number;
	toolsEnabled: boolean;
	toolsMaxIterations: number;
	exportFolder: string;
	exportDefaultFormat: "md" | "json";
	enableTts: boolean;
}

export const DEFAULT_SYSTEM_PROMPT =
	"You are a helpful assistant working with the user's Obsidian notes. " +
	"When the user provides a note as context, answer questions about it, summarize it, expand on it, or edit it as requested. " +
	"Obsidian syntax like [[wikilinks]], #tags, and ^block-refs can appear — treat them as references to other notes and preserve them unchanged when quoting. " +
	"Respond in markdown so it renders nicely.";

export const DEFAULT_REWRITE_SYSTEM_PROMPT =
	"You are a copy editor. Rewrite the user's text for clarity and concision while preserving meaning, tone, and any Obsidian syntax (wikilinks, tags, block refs). Return ONLY the rewritten text — no explanations, no markdown code fences.";

export const DEFAULT_SETTINGS: OllamaChatSettings = {
	provider: "ollama",
	strataBaseUrl: "http://127.0.0.1:8080",
	strataModel: "",
	baseUrl: "http://localhost:11434",
	allowRemoteHost: false,
	model: "",
	systemPrompt: DEFAULT_SYSTEM_PROMPT,
	temperature: 0.7,
	maxTokens: 2048,
	modelContextLimits: [],
	defaultContextMode: "current-note",
	truncationLimit: 16000,
	includeFrontmatter: true,
	saveFolder: "Chats",
	filenameTemplate: "{{date}} — {{title}}",
	autoSaveEvery: 0,
	slashCommands: [
		{
			name: "summarize",
			template: "Summarize the note in 3-5 concise bullet points.",
		},
		{
			name: "expand",
			template: "Expand the following idea with more detail, examples, and structure:\n\n{{input}}",
		},
		{
			name: "rewrite",
			template: "Rewrite the following for clarity and concision, preserving meaning:\n\n{{input}}",
		},
		{
			name: "brainstorm",
			template: "Brainstorm 8-10 diverse ideas related to:\n\n{{input}}",
		},
	],
	compactMode: false,
	fontSize: "inherit",
	defaultModelContextLimit: 8192,
	embedderModel: "nomic-embed-text",
	ragTopK: 5,
	ragChunkSize: 800,
	ragChunkOverlap: 100,
	ragAutoIndex: true,
	rewriteSystemPrompt: DEFAULT_REWRITE_SYSTEM_PROMPT,
	rewriteTemperature: 0.3,
	toolsEnabled: false,
	toolsMaxIterations: 5,
	exportFolder: "Chats",
	exportDefaultFormat: "md",
	enableTts: true,
};

export function mergeSettings(
	partial: Partial<OllamaChatSettings> | null | undefined,
): OllamaChatSettings {
	if (!partial) return { ...DEFAULT_SETTINGS };
	const merged: OllamaChatSettings = {
		...DEFAULT_SETTINGS,
		...partial,
		provider: partial.provider === "strata" ? "strata" : "ollama",
		slashCommands: partial.slashCommands ?? DEFAULT_SETTINGS.slashCommands,
		modelContextLimits:
			partial.modelContextLimits ?? DEFAULT_SETTINGS.modelContextLimits,
	};
	// Grandfather existing remote setups: if we're upgrading from a version
	// that predates the egress flag (`allowRemoteHost` absent) and the saved
	// server is already non-local, keep it working instead of silently blocking
	// the user's configured LAN host. Fresh installs keep the private default.
	if (
		partial.allowRemoteHost === undefined &&
		typeof partial.baseUrl === "string" &&
		!isLoopbackUrl(partial.baseUrl)
	) {
		merged.allowRemoteHost = true;
	}
	return merged;
}

export function chatModel(settings: OllamaChatSettings): string {
	return settings.provider === "strata" ? settings.strataModel : settings.model;
}

export function setChatModel(settings: OllamaChatSettings, model: string): void {
	if (settings.provider === "strata") settings.strataModel = model;
	else settings.model = model;
}

export function contextLimitForModel(
	settings: OllamaChatSettings,
	model: string,
): number {
	const entry = settings.modelContextLimits.find((m) => m.model === model);
	return entry?.limit ?? settings.defaultModelContextLimit;
}
