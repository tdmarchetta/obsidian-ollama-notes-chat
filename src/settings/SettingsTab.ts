import { App, ButtonComponent, PluginSettingTab, Setting, setIcon } from "obsidian";
import type OllamaChatPlugin from "../../main";
import {
	ContextMode,
	chatModel,
	setChatModel,
	DEFAULT_REWRITE_SYSTEM_PROMPT,
	DEFAULT_SETTINGS,
	DEFAULT_SYSTEM_PROMPT,
	FontSize,
	SlashCommand,
} from "./Settings";
import { strataEndpoint } from "../strata/StrataConnection";
import { parseBoundedInt } from "../util/parseBoundedInt";

export class OllamaChatSettingTab extends PluginSettingTab {
	private plugin: OllamaChatPlugin;
	private connectionRevision = 0;
	private modelDropdownEl: HTMLSelectElement | null = null;
	private embedderDropdownEl: HTMLSelectElement | null = null;
	private connectionStatusEl: HTMLElement | null = null;
	private ragStatusEl: HTMLElement | null = null;
	private ragProgressFillEl: HTMLElement | null = null;
	private reindexBtn: ButtonComponent | null = null;
	private unsubscribeProgress: (() => void) | null = null;

	constructor(app: App, plugin: OllamaChatPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		this.renderSettings();
	}

	private renderSettings(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.addClass("ollama-chat-settings");

		this.renderConnection(containerEl);
		this.renderGeneration(containerEl);
		this.renderTools(containerEl);
		this.renderRewrite(containerEl);
		this.renderContext(containerEl);
		this.renderRag(containerEl);
		this.renderConversations(containerEl);
		this.renderExport(containerEl);
		this.renderSlashCommands(containerEl);
		this.renderTextToSpeech(containerEl);
		this.renderAppearance(containerEl);
		this.renderSupport(containerEl);
	}

	hide(): void {
		this.connectionRevision++;
		this.unsubscribeProgress?.();
		this.unsubscribeProgress = null;
	}

	// ---------- sections ----------

	private renderOllamaUrl(container: HTMLElement, embeddingsOnly = false): void {
		new Setting(container)
			.setName(embeddingsOnly ? "Ollama embedding URL" : "Base URL")
			.setDesc(embeddingsOnly
				? "Ollama embeds notes and search queries. The chat provider receives the retrieved passages."
				: "Ollama server address including the protocol and port.")
			.addText((text) => text
				.setPlaceholder(DEFAULT_SETTINGS.baseUrl)
				.setValue(this.plugin.settings.baseUrl)
				.onChange(async (v) => {
					if (!embeddingsOnly) this.connectionRevision++;
					this.plugin.settings.baseUrl = v.trim();
					await this.plugin.saveSettings();
				}),
			);
	}

	private renderStrataConnection(container: HTMLElement): void {
		const { settings, strataKeys } = this.plugin;
		const endpoint = () => strataEndpoint(settings.strataBaseUrl);
		let refreshKey: () => void;
		new Setting(container)
			.setName("Base URL")
			.setDesc("Strata server address including the protocol and port. The /v1 suffix is optional.")
			.addText((text) => text
				.setPlaceholder(DEFAULT_SETTINGS.strataBaseUrl)
				.setValue(settings.strataBaseUrl)
				.onChange(async (v) => {
					const previous = endpoint();
					// Avoid writing URLs containing credentials or query tokens to data.json.
					settings.strataBaseUrl = strataEndpoint(v) ? v.trim() : "";
					if (endpoint() !== previous) {
						this.connectionRevision++;
						settings.strataModel = "";
						this.modelDropdownEl?.empty();
						this.modelDropdownEl?.createEl("option", { value: "", text: "Click refresh to load" });
						refreshKey();
						this.setConnectionStatus("", "neutral");
					}
					if (v.trim() && !endpoint()) {
						this.setConnectionStatus("Enter an HTTP or HTTPS server URL without credentials, query or fragment.", "err");
					}
					await this.plugin.saveSettings();
				}),
			);

		const saveKey = (value: string) => {
			try {
				strataKeys.set(endpoint(), value);
				this.connectionRevision++;
				this.setConnectionStatus("", "neutral");
				refreshKey();
			} catch (err) {
				this.setConnectionStatus(err instanceof Error ? err.message : "Could not save the key.", "err");
			}
		};
		new Setting(container)
			.setName("API key")
			.setDesc(this.app.secretStorage
				? "Stored in the app’s secret storage for this server. Use HTTPS on untrusted networks."
				: "Kept in memory until the plugin reloads. Use HTTPS on untrusted networks.")
			.addText((text) => {
				text.inputEl.type = "password";
				text.inputEl.autocomplete = "off";
				refreshKey = () => {
					text.setValue("").setDisabled(!endpoint());
					text.setPlaceholder(strataKeys.get(endpoint()) ? "Key saved" : "Enter key");
				};
				refreshKey();
				// Commit on blur or Enter, so a paste followed by Test uses the new key.
				text.inputEl.addEventListener("change", () => saveKey(text.getValue()));
			})
			.addExtraButton((button) => button
				.setIcon("trash-2")
				.setTooltip("Clear this server’s key")
				.onClick(() => saveKey("")),
			);
	}

