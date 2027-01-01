import { Buffer } from "buffer";
import type { IncomingMessage } from "http";
import { parseToolCall, type ChatStats, type ChatStreamEvent, type ParsedToolCall } from "../ollama/OllamaClient";
import { MAX_RESPONSE_BYTES } from "./StrataConnection";

interface ToolFragment {
	index: number;
	id?: string;
	function?: { name?: string; arguments?: string };
}

interface StrataChunk {
	error?: unknown;
	model?: string;
	created?: number;
	choices?: Array<{
		delta?: { content?: string; tool_calls?: ToolFragment[] };
		finish_reason?: string;
	}>;
	usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
	timings?: { prompt_ms?: number; predicted_ms?: number; predicted_per_second?: number };
}

// Strata sends one JSON data line per event, interleaved with SSE keep-alives.
// Node's UTF-8 decoder preserves multibyte characters split across TCP reads.
async function* dataLines(response: IncomingMessage): AsyncGenerator<string> {
	response.setEncoding("utf8");
	let pending = "";
	let bytes = 0;
	for await (const part of response) {
		const text = part as string;
		let start = 0;
		while (start < text.length) {
			const nl = text.indexOf("\n", start);
			const fragment = text.slice(start, nl === -1 ? text.length : nl);
			bytes += Buffer.byteLength(fragment);
			if (bytes > MAX_RESPONSE_BYTES) throw new Error("Strata stream line exceeded the size limit.");
			pending += fragment;
			if (nl === -1) break;
			if (pending.startsWith("data:")) yield pending.slice(5).trim();
			pending = "";
			bytes = 0;
			start = nl + 1;
		}
	}
	if (pending.startsWith("data:")) yield pending.slice(5).trim();
}

interface PendingCall {
	id: string;
	name: string;
	args: string;
}

function completeCall(call: PendingCall): ParsedToolCall {
	let args: unknown;
	try {
		args = JSON.parse(call.args) as unknown;
	} catch {
		throw new Error("Strata returned invalid tool arguments.");
	}
	if (!args || typeof args !== "object" || Array.isArray(args)) {
		throw new Error("Strata tool arguments must be a JSON object.");
	}
	const parsed = parseToolCall({
		function: { name: call.name, arguments: args as Record<string, unknown> },
	});
	if (!parsed || !call.id || call.id.length > 256) throw new Error("Invalid Strata tool call.");
	return { ...parsed, id: call.id };
}

function metric(value: number | undefined): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export async function* readStrataStream(
	response: IncomingMessage,
	model: string,
	startedAt: number,
	toolsEnabled: boolean,
): AsyncGenerator<ChatStreamEvent, void, void> {
	const calls = new Map<number, PendingCall>();
	let callSize = 0;
	let finish = "";
	let ttftMs: number | undefined;
	let usage: StrataChunk["usage"];
	let timings: StrataChunk["timings"];
	let createdAt = new Date().toISOString();
	for await (const line of dataLines(response)) {
		if (!line) continue;
		if (line === "[DONE]") break;
		let chunk: StrataChunk;
		try {
			chunk = JSON.parse(line) as StrataChunk;
		} catch {
			throw new Error("Invalid event from the Strata chat stream.");
		}
		if (!chunk || chunk.error) throw new Error("Strata reported an error during generation.");
		if (typeof chunk.model === "string") model = chunk.model;
		if (typeof chunk.created === "number" && Number.isFinite(new Date(chunk.created * 1000).getTime())) {
			createdAt = new Date(chunk.created * 1000).toISOString();
		}
		// With include_usage, token counts arrive AFTER the finish_reason chunk.
		usage = chunk.usage ?? usage;
		timings = chunk.timings ?? timings;
		const choice = chunk.choices?.[0];
		if (typeof choice?.finish_reason === "string") finish = choice.finish_reason;
		const delta = choice?.delta;
		if (typeof delta?.content === "string" && delta.content) {
			ttftMs ??= performance.now() - startedAt;
			yield { type: "delta", text: delta.content };
		}
		if (!toolsEnabled || !Array.isArray(delta?.tool_calls)) continue;
		for (const part of delta.tool_calls) {
			if (!Number.isSafeInteger(part.index) || part.index < 0 || part.index >= 128) {
				throw new Error("Invalid Strata tool call index.");
			}
			const call = calls.get(part.index) ?? { id: "", name: "", args: "" };
			const id = part.id ?? "";
			const name = part.function?.name ?? "";
			const args = part.function?.arguments ?? "";
			if (typeof id !== "string" || typeof name !== "string" || typeof args !== "string") {
				throw new Error("Invalid Strata tool fragment.");
			}
			callSize += Buffer.byteLength(id) + Buffer.byteLength(name) + Buffer.byteLength(args);
			if (callSize > MAX_RESPONSE_BYTES) throw new Error("Strata tool calls exceeded the size limit.");
			call.id += id;
			call.name += name;
			call.args += args;
			calls.set(part.index, call);
		}
	}
	// A truncated call may have syntactically valid arguments. Only execute calls
	// when the engine explicitly confirms it finished generating the entire batch.
	if (!finish) throw new Error("Strata stream ended before a finish reason was received.");
	if (finish === "tool_calls") {
		if (!calls.size) throw new Error("Strata returned no usable tool calls.");
		const parsed = Array.from(calls.values(), completeCall);
		if (new Set(parsed.map((c) => c.id)).size !== parsed.length) throw new Error("Duplicate Strata tool ID.");
		yield { type: "tool_calls", calls: parsed };
	} else if (ttftMs === undefined) {
		throw new Error("Strata returned no answer. Check the model and response token limit.");
	}
	const promptTokens = metric(usage?.prompt_tokens);
	const completionTokens = metric(usage?.completion_tokens);
	const total = promptTokens !== undefined && completionTokens !== undefined
		? promptTokens + completionTokens : undefined;
	const stats: ChatStats = {
		model, createdAt, doneReason: finish,
		promptTokens, completionTokens,
		totalTokens: metric(usage?.total_tokens) ?? total,
		promptEvalDurationMs: metric(timings?.prompt_ms),
		evalDurationMs: metric(timings?.predicted_ms),
		tokensPerSecond: metric(timings?.predicted_per_second),
		ttftMs, wallTimeMs: performance.now() - startedAt,
	};
	yield { type: "stats", stats };
}
