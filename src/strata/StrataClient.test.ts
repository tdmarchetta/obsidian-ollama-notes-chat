import { Buffer } from "buffer";
import { PassThrough } from "stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatOptions, ChatStreamEvent } from "../ollama/OllamaClient";
import { runToolLoop } from "../tools/ToolLoop";
import type { Tool, ToolContext } from "../tools/VaultTools";
import { StrataClient } from "./StrataClient";
import { MAX_RESPONSE_BYTES, StrataKeys, strataEndpoint } from "./StrataConnection";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("http", () => ({ request }));
vi.mock("https", () => ({ request }));

const local = "http://127.0.0.1:8113/";
const settings = { strataBaseUrl: local, allowRemoteHost: false };
const opts: ChatOptions = { model: "test-model", messages: [{ role: "user", content: "Hi" }] };
const client = new StrataClient(settings, new StrataKeys());
const done = "data: [DONE]\n\n";
const event = (chunk: unknown) => `data: ${JSON.stringify(chunk)}\r\n\r\n`;
const choice = (delta: unknown, finish_reason: string | null = null) =>
	event({ choices: [{ index: 0, delta, finish_reason }] });

function reply(text?: string, statusCode = 200) {
	const stream = Object.assign(new PassThrough(), { statusCode });
	const end = vi.fn();
	request.mockImplementationOnce((_url, _params, callback: (s: PassThrough) => void) => {
		callback(stream);
		return { on: vi.fn(), end };
	});
	if (text !== undefined) stream.end(text);
	return { stream, body: () => JSON.parse(end.mock.calls[0]![0] as string) as unknown };
}

async function collect(options = opts): Promise<ChatStreamEvent[]> {
	const out: ChatStreamEvent[] = [];
	for await (const value of client.chatStream(options)) out.push(value);
	return out;
}

afterEach(() => vi.resetAllMocks());