	private renderConnection(container: HTMLElement): void {
		new Setting(container).setName("Connection").setHeading();
		this.connectionRevision++;
		const { settings } = this.plugin;
		new Setting(container)
			.setName("Chat provider")
			.setDesc("Used for chat and rewrites. Continuing a chat sends its history to the selected provider.")
			.addDropdown((dropdown) => dropdown
				.addOption("ollama", "Ollama")
				.addOption("strata", "Strata")
				.setValue(settings.provider)
				.onChange(async (value) => {
					this.connectionRevision++;
					settings.provider = value === "strata" ? "strata" : "ollama";
					await this.plugin.saveSettings();
					this.renderSettings();
				}),
			);

		if (settings.provider === "strata") this.renderStrataConnection(container);
		else this.renderOllamaUrl(container);

		new Setting(container)
			.setName("Allow data to leave this computer")
			.setDesc(
				"Off (default): only connect to a server on this computer (localhost), so your note content never leaves the machine. " +
					"On: also allow a server on another computer on your network — your note content will be sent to it.",
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.allowRemoteHost)
					.onChange(async (v) => {
						this.connectionRevision++;
						this.setConnectionStatus("", "neutral");
						this.plugin.settings.allowRemoteHost = v;
						await this.plugin.saveSettings();
					}),
			);

		const testSetting = new Setting(container)
			.setName("Test connection")
			.setDesc("Verifies the server is reachable from Obsidian.");
		testSetting.addButton((btn) =>
			btn
				.setButtonText("Test")
				.setCta()
				.onClick(async () => {
					btn.setDisabled(true);
					btn.setButtonText("Testing…");
					this.setConnectionStatus("…", "neutral");
					const revision = ++this.connectionRevision;
					try {
						const res = await this.plugin.chatClient.testConnection();
						if (revision !== this.connectionRevision) return;
						this.setConnectionStatus(res.message, res.ok ? "ok" : "err");
						if (res.ok) await this.refreshModelDropdown(res.models);
					} finally {
						btn.setDisabled(false);
						btn.setButtonText("Test");
					}
				}),
		);
		this.connectionStatusEl = testSetting.descEl.createDiv({
			cls: "ollama-chat-connection-status",
		});

		const modelSetting = new Setting(container)
			.setName("Model")
			.setDesc("Populated from the server when reachable.");
		modelSetting.addDropdown((dropdown) => {
			this.modelDropdownEl = dropdown.selectEl;
			dropdown.selectEl.empty();
			const current = chatModel(settings);
			if (current) {
				dropdown.addOption(current, current);
				dropdown.setValue(current);
			} else {
				dropdown.addOption("", "Click refresh to load");
			}
			dropdown.onChange(async (v) => {
				setChatModel(settings, v);
				await this.plugin.saveSettings();
			});
		});
		modelSetting.addExtraButton((btn) =>
			btn
				.setIcon("refresh-cw")
				.setTooltip("Refresh model list")
				.onClick(() => void this.refreshModelDropdown()),
		);

