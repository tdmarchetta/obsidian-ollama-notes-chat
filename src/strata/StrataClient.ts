import type { ChatClient, ChatMessage, ChatOptions, ChatStreamEvent, TestConnectionResult } from "../ollama/OllamaClient";
import type { OllamaChatSettings } from "../settings/Settings";
import { readStrataJson, strataEndpoint, strataRequest, type StrataKeys } from "./StrataConnection";
import { readStrataStream } from "./StrataStream";

function wireMessage(message: ChatMessage) {
	if (!message.tool_calls?.length) return message;
	return {
		...message,
		tool_calls: message.tool_calls.map((call) => ({
			id: call.id,
			type: "function",
			function: {
				name: call.function.name,
				arguments: JSON.stringify(call.function.arguments),
			},
		})),
	};
}

function payload(opts: ChatOptions, stream: boolean) {
	return {
		model: opts.model,
		messages: opts.messages.map(wireMessage),
		temperature: opts.temperature ?? 0.7,
		max_tokens: opts.maxTokens ?? 2048,
		tools: opts.tools?.length ? opts.tools : undefined,
		stream,
		stream_options: stream ? { include_usage: true } : undefined,
	};
}

export class StrataClient implements ChatClient {
	// Pin the destination for a whole chat turn, including every tool round.
	// Recheck privacy settings and read the endpoint's current key on each call.
	private readonly endpoint: string;

	constructor(
		private readonly settings: Pick<OllamaChatSettings, "strataBaseUrl" | "allowRemoteHost">,
		private readonly keys: StrataKeys,
	) {
		this.endpoint = strataEndpoint(settings.strataBaseUrl);
	}

	async listModels(): Promise<string[]> {
		const res = await strataRequest(this.endpoint, this.settings.allowRemoteHost, this.keys);
		const body = await readStrataJson(res) as { data?: { id?: string }[] };
		if (!Array.isArray(body?.data)) throw new Error("Invalid Strata model list. Check the API URL.");
		return body.data.map((m) => m?.id)
			.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
			.sort((a, b) => a.localeCompare(b));
	}

	async testConnection(): Promise<TestConnectionResult> {
		try {
			const models = await this.listModels();
			return { ok: true, models, message: `Connected — ${models.length} model${models.length === 1 ? "" : "s"} available.` };
		} catch (err) {
			return { ok: false, message: err instanceof Error ? err.message : String(err) };
		}
	}

	async chatOnce(opts: ChatOptions): Promise<string> {
		const res = await strataRequest(this.endpoint, this.settings.allowRemoteHost, this.keys, payload(opts, false), opts.signal);
		const body = await readStrataJson(res) as { choices?: Array<{ message?: { content?: string } }> };
		const content = body?.choices?.[0]?.message?.content;
		if (typeof content !== "string" || !content.trim()) throw new Error("Strata returned no message content.");
		return content;
	}

	async *chatStream(opts: ChatOptions): AsyncGenerator<ChatStreamEvent, void, void> {
		const startedAt = performance.now();
		const res = await strataRequest(this.endpoint, this.settings.allowRemoteHost, this.keys, payload(opts, true), opts.signal);
		yield* readStrataStream(res, opts.model, startedAt, !!opts.tools?.length);
	}
}