describe("Strata connection", () => {
	it("accepts root and /v1 URLs without duplicating the version", () => {
		expect(strataEndpoint(` ${local} `)).toBe(`${local}v1`);
		expect(strataEndpoint(`${local}v1///`)).toBe(`${local}v1`);
		expect(strataEndpoint("https://EXAMPLE.com/proxy/")).toBe("https://example.com/proxy/v1");
		for (const invalid of ["", "missing", "file:///tmp/a", "javascript:foo", "http://x:y@host", "https://host?key=x", "https://host/#x"]) {
			expect(strataEndpoint(invalid)).toBe("");
		}
	});

	it("uses a separate secret per API root, keeping older apps session-only", () => {
		const secrets = new Map<string, string>();
		const storage = {
			setSecret(id: string, value: string) { secrets.set(id, value); },
			getSecret(id: string) { return secrets.get(id) ?? null; },
		};
		const endpoint = strataEndpoint(local);
		new StrataKeys(storage).set(endpoint, " test-key ");
		const keys = new StrataKeys(storage);
		expect(keys.get(endpoint)).toBe("test-key");
		expect(keys.get("http://127.0.0.1:8114/v1")).toBe("");
		expect(keys.get("https://127.0.0.1:8113/v1")).toBe("");
		expect(keys.get("http://127.0.0.1:8113/proxy/v1")).toBe("");
		expect(() => keys.set(endpoint, "bad\nvalue")).toThrow(/key/);
		keys.set(endpoint, "");
		expect(keys.get(endpoint)).toBe("");
		const temporary = new StrataKeys();
		temporary.set(endpoint, "example");
		expect(temporary.get(endpoint)).toBe("example");
		expect(new StrataKeys().get(endpoint)).toBe("");
	});

	it("guards every request before retrieving credentials, even after changing the privacy setting", async () => {
		const config = { strataBaseUrl: "https://example.com", allowRemoteHost: true };
		const keys = new StrataKeys();
		const get = vi.spyOn(keys, "get");
		const remote = new StrataClient(config, keys);
		config.allowRemoteHost = false;
		await expect(remote.listModels()).rejects.toThrow(/privacy setting/);
		await expect(remote.chatOnce(opts)).rejects.toThrow(/privacy setting/);
		await expect(remote.chatStream(opts).next()).rejects.toThrow(/privacy setting/);
		expect(get).not.toHaveBeenCalled();
		expect(request).not.toHaveBeenCalled();
	});

	it("keeps a turn on its original endpoint and never sends its key to a new URL", async () => {
		const config = { ...settings };
		const keys = new StrataKeys();
		const original = new StrataClient(config, keys);
		keys.set(strataEndpoint(config.strataBaseUrl), "first");
		config.strataBaseUrl = "http://localhost:8114";
		reply('{"data":[]}');
		await original.listModels();
		reply('{"data":[]}');
		await new StrataClient(config, keys).listModels();
		expect(request.mock.calls[0]![0]).toBe(local + "v1/models");
		expect(request.mock.calls[0]![1]).toHaveProperty("headers.Authorization", "Bearer first");
		expect(request.mock.calls[1]![0]).toBe(config.strataBaseUrl + "/v1/models");
		expect(request.mock.calls[1]![1]).not.toHaveProperty("headers.Authorization");
	});

	it("authenticates discovery, rewriting, and chat on the configured endpoint", async () => {
		const config = { strataBaseUrl: "https://example.com/proxy/v1/", allowRemoteHost: true };
		const keys = new StrataKeys();
		const endpoint = strataEndpoint(config.strataBaseUrl);
		keys.set(endpoint, "test-key");
		const remote = new StrataClient(config, keys);
		reply(JSON.stringify({ data: [{ id: "z" }, { id: "" }, {}, { id: "a" }] }));
		expect(await remote.testConnection()).toMatchObject({ ok: true, models: ["a", "z"] });
		expect(request.mock.calls[0]![0]).toBe(`${endpoint}/models`);
		const rewrite = reply(JSON.stringify({ choices: [{ message: { content: "Rewritten." } }] }));
		expect(await remote.chatOnce({ ...opts, temperature: 0, maxTokens: 256 })).toBe("Rewritten.");
		expect(rewrite.body()).toEqual({ ...opts, temperature: 0, max_tokens: 256, stream: false });
		const controller = new AbortController();
		const chat = reply(choice({ content: "Hello" }, "stop") + done);
		const stream = remote.chatStream({ ...opts, signal: controller.signal });
		expect((await stream.next()).value).toEqual({ type: "delta", text: "Hello" });
		await stream.return();
		expect(chat.body()).toMatchObject({ stream: true, stream_options: { include_usage: true } });
		expect(request.mock.calls[2]![1]).toMatchObject({ signal: controller.signal });
		for (const [i, args] of request.mock.calls.entries()) {
			expect(args[0]).toBe(endpoint + (i === 0 ? "/models" : "/chat/completions"));
			expect(args[1]).toMatchObject({ method: i === 0 ? "GET" : "POST", headers: { Authorization: "Bearer test-key" } });
		}
	});

	it("gives actionable authentication errors and refuses redirects without echoing the response", async () => {
		reply("private server response", 401);
		const test = await client.testConnection();
		expect(test.ok).toBe(false);
		expect(test.message).toMatch(/401.*key/i);
		expect(test.message).not.toContain("private");
		expect(request.mock.calls[0]![1]).not.toHaveProperty("headers.Authorization");
		reply("redirect", 307);
		await expect(client.chatOnce(opts)).rejects.toThrow(/307/);
		expect(request).toHaveBeenCalledTimes(2);
	});

	it("reports incorrect API endpoints and missing content", async () => {
		reply("<html>Strata</html>");
		await expect(client.listModels()).rejects.toThrow(/Invalid JSON/);
		reply("{}");
		await expect(client.listModels()).rejects.toThrow(/model list/);
		reply('{"choices":[{"message":{"reasoning_content":"hidden"}}]}');
		await expect(client.chatOnce(opts)).rejects.toThrow(/no message content/);
	});
});