		void this.refreshModelDropdown();
	}

	private renderGeneration(container: HTMLElement): void {
		new Setting(container).setName("Generation").setHeading();

		new Setting(container)
			.setName("System prompt")
			.setDesc("Prepended to every conversation. Drop this to start fresh.")
			.setClass("ollama-chat-setting-wide")
			.addTextArea((ta) => {
				ta.setPlaceholder(DEFAULT_SYSTEM_PROMPT)
					.setValue(this.plugin.settings.systemPrompt)
					.onChange(async (v) => {
						this.plugin.settings.systemPrompt = v;
						await this.plugin.saveSettings();
					});
				ta.inputEl.rows = 5;
				ta.inputEl.addClass("ollama-chat-textarea-wide");
			});

		new Setting(container)
			.setName("Temperature")
			.setDesc("Higher = more creative, lower = more deterministic.")
			.addSlider((s) =>
				s
					.setLimits(0, 1.5, 0.1)
					.setValue(this.plugin.settings.temperature)
					.onChange(async (v) => {
						this.plugin.settings.temperature = v;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(container)
			.setName("Max tokens per response")
			.addText((text) =>
				text
					.setValue(String(this.plugin.settings.maxTokens))
					.onChange(async (v) => {
						const n = parseBoundedInt(v, 1);
						if (n === null) return;
						this.plugin.settings.maxTokens = n;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(container)
			.setName("Default model context limit (tokens)")
			.setDesc("Used for the token warning. Override per-model by editing data.json.")
			.addText((text) =>
				text
					.setValue(String(this.plugin.settings.defaultModelContextLimit))
					.onChange(async (v) => {
						const n = parseBoundedInt(v, 1);
						if (n === null) return;
						this.plugin.settings.defaultModelContextLimit = n;
						await this.plugin.saveSettings();
						this.plugin.notifyViews();
					}),
			);
	}

	private renderTools(container: HTMLElement): void {
		new Setting(container).setName("Tools").setHeading();

		new Setting(container)
			.setName("Enable tool use")
			.setDesc(
				"Let the model call vault tools (read_note, list_folder) to fetch content mid-conversation. Requires a tool-capable model (qwen2.5+, llama 3.1+). Per-note override: ai.toolsDisabled: true.",
			)
			.addToggle((t) =>
				t.setValue(this.plugin.settings.toolsEnabled).onChange(async (v) => {
					this.plugin.settings.toolsEnabled = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(container)
			.setName("Max tool iterations")
			.setDesc("Hard cap on tool-call rounds per assistant turn. Prevents runaway loops.")
			.addSlider((s) =>
				s
					.setLimits(2, 10, 1)
					.setValue(this.plugin.settings.toolsMaxIterations)
					.onChange(async (v) => {
						this.plugin.settings.toolsMaxIterations = v;
						await this.plugin.saveSettings();
					}),
			);
	}

	private renderRewrite(container: HTMLElement): void {
		new Setting(container).setName("Rewrite").setHeading();

		new Setting(container)
			.setName("Rewrite system prompt")
			.setDesc(
				"Used by the rewrite selection editor command. Independent from chat's system prompt.",
			)
			.setClass("ollama-chat-setting-wide")
			.addTextArea((ta) => {
				ta.setPlaceholder(DEFAULT_REWRITE_SYSTEM_PROMPT)
					.setValue(this.plugin.settings.rewriteSystemPrompt)
					.onChange(async (v) => {
						this.plugin.settings.rewriteSystemPrompt = v;
						await this.plugin.saveSettings();
					});
				ta.inputEl.rows = 4;
				ta.inputEl.addClass("ollama-chat-textarea-wide");
			});

		new Setting(container)
			.setName("Rewrite temperature")
			.setDesc("Lower = closer to the original; higher = more creative.")
			.addSlider((s) =>
				s
					.setLimits(0, 1.5, 0.1)
					.setValue(this.plugin.settings.rewriteTemperature)
					.onChange(async (v) => {
						this.plugin.settings.rewriteTemperature = v;
						await this.plugin.saveSettings();
					}),
			);
	}

	private renderContext(container: HTMLElement): void {
		new Setting(container).setName("Context").setHeading();

		new Setting(container)
			.setName("Default context mode")
			.addDropdown((d) =>
				d
					.addOption("none", "No context")
					.addOption("current-note", "Current note")
					.addOption("current-selection", "Current selection")
					.addOption("linked-notes", "Current + linked notes")
					.addOption("current-folder", "Current folder")
					.addOption("retrieval", "Retrieved passages")
					.setValue(this.plugin.settings.defaultContextMode)
					.onChange(async (v) => {
						this.plugin.settings.defaultContextMode = v as ContextMode;
						await this.plugin.saveSettings();
						this.plugin.notifyViews();
					}),
			);

		new Setting(container)
			.setName("Truncation limit (chars)")
			.setDesc("Context longer than this will be clipped with a warning.")
			.addText((text) =>
				text
					.setValue(String(this.plugin.settings.truncationLimit))
					.onChange(async (v) => {
						const n = parseBoundedInt(v, 1);
						if (n === null) return;
						this.plugin.settings.truncationLimit = n;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(container)
			.setName("Include frontmatter in context")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.includeFrontmatter).onChange(async (v) => {
					this.plugin.settings.includeFrontmatter = v;
					await this.plugin.saveSettings();
				}),
			);
	}

	private renderRag(container: HTMLElement): void {
		new Setting(container).setName("Retrieval").setHeading();
		if (this.plugin.settings.provider === "strata") this.renderOllamaUrl(container, true);

		const embedderSetting = new Setting(container)
			.setName("Embedder model")
			.setDesc("Model used to embed notes for retrieval. Kept separate from the chat model.");
		embedderSetting.addDropdown((dropdown) => {
			this.embedderDropdownEl = dropdown.selectEl;
			dropdown.selectEl.empty();
			const current = this.plugin.settings.embedderModel;
			if (current) {
				dropdown.addOption(current, current);
				dropdown.setValue(current);
			} else {
				dropdown.addOption("", "Click refresh to load");
			}
			dropdown.onChange(async (v) => {
				this.plugin.settings.embedderModel = v;
				await this.plugin.saveSettings();
			});
		});
		embedderSetting.addExtraButton((btn) =>
			btn
				.setIcon("refresh-cw")
				.setTooltip("Refresh model list")
				.onClick(() => void this.refreshEmbedderDropdown()),
		);
		void this.refreshEmbedderDropdown();

		new Setting(container)
			.setName("Top-k passages")
			.setDesc("How many excerpts to retrieve per query.")
			.addSlider((s) =>
				s
					.setLimits(1, 15, 1)
					.setValue(this.plugin.settings.ragTopK)
					.onChange(async (v) => {
						this.plugin.settings.ragTopK = v;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(container)
			.setName("Chunk size (chars)")
			.addText((t) =>
				t.setValue(String(this.plugin.settings.ragChunkSize)).onChange(async (v) => {
					const n = parseBoundedInt(v, 100);
					if (n === null) return;
					this.plugin.settings.ragChunkSize = n;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(container)
			.setName("Chunk overlap (chars)")
			.addText((t) =>
				t.setValue(String(this.plugin.settings.ragChunkOverlap)).onChange(async (v) => {
					const n = parseBoundedInt(v, 0);
					if (n === null) return;
					this.plugin.settings.ragChunkOverlap = n;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(container)
			.setName("Auto-index on load")
			.setDesc("Walk the vault at startup and embed any changed notes.")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.ragAutoIndex).onChange(async (v) => {
					this.plugin.settings.ragAutoIndex = v;
					await this.plugin.saveSettings();
				}),
			);

		const reindexSetting = new Setting(container)
			.setName("Reindex vault")
			.setDesc("Rebuild the entire embeddings index from scratch.");
		reindexSetting.addButton((btn) => {
			this.reindexBtn = btn;
			btn
				.setButtonText(this.plugin.indexer?.isRunning() ? "Cancel" : "Reindex")
				.setCta()
				.onClick(() => {
					if (this.plugin.indexer?.isRunning()) {
						this.plugin.indexer.cancel();
					} else {
						void this.plugin.indexer?.reindexAll();
					}
				});
		});

		const statusRow = container.createDiv({ cls: "ollama-chat-rag-status-row" });
		this.ragStatusEl = statusRow.createDiv({ cls: "ollama-chat-rag-status" });
		const progressBar = statusRow.createDiv({ cls: "ollama-chat-rag-progress-bar" });
		this.ragProgressFillEl = progressBar.createDiv({ cls: "ollama-chat-rag-progress-fill" });

		this.renderRagStatus();
		this.unsubscribeProgress?.();
		this.unsubscribeProgress = this.plugin.indexer?.onProgress(() => this.renderRagStatus()) ?? null;
	}

	private renderRagStatus(): void {
		if (!this.ragStatusEl || !this.ragProgressFillEl) return;
		const stats = this.plugin.vectorStore?.stats() ?? { notes: 0, chunks: 0 };
		const progress = this.plugin.indexer?.getProgress() ?? {
			phase: "idle" as const,
			indexed: 0,
			total: 0,
		};
		let line = `Indexed ${stats.notes.toLocaleString()} notes · ${stats.chunks.toLocaleString()} chunks`;
		let pct = 0;
		if (progress.phase === "scanning") {
			line = "Scanning vault…";
		} else if (progress.phase === "embedding" && progress.total > 0) {
			pct = progress.indexed / progress.total;
			const pctStr = (pct * 100).toFixed(1);
			line = `Embedding ${progress.indexed.toLocaleString()} / ${progress.total.toLocaleString()} notes (${pctStr}%)`;
		} else if (progress.phase === "saving") {
			line = "Saving index…";
			pct = 1;
		} else if (progress.error) {
			line = `Error: ${progress.error}`;
		}
		this.ragStatusEl.setText(line);
		this.ragProgressFillEl.setCssProps({ "--ollama-chat-rag-progress": `${Math.min(1, pct) * 100}%` });
		if (this.reindexBtn) {
			const running = this.plugin.indexer?.isRunning() ?? false;
			this.reindexBtn.setButtonText(running ? "Cancel" : "Reindex");
		}
	}

	private async refreshEmbedderDropdown(preloaded?: string[]): Promise<void> {
		if (!this.embedderDropdownEl) return;
		let models = preloaded;
		if (!models) {
			try {
				models = await this.plugin.ollama.listModels();
			} catch {
				return;
			}
		}
		const current = this.plugin.settings.embedderModel;
		this.embedderDropdownEl.empty();
		if (models.length === 0) {
			this.embedderDropdownEl.createEl("option", { value: "", text: "(No models installed)" });
			return;
		}
		for (const m of models) {
			this.embedderDropdownEl.createEl("option", { value: m, text: m });
		}
		if (current && models.includes(current)) {
			this.embedderDropdownEl.value = current;
		} else if (current) {
			// Keep the user's chosen value even if not in the current list.
			this.embedderDropdownEl.createEl("option", { value: current, text: current });
			this.embedderDropdownEl.value = current;
		} else {
			this.embedderDropdownEl.value = "";
		}
	}

	private renderConversations(container: HTMLElement): void {
		new Setting(container).setName("Conversations").setHeading();

		new Setting(container)
			.setName("Save folder")
			.setDesc("Folder inside the vault where saved conversations land.")
			.addText((text) =>
				text
					.setPlaceholder("Chats")
					.setValue(this.plugin.settings.saveFolder)
					.onChange(async (v) => {
						this.plugin.settings.saveFolder = v.trim() || "Chats";
						await this.plugin.saveSettings();
					}),
			);

		new Setting(container)
			.setName("Filename template")
			.setDesc("Supports {{date}}, {{time}}, {{title}}.")
			.addText((text) =>
				text
					.setValue(this.plugin.settings.filenameTemplate)
					.onChange(async (v) => {
						this.plugin.settings.filenameTemplate = v;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(container)
			.setName("Auto-save frequency (messages)")
			.setDesc("Set to 0 to disable.")
			.addText((text) =>
				text
					.setValue(String(this.plugin.settings.autoSaveEvery))
					.onChange(async (v) => {
						const n = parseBoundedInt(v, 0);
						if (n === null) return;
						this.plugin.settings.autoSaveEvery = n;
						await this.plugin.saveSettings();
					}),
			);
	}

	private renderExport(container: HTMLElement): void {
		new Setting(container).setName("Export").setHeading();

		new Setting(container)
			.setName("Export folder")
			.setDesc("Vault folder where exported files will be created.")
			.addText((t) =>
				t
					.setPlaceholder("Chats")
					.setValue(this.plugin.settings.exportFolder)
					.onChange(async (v) => {
						this.plugin.settings.exportFolder = v.trim() || "Chats";
						await this.plugin.saveSettings();
					}),
			);

		new Setting(container)
			.setName("Default export format")
			.setDesc("Pre-selects the format when opening the export modal.")
			.addDropdown((d) =>
				d
					.addOption("md", "Markdown")
					.addOption("json", "JSON")
					.setValue(this.plugin.settings.exportDefaultFormat)
					.onChange(async (v) => {
						this.plugin.settings.exportDefaultFormat = v as "md" | "json";
						await this.plugin.saveSettings();
					}),
			);
	}

	private renderSlashCommands(container: HTMLElement): void {
		new Setting(container).setName("Slash commands").setHeading();

		const listEl = container.createDiv({ cls: "ollama-chat-slash-list" });
		const redraw = () => {
			listEl.empty();
			for (const [idx, cmd] of this.plugin.settings.slashCommands.entries()) {
				this.renderSlashRow(listEl, idx, cmd, redraw);
			}
		};
		redraw();

		new Setting(container).addButton((btn) =>
			btn
				.setButtonText("Add command")
				.onClick(async () => {
					this.plugin.settings.slashCommands.push({ name: "new", template: "" });
					await this.plugin.saveSettings();
					redraw();
				}),
		);
	}

	private renderSlashRow(
		container: HTMLElement,
		idx: number,
		cmd: SlashCommand,
		redraw: () => void,
	): void {
		const row = container.createDiv({ cls: "ollama-chat-slash-row" });
		const nameWrap = row.createDiv({ cls: "ollama-chat-slash-name" });
		nameWrap.createSpan({ text: "/", cls: "ollama-chat-slash-slash" });
		const nameInput = nameWrap.createEl("input", {
			type: "text",
			cls: "ollama-chat-slash-name-input",
		});
		nameInput.value = cmd.name;
		nameInput.addEventListener("change", () => {
			const target = this.plugin.settings.slashCommands[idx];
			if (!target) return;
			target.name = nameInput.value.trim() || cmd.name;
			void this.plugin.saveSettings();
		});

		const templateInput = row.createEl("textarea", {
			cls: "ollama-chat-slash-template",
			attr: { rows: "2", placeholder: "Template — use {{input}} for user text" },
		});
		templateInput.value = cmd.template;
		templateInput.addEventListener("change", () => {
			const target = this.plugin.settings.slashCommands[idx];
			if (!target) return;
			target.template = templateInput.value;
			void this.plugin.saveSettings();
		});

		const delBtn = row.createEl("button", { cls: "ollama-chat-slash-del clickable-icon" });
		setIcon(delBtn, "trash-2");
		delBtn.setAttr("aria-label", `Delete /${cmd.name}`);
		delBtn.addEventListener("click", () => {
			this.plugin.settings.slashCommands.splice(idx, 1);
			void this.plugin.saveSettings();
			redraw();
		});
	}

	private renderTextToSpeech(container: HTMLElement): void {
		new Setting(container).setName("Text-to-speech").setHeading();

		new Setting(container)
			.setName("Enable text-to-speech")
			.setDesc(
				"Show a speaker button on each assistant response. Click to read the response aloud using your system voice. Uses the browser's built-in speech synthesis — no network, no API keys.",
			)
			.addToggle((t) =>
				t.setValue(this.plugin.settings.enableTts).onChange(async (v) => {
					this.plugin.settings.enableTts = v;
					await this.plugin.saveSettings();
					this.plugin.notifyViews();
				}),
			);
	}

	private renderAppearance(container: HTMLElement): void {
		new Setting(container).setName("Appearance").setHeading();

		new Setting(container)
			.setName("Compact mode")
			.addToggle((t) =>
				t.setValue(this.plugin.settings.compactMode).onChange(async (v) => {
					this.plugin.settings.compactMode = v;
					await this.plugin.saveSettings();
					this.plugin.notifyViews();
				}),
			);

		new Setting(container)
			.setName("Font size")
			.addDropdown((d) =>
				d
					.addOption("inherit", "Inherit")
					.addOption("small", "Small")
					.addOption("medium", "Medium")
					.addOption("large", "Large")
					.setValue(this.plugin.settings.fontSize)
					.onChange(async (v) => {
						this.plugin.settings.fontSize = v as FontSize;
						await this.plugin.saveSettings();
						this.plugin.notifyViews();
					}),
			);
	}

	private renderSupport(container: HTMLElement): void {
		new Setting(container).setName("Support development").setHeading();

		const blurb = container.createEl("p", { cls: "ollama-chat-support-blurb" });
		blurb.setText(
			"This plugin is free and open source. If it makes your notes more useful, consider buying me a coffee — it keeps the lights on and the models purring.",
		);

		const setting = new Setting(container)
			.setName("Ollama notes chat — enjoying it?")
			.setDesc("Buy me a coffee — one-time or recurring support.");

		const btn = setting.controlEl.createEl("button", {
			cls: "mod-cta ollama-chat-donate-btn",
			attr: { "aria-label": "Buy me a coffee donation" },
		});
		setIcon(btn.createSpan({ cls: "ollama-chat-donate-icon" }), "heart");
		btn.createSpan({ text: "Buy me a coffee" });
		btn.addEventListener("click", () => {
			window.open("https://buymeacoffee.com/tdmarchetta", "_blank", "noopener,noreferrer");
		});
	}

	// ---------- helpers ----------

	private setConnectionStatus(msg: string, kind: "ok" | "err" | "neutral"): void {
		if (!this.connectionStatusEl) return;
		this.connectionStatusEl.empty();
		this.connectionStatusEl.removeClass(
			"ollama-conn-ok",
			"ollama-conn-err",
			"ollama-conn-neutral",
		);
		this.connectionStatusEl.addClass(`ollama-conn-${kind}`);
		this.connectionStatusEl.setText(msg);
	}

	private async refreshModelDropdown(preloaded?: string[]): Promise<void> {
		if (!this.modelDropdownEl) return;
		const revision = ++this.connectionRevision;
		let models = preloaded;
		if (!models) {
			try {
				models = await this.plugin.chatClient.listModels();
			} catch {
				return;
			}
		}
		if (revision !== this.connectionRevision) return;
		const current = chatModel(this.plugin.settings);
		this.modelDropdownEl.empty();
		if (models.length === 0) {
			this.modelDropdownEl.createEl("option", { value: "", text: "(No models installed)" });
			return;
		}
		for (const m of models) {
			this.modelDropdownEl.createEl("option", { value: m, text: m });
		}
		if (current && models.includes(current)) {
			this.modelDropdownEl.value = current;
		} else {
			// models is non-empty here (the length === 0 branch returned above).
			const first = models[0] ?? "";
			this.modelDropdownEl.value = first;
			setChatModel(this.plugin.settings, first);
			await this.plugin.saveSettings();
		}
	}
}
