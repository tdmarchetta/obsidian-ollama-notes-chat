import { Buffer } from "buffer";
import { createHash } from "crypto";
import { request as httpRequest, type IncomingMessage } from "http";
import { request as httpsRequest } from "https";
import { type App, requireApiVersion } from "obsidian";
import { requireEgressAllowed } from "../util/loopback";

/** Accept a server root or a versioned API root, including reverse proxy paths. */
export function strataEndpoint(input: string): string {
	try {
		if (!/^https?:\/\//i.test(input.trim())) return "";
		const url = new URL(input.trim());
		if (url.username || url.password || url.href.includes("?") || url.href.includes("#")) return "";
		const root = url.href.replace(/\/+$/, "");
		return root.endsWith("/v1") ? root : `${root}/v1`;
	} catch {
		return "";
	}
}

// Never copy a key to data.json or forward it after a server URL change.
// Older desktop versions lack SecretStorage, so retain keys only until unload.
export class StrataKeys {
	readonly persistent: boolean;
	private readonly storage: {
		get(id: string): string | null | undefined;
		set(id: string, value: string): void;
	};

	constructor(app?: App) {
		if (requireApiVersion("1.11.4") && app?.secretStorage) {
			const storage = app.secretStorage;
			this.storage = {
				get: id => storage.getSecret(id),
				set: (id, value) => storage.setSecret(id, value),
			};
			this.persistent = true;
		} else {
			this.storage = new Map<string, string>();
			this.persistent = false;
		}
	}

	private id(endpoint: string): string {
		return "ollama-notes-chat-strata-" + createHash("sha256").update(endpoint).digest("hex").slice(0, 32);
	}

	get(endpoint: string): string {
		if (!endpoint) return "";
		return this.storage.get(this.id(endpoint)) ?? "";
	}

	set(endpoint: string, key: string): void {
		if (!endpoint) throw new Error("Enter a valid server URL before setting an API key.");
		const value = key.trim();
		if (value && !/^[\x21-\x7e]+$/.test(value)) throw new Error("Enter only the API key, without spaces.");
		this.storage.set(this.id(endpoint), value);
	}
}

// The standalone engine has browser CORS disabled by default. Obsidian desktop's
// built-in HTTP streams preserve live SSE and cancellation without requiring a
// server change. No automatic redirects, cookies, or third-party dependencies.
export async function strataRequest(
	endpoint: string,
	allowRemoteHost: boolean,
	keys: StrataKeys,
	payload?: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<IncomingMessage> {
	if (!endpoint) throw new Error("Set a valid HTTP or HTTPS URL for Strata in settings.");
	requireEgressAllowed(endpoint, allowRemoteHost);
	const key = keys.get(endpoint);
	const path = payload ? "/chat/completions" : "/models";
	const body = payload ? JSON.stringify(payload) : undefined;
	const headers: Record<string, string> = {
		Accept: payload?.stream ? "text/event-stream" : "application/json",
	};
	if (key) headers.Authorization = `Bearer ${key}`;
	if (body) {
		headers["Content-Type"] = "application/json";
		headers["Content-Length"] = String(Buffer.byteLength(body));
	}
	const request = endpoint.startsWith("https:") ? httpsRequest : httpRequest;
	const response = await new Promise<IncomingMessage>((resolve, reject) => {
		const req = request(endpoint + path, {
			method: body ? "POST" : "GET",
			headers,
			signal,
			// Allow long prompt evaluation, but never leave a connection test hanging.
			timeout: body ? 600_000 : 15_000,
		}, resolve);
		req.on("error", reject);
		req.on("timeout", () => req.destroy(new Error("The Strata server timed out.")));
		req.end(body);
	});
	const status = response.statusCode ?? 0;
	if (status < 200 || status >= 300) {
		response.destroy();
		if (status === 401 || status === 403) {
			throw new Error(`Strata rejected access (HTTP ${status}). Check the API key in settings.`);
		}
		throw new Error(`Strata ${path} returned HTTP ${status}. Check the server URL and model.`);
	}
	return response;
}

export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export async function readStrataJson(response: IncomingMessage): Promise<unknown> {
	let text = "";
	let bytes = 0;
	response.setEncoding("utf8");
	for await (const part of response) {
		bytes += Buffer.byteLength(part as string);
		if (bytes > MAX_RESPONSE_BYTES) throw new Error("Strata response exceeded the size limit.");
		text += part as string;
	}
	try {
		return JSON.parse(text) as unknown;
	} catch {
		throw new Error("Invalid JSON from Strata. Check that the URL points to the API server.");
	}
}