describe("Strata server-sent events", () => {
	it("streams before completion, handles split UTF-8, and collects separate usage and timings", async () => {
		const { stream } = reply();
		const generator = client.chatStream(opts);
		const bytes = Buffer.from(": keep-alive\n\n" + choice({ reasoning_content: "hidden" }) + choice({ content: "📓" }));
		const cut = bytes.indexOf("📓") + 1;
		stream.write(bytes.subarray(0, cut));
		const first = generator.next();
		stream.write(bytes.subarray(cut));
		expect((await first).value).toEqual({ type: "delta", text: "📓" });
		stream.end(event({
			model: "actual", created: 100, choices: [{ delta: {}, finish_reason: "stop" }],
			timings: { prompt_ms: 30.5, predicted_ms: 200, predicted_per_second: 20 },
		}) + event({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } }) + done);
		const last = await generator.next();
		expect(last.value).toMatchObject({ type: "stats", stats: {
			model: "actual", createdAt: new Date(100000).toISOString(), doneReason: "stop",
			promptTokens: 12, completionTokens: 4, totalTokens: 16, promptEvalDurationMs: 30.5,
			evalDurationMs: 200, tokensPerSecond: 20,
		} });
		if (!last.value || last.value.type !== "stats") throw new Error("missing stats");
		expect(last.value.stats.ttftMs).toBeTypeOf("number");
		expect(last.value.stats.wallTimeMs).toBeTypeOf("number");
		expect((await generator.next()).done).toBe(true);
	});

	it("handles a final line without a newline and keeps unavailable metrics absent", async () => {
		reply(choice({ content: "answer" }, "stop").trimEnd());
		const events = await collect();
		expect(events[1]).toMatchObject({ type: "stats", stats: { model: opts.model, doneReason: "stop" } });
		expect(JSON.stringify(events)).not.toContain("promptTokens");
	});

	it("closes an unfinished response when the consumer stops reading", async () => {
		const { stream } = reply();
		const generator = client.chatStream(opts);
		stream.write(choice({ content: "partial" }));
		await generator.next();
		await generator.return();
		expect(stream.destroyed).toBe(true);
	});

	it("rejects truncated, erroneous, malformed, and oversized streams", async () => {
		reply(choice({ content: "partial" }));
		await expect(collect()).rejects.toThrow(/finish reason/);
		reply(event({ error: { message: "server error" } }) + done);
		await expect(collect()).rejects.toThrow(/error during generation/);
		reply("data: not JSON\n\n");
		await expect(collect()).rejects.toThrow(/Invalid event/);
		reply("data: " + "x".repeat(MAX_RESPONSE_BYTES));
		await expect(collect()).rejects.toThrow(/size limit/);
	});

	it("assembles, sanitizes, executes and replays tool calls with matching IDs and JSON arguments", async () => {
		const run = vi.fn(() => Promise.resolve("note"));
		const tool: Tool = {
			spec: { type: "function", function: { name: "lookup", description: "test", parameters: { type: "object", properties: {} } } },
			run,
		};
		const fragment = (part: object) => choice({ tool_calls: [{ index: 0, ...part }] });
		reply(fragment({ id: "call_xyz", function: { name: "lookup", arguments: "" } }) +
			fragment({ function: { arguments: '{"path":"ab' } }) +
			fragment({ function: { arguments: 'c","nested":{"__proto__":true}}' } }) +
			choice({}, "tool_calls") + done);
		const next = reply(choice({ content: "finished" }, "stop") + done);
		const events = [];
		for await (const e of runToolLoop({
			ollama: client, registry: new Map([["lookup", tool]]), baseMessages: opts.messages,
			model: opts.model, maxIterations: 2, ctx: {} as ToolContext,
		})) events.push(e);
		expect(run).toHaveBeenCalledWith({ path: "abc", nested: {} }, {});
		expect(next.body()).toMatchObject({ messages: [
			...opts.messages,
			{ role: "assistant", tool_calls: [{ id: "call_xyz", type: "function", function: {
				name: "lookup", arguments: '{"path":"abc","nested":{}}',
			} }] },
			{ role: "tool", tool_call_id: "call_xyz", content: "note" },
		] });
		expect(events[events.length - 2]).toEqual({ type: "delta", text: "finished" });
	});

	it("refuses tool calls when tools are disabled or arguments are malformed", async () => {
		const call = choice({ tool_calls: [{ index: 0, id: "a", function: { name: "lookup", arguments: "bad" } }] }, "tool_calls");
		reply(call + done);
		await expect(collect()).rejects.toThrow(/no usable tool calls/);
		reply(call + done);
		await expect(collect({ ...opts, tools: [{
			type: "function", function: { name: "lookup", description: "test", parameters: { type: "object", properties: {} } },
		}] })).rejects.toThrow(/invalid tool arguments/);
	});

	it("never dispatches an incomplete call, even with valid JSON arguments", async () => {
		reply(choice({ tool_calls: [{ index: 0, id: "a", function: { name: "lookup", arguments: "{}" } }] }, "length") + done);
		const tools = [{ type: "function", function: { name: "lookup", description: "test", parameters: { type: "object", properties: {} } } }] as const;
		await expect(collect({ ...opts, tools: [...tools] })).rejects.toThrow(/no answer/);
	});
});
