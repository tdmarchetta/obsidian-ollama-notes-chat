import {
	ItemView,
	MarkdownRenderer,
	MarkdownView,
	Menu,
	Notice,
	WorkspaceLeaf,
	setIcon,
	setTooltip,
} from "obsidian";
import type OllamaChatPlugin from "../../main";
import { Conversation, Message, ToolCall, messageLabel } from "../chat/Conversation";
import { buildContext, describeActiveOverride, getPerNoteOverride } from "../context/NoteContext";
import { ChatMessage } from "../ollama/OllamaClient";
import { ContextMode, chatModel, contextLimitForModel, setChatModel } from "../settings/Settings";
import { saveConversationAsNote } from "../chat/SaveAsNote";
import { expandTemplate, matchingCompletions, parseSlash } from "../chat/SlashCommands";
import { StatsModal } from "./StatsModal";
import { HistoryDrawer } from "./HistoryDrawer";
import { ExportModal } from "./ExportModal";
import { buildVaultToolRegistry } from "../tools/VaultTools";
import { runToolLoop } from "../tools/ToolLoop";
import { SpeechPlayer } from "../tts/SpeechPlayer";
import { markdownToPlainText } from "../tts/markdownToPlainText";

export const VIEW_TYPE_CHAT = "ollama-notes-chat-view";

const CONTEXT_MODE_ORDER: ContextMode[] = [
	"current-note",
	"current-selection",
	"linked-notes",
	"current-folder",
	"retrieval",
	"none",
];

const CONTEXT_MODE_LABEL: Record<ContextMode, string> = {
	none: "No context",
	"current-note": "Current note",
	"current-selection": "Current selection",
	"linked-notes": "Current + linked notes",
	"current-folder": "Current folder",
	retrieval: "Retrieved passages",
};

export class ChatView extends ItemView {
	private plugin: OllamaChatPlugin;
	private conv: Conversation;
	private contextMode: ContextMode;
	private modelMenuLoading = false;

	private abortController: AbortController | null = null;
	private streaming = false;
	private transitioning = false;

	private titleEl!: HTMLElement;
	private subheaderEl!: HTMLElement;
	private listEl!: HTMLElement;
	private emptyStateEl!: HTMLElement;
	private inputEl!: HTMLTextAreaElement;
	private statusLineEl!: HTMLElement;
	private sendBtn!: HTMLButtonElement;
	private completionsEl!: HTMLElement;

	private historyDrawer: HistoryDrawer | null = null;

	private markdownContainers = new WeakMap<Message, HTMLElement>();
	private pendingRenderTimer: number | null = null;

	private speechPlayer = new SpeechPlayer();
	private speakerButtons = new Map<string, HTMLButtonElement>();
	private unsubscribeSpeech: (() => void) | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: OllamaChatPlugin) {
		super(leaf);
		this.plugin = plugin;
		this.conv = plugin.store.hydrateActive();
		this.contextMode = plugin.settings.defaultContextMode;
	}

	getViewType(): string {
		return VIEW_TYPE_CHAT;
	}

	getDisplayText(): string {
		return "Ollama notes chat";
	}

	getIcon(): string {
		return "messages-square";
	}

	onOpen(): Promise<void> {
		const root = this.contentEl;
		root.empty();
		root.addClass("ollama-chat-view");
		this.applyFontSize();
		this.applyTtsClass();
		this.unsubscribeSpeech = this.speechPlayer.onChange(() => this.refreshSpeakerIcons());

		const header = root.createDiv({ cls: "ollama-chat-header" });

		const leftActions = header.createDiv({ cls: "ollama-chat-header-left" });
		this.iconButton(leftActions, "panel-left-open", "Chat history", () =>
			this.toggleHistoryDrawer(),
		);

		this.titleEl = header.createDiv({ cls: "ollama-chat-title" });
		this.titleEl.setAttr("role", "button");
		this.titleEl.setAttr("tabindex", "0");
		this.titleEl.addEventListener("click", () => this.startTitleRename());
		this.titleEl.addEventListener("keydown", (evt) => {
			// Only act on keys aimed at the button itself. The inline rename
			// <input> is a child of this element, so without this guard a space
			// typed while renaming bubbles up here, gets preventDefault()'d, and
			// restarts the rename — making multi-word titles impossible to type.
			if (evt.target !== this.titleEl) return;
			if (evt.key === "Enter" || evt.key === " ") {
				evt.preventDefault();
				this.startTitleRename();
			}
		});
		this.refreshTitle();

		const actions = header.createDiv({ cls: "ollama-chat-header-actions" });

		this.iconButton(actions, "plus", "New chat", () => void this.newChat());
		this.iconButton(actions, "trash-2", "Clear active chat", () => this.clearConversation());
		this.iconButton(actions, "download", "Save as note", () => void this.saveAsNote());
		this.iconButton(actions, "share-2", "Export conversations", () =>
			new ExportModal(this.app, this.plugin, this.conv).open(),
		);
		this.iconButton(actions, "circle-help", "Open user manual", () => this.openUserManual());
		this.iconButton(actions, "settings", "Open plugin settings", () => this.openSettings());

		// Context + model pickers are built per-segment in refreshSubheader();
		// the bar itself is just a passive container.
		this.subheaderEl = root.createDiv({ cls: "ollama-chat-subheader" });

		this.listEl = root.createDiv({ cls: "ollama-chat-list" });
		this.emptyStateEl = this.listEl.createDiv({ cls: "ollama-chat-empty" });
		this.buildEmptyState();
		this.registerDomEvent(this.listEl, "click", (evt) => this.handleLinkClick(evt));

		const inputWrap = root.createDiv({ cls: "ollama-chat-input-wrap" });
		this.completionsEl = inputWrap.createDiv({ cls: "ollama-chat-completions" });
		this.completionsEl.hide();

		const composer = inputWrap.createDiv({ cls: "ollama-chat-composer" });
		this.inputEl = composer.createEl("textarea", {
			cls: "ollama-chat-input",
			attr: { rows: "1", placeholder: "Ask about this note…" },
		});
		this.inputEl.addEventListener("keydown", (evt) => this.onInputKeydown(evt));
		this.inputEl.addEventListener("input", () => {
			this.autosizeInput();
			this.updateCompletions();
			this.updateStatus();
		});
		this.sendBtn = composer.createEl("button", {
			cls: "ollama-chat-send",
			attr: { "aria-label": "Send" },
		});
		setIcon(this.sendBtn, "arrow-up");
		this.sendBtn.addEventListener("click", () => void this.onSendOrStop());

		const statusRow = inputWrap.createDiv({ cls: "ollama-chat-status-row" });
		this.statusLineEl = statusRow.createSpan({ cls: "ollama-chat-status" });

		// Refresh the status strip when the active note changes — the per-note
		// override badge reflects the active note's `ai` frontmatter, so it must
		// re-evaluate on note switches, not only on chat interactions.
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => this.updateStatus()),
		);

		this.refreshSubheader();
		this.updateStatus();
		this.updateInputPlaceholder();

		this.conv = this.plugin.store.hydrateActive();
		this.renderAllMessages();
		this.refreshEmptyState();
		this.refreshTitle();
		this.scrollToBottom();
		return Promise.resolve();
	}

	onClose(): Promise<void> {
		this.stopGeneration();
		this.speechPlayer.stop();
		this.unsubscribeSpeech?.();
		this.unsubscribeSpeech = null;
		this.speakerButtons.clear();
		this.historyDrawer?.destroy();
		this.historyDrawer = null;
		return Promise.resolve();
	}

	onSettingsChanged(): void {
		this.applyFontSize();
		this.applyTtsClass();
		this.refreshSubheader();
		this.updateStatus();
		this.updateInputPlaceholder();
		this.maybeRehydrateActive();
		this.historyDrawer?.scheduleRefresh();
	}

	private applyTtsClass(): void {
		this.contentEl.toggleClass("ollama-tts-disabled", !this.plugin.settings.enableTts);
	}

	focusInput(): void {
		this.inputEl?.focus();
	}

	openHistoryDrawer(): void {
		this.ensureHistoryDrawer();
		this.historyDrawer?.open();
	}

	prefillInput(text: string, send = false): void {
		this.inputEl.value = text;
		this.autosizeInput();
		this.updateStatus();
		this.inputEl.focus();
		if (send) void this.sendMessage();
	}

	// ---------- rendering ----------

	private buildEmptyState(): void {
		this.emptyStateEl.empty();
		this.emptyStateEl.createDiv({
			cls: "ollama-chat-empty-title",
			text: "Ask about this note",
		});
		const hint = this.emptyStateEl.createDiv({ cls: "ollama-chat-empty-hint" });
		hint.setText("Replies stream live. Try a preset:");
		const presets = this.emptyStateEl.createDiv({ cls: "ollama-chat-presets" });
		const picks = this.plugin.settings.slashCommands.slice(0, 4);
		for (const cmd of picks) {
			const btn = presets.createEl("button", {
				cls: "ollama-chat-preset",
				text: `/${cmd.name}`,
			});
			btn.addEventListener("click", () => {
				this.inputEl.value = `/${cmd.name} `;
				this.autosizeInput();
				this.inputEl.focus();
			});
		}
	}

	private refreshEmptyState(): void {
		this.emptyStateEl.toggle(this.conv.isEmpty);
	}

	private refreshSubheader(): void {
		const label = CONTEXT_MODE_LABEL[this.contextMode];
		const model = chatModel(this.plugin.settings) || "no model";
		this.subheaderEl.empty();
		this.buildSubheaderSegment(`Context: ${label}`, "Change context mode", (anchor) =>
			this.openContextMenu(anchor),
		);
		this.subheaderEl.createSpan({ cls: "ollama-chat-subheader-sep", text: "·" });
		this.buildSubheaderSegment(model, "Switch model", (anchor) => void this.openModelMenu(anchor));
	}

	private buildSubheaderSegment(
		text: string,
		tooltip: string,
		onOpen: (anchor: HTMLElement) => void,
	): void {
		const seg = this.subheaderEl.createSpan({ cls: "ollama-chat-subheader-segment" });
		seg.setAttr("role", "button");
		seg.setAttr("tabindex", "0");
		setTooltip(seg, tooltip);
		seg.createSpan({ text });
		setIcon(seg.createSpan({ cls: "ollama-chat-subheader-chevron" }), "chevron-down");
		seg.addEventListener("click", () => onOpen(seg));
		seg.addEventListener("keydown", (evt) => {
			if (evt.key === "Enter" || evt.key === " ") {
				evt.preventDefault();
				onOpen(seg);
			}
		});
	}

	private applyFontSize(): void {
		this.contentEl.removeClass(
			"ollama-font-small",
			"ollama-font-medium",
			"ollama-font-large",
			"ollama-compact",
		);
		const s = this.plugin.settings;
		if (s.fontSize === "small") this.contentEl.addClass("ollama-font-small");
		if (s.fontSize === "medium") this.contentEl.addClass("ollama-font-medium");
		if (s.fontSize === "large") this.contentEl.addClass("ollama-font-large");
		if (s.compactMode) this.contentEl.addClass("ollama-compact");
	}

	private iconButton(
		parent: HTMLElement,
		icon: string,
		tooltip: string,
		onClick: () => void,
	): HTMLButtonElement {
		const btn = parent.createEl("button", { cls: "ollama-chat-icon-btn clickable-icon" });
		setIcon(btn, icon);
		setTooltip(btn, tooltip);
		btn.addEventListener("click", onClick);
		return btn;
	}

	private renderAllMessages(): void {
		const anchor = this.emptyStateEl;
		Array.from(this.listEl.children).forEach((child) => {
			if (child !== anchor) child.remove();
		});
		this.markdownContainers = new WeakMap();
		this.speakerButtons.clear();
		this.speechPlayer.stop();
		for (const m of this.conv.messages) {
			if (m.role === "system") continue;
			this.renderMessage(m);
		}
		this.refreshEmptyState();
	}

	private attachSpeakerButton(parent: HTMLElement, m: Message): void {
		if (!SpeechPlayer.isSupported()) return;
		const btn = this.iconButton(parent, "volume-2", "Speak response", () => {
			if (this.speechPlayer.isSpeaking(m.id)) {
				this.speechPlayer.stop();
			} else {
				this.speechPlayer.speak(m.id, markdownToPlainText(m.content));
			}
		});
		btn.addClass("ollama-chat-speak-btn");
		this.speakerButtons.set(m.id, btn);
		this.applySpeakerState(m.id, btn);
	}

	private refreshSpeakerIcons(): void {
		for (const [id, btn] of this.speakerButtons) {
			this.applySpeakerState(id, btn);
		}
	}

	private applySpeakerState(id: string, btn: HTMLButtonElement): void {
		if (this.speechPlayer.isSpeaking(id)) {
			setIcon(btn, "volume-x");
			setTooltip(btn, "Stop");
			btn.addClass("is-speaking");
		} else {
			setIcon(btn, "volume-2");
			setTooltip(btn, "Speak response");
			btn.removeClass("is-speaking");
		}
	}

	private renderMessage(m: Message): HTMLElement {
		if (m.role === "tool") return this.renderToolMessage(m);

		const wrap = this.listEl.createDiv({
			cls: `ollama-chat-msg ollama-chat-msg-${m.role}`,
		});

		const label = wrap.createDiv({ cls: "ollama-chat-msg-label" });
		label.setText(messageLabel(m));

		const body = wrap.createDiv({ cls: "ollama-chat-msg-body markdown-rendered" });
		this.markdownContainers.set(m, body);
		this.renderMarkdownInto(body, m.content);

		if (m.role === "assistant") {
			if (m.toolCalls && m.toolCalls.length > 0) {
				this.renderToolCallsSummary(wrap, m.toolCalls);
			}
			const actions = wrap.createDiv({ cls: "ollama-chat-msg-actions" });
			this.iconButton(actions, "copy", "Copy response", () => void this.copyMessage(m));
			this.iconButton(actions, "file-plus", "Insert into note", () => this.insertIntoNote(m));
			this.iconButton(actions, "refresh-cw", "Regenerate", () => void this.regenerate(m));
			this.iconButton(actions, "bar-chart-3", "Response stats", () => this.showStats(m));
			this.attachSpeakerButton(actions, m);
		}
		return wrap;
	}

	private renderToolCallsSummary(wrap: HTMLElement, calls: ToolCall[]): HTMLElement {
		const row = wrap.createDiv({ cls: "ollama-chat-tool-calls" });
		for (const call of calls) {
			const chip = row.createDiv({ cls: "ollama-chat-tool-chip" });
			setIcon(chip.createSpan({ cls: "ollama-chat-tool-chip-icon" }), "wrench");
			chip.createSpan({ cls: "ollama-chat-tool-chip-name", text: call.name });
			const argsSummary = this.summarizeToolArgs(call.arguments);
			if (argsSummary) {
				chip.createSpan({ cls: "ollama-chat-tool-chip-args", text: argsSummary });
			}
		}
		return row;
	}

	private summarizeToolArgs(args: Record<string, unknown>): string {
		const keys = Object.keys(args);
		if (keys.length === 0) return "";
		const parts: string[] = [];
		for (const k of keys) {
			// Only trust own-enumerable keys — a model that emits "__proto__"
			// inside the arguments blob shouldn't confuse our summary.
			if (!Object.prototype.hasOwnProperty.call(args, k)) continue;
			const v = args[k];
			let s: string;
			if (typeof v === "string") {
				s = v;
			} else {
				try {
					s = JSON.stringify(v) ?? String(v);
				} catch {
					s = "[unserializable]";
				}
			}
			const clipped = s.length > 40 ? s.slice(0, 40) + "…" : s;
			parts.push(`${k}: ${clipped}`);
		}
		return parts.length === 0 ? "" : `(${parts.join(", ")})`;
	}

	private renderToolMessage(m: Message): HTMLElement {
		const wrap = this.listEl.createDiv({
			cls: "ollama-chat-msg ollama-chat-msg-tool ollama-chat-tool-card",
		});
		const header = wrap.createDiv({ cls: "ollama-chat-tool-card-header" });
		const caret = header.createSpan({ cls: "ollama-chat-tool-card-caret" });
		setIcon(caret, "chevron-right");
		header.createSpan({
			cls: "ollama-chat-tool-card-title",
			text: `Tool result · ${m.toolName ?? "unknown"}`,
		});
		const summary = this.oneLineSummary(m.content);
		header.createSpan({ cls: "ollama-chat-tool-card-summary", text: summary });

		const pre = wrap.createEl("pre", { cls: "ollama-chat-tool-card-body" });
		pre.setText(m.content);
		pre.hide();

		header.addEventListener("click", () => {
			const open = pre.isShown();
			if (open) {
				pre.hide();
				setIcon(caret, "chevron-right");
			} else {
				pre.show();
				setIcon(caret, "chevron-down");
			}
		});
		this.markdownContainers.set(m, wrap);
		return wrap;
	}

	private oneLineSummary(text: string): string {
		const trimmed = text.trim().replace(/\s+/g, " ");
		if (trimmed.length === 0) return "(empty)";
		if (trimmed.length > 80) return trimmed.slice(0, 80) + "…";
		return trimmed;
	}

	private showStats(m: Message): void {
		if (!m.stats) {
			new Notice("Stats not available for this response.");
			return;
		}
		new StatsModal(this.app, m.stats, m).open();
	}

	private renderMarkdownInto(el: HTMLElement, markdown: string): void {
		el.empty();
		if (!markdown || markdown.length === 0) {
			el.createDiv({ cls: "ollama-chat-placeholder", text: "…" });
			return;
		}
		const sourcePath = this.app.workspace.getActiveFile()?.path ?? "";
		void MarkdownRenderer.render(this.app, markdown, el, sourcePath, this);
	}

	private handleLinkClick(evt: MouseEvent): void {
		const target = evt.target as HTMLElement | null;
		if (!target) return;
		const anchor = target.closest("a");
		if (!anchor) return;

		// Internal Obsidian link: [[Note]] or [[Note#^block]]
		if (anchor.classList.contains("internal-link")) {
			evt.preventDefault();
			const linkText =
				anchor.getAttribute("data-href") ?? anchor.getAttribute("href") ?? "";
			if (!linkText) return;
			const sourcePath = this.app.workspace.getActiveFile()?.path ?? "";
			void this.app.workspace.openLinkText(linkText, sourcePath, true);
			return;
		}

		// External http(s) link: open in default browser.
		// Validate scheme: the LLM can emit arbitrary URLs in markdown, and
		// Obsidian's renderer may class non-http schemes (data:, javascript:,
		// file:) as external-link. Reject anything outside http(s).
		if (anchor.classList.contains("external-link")) {
			evt.preventDefault();
			const href = anchor.getAttribute("href");
			if (href && isSafeExternalHref(href)) {
				window.open(href, "_blank", "noopener,noreferrer");
			}
		}
	}

	private scheduleMarkdownRender(m: Message): void {
		if (this.pendingRenderTimer !== null) return;
		this.pendingRenderTimer = window.setTimeout(() => {
			this.pendingRenderTimer = null;
			const el = this.markdownContainers.get(m);
			if (!el) return;
			this.renderMarkdownInto(el, m.content);
			this.scrollToBottom();
		}, 80);
	}

	private flushMarkdownRender(m: Message): void {
		if (this.pendingRenderTimer !== null) {
			window.clearTimeout(this.pendingRenderTimer);
			this.pendingRenderTimer = null;
		}
		const el = this.markdownContainers.get(m);
		if (el) this.renderMarkdownInto(el, m.content);
	}

	private scrollToBottom(): void {
		window.requestAnimationFrame(() => {
			this.listEl.scrollTop = this.listEl.scrollHeight;
		});
	}

	// ---------- input ----------

	private onInputKeydown(evt: KeyboardEvent): void {
		if (evt.key === "Enter" && !evt.shiftKey && !evt.isComposing) {
			evt.preventDefault();
			void this.onSendOrStop();
			return;
		}
		if (evt.key === "Escape" && this.completionsEl.isShown()) {
			this.completionsEl.hide();
		}
	}

	private autosizeInput(): void {
		const ta = this.inputEl;
		ta.setCssProps({ "--ollama-chat-input-height": "auto" });
		const maxPx = 160;
		ta.setCssProps({
			"--ollama-chat-input-height": `${Math.min(ta.scrollHeight, maxPx)}px`,
		});
	}

	private updateInputPlaceholder(): void {
		let placeholder: string;
		switch (this.contextMode) {
			case "none":
				placeholder = "Ask anything…";
				break;
			case "current-selection":
				placeholder = "Ask about the selection…";
				break;
			case "retrieval":
				placeholder = "Ask your vault…";
				break;
			case "current-folder":
				placeholder = "Ask about this folder…";
				break;
			default:
				placeholder = "Ask about this note…";
		}
		this.inputEl.setAttr("placeholder", placeholder);
	}

	private updateCompletions(): void {
		const matches = matchingCompletions(
			this.inputEl.value,
			this.plugin.settings.slashCommands,
		);
		this.completionsEl.empty();
		if (matches.length === 0) {
			this.completionsEl.hide();
			return;
		}
		this.completionsEl.show();
		for (const cmd of matches) {
			const row = this.completionsEl.createDiv({ cls: "ollama-chat-completion" });
			row.createSpan({ cls: "ollama-chat-completion-name", text: `/${cmd.name}` });
			row.createSpan({
				cls: "ollama-chat-completion-template",
				text: cmd.template.slice(0, 80),
			});
			row.addEventListener("click", () => {
				this.inputEl.value = `/${cmd.name} `;
				this.autosizeInput();
				this.inputEl.focus();
				this.completionsEl.hide();
			});
		}
	}

	private updateStatus(): void {
		const settings = this.plugin.settings;
		const model = chatModel(settings);
		const limit = contextLimitForModel(settings, model);
		const chars = this.inputEl.value.length + this.historyChars();
		const tokens = Math.ceil(chars / 4);
		const pct = limit > 0 ? tokens / limit : 0;
		let color = "ok";
		if (pct >= 1) color = "over";
		else if (pct >= 0.8) color = "warn";
		this.statusLineEl.empty();
		this.statusLineEl.removeClass("ollama-status-ok", "ollama-status-warn", "ollama-status-over");
		this.statusLineEl.addClass(`ollama-status-${color}`);
		this.statusLineEl.createSpan({
			text: `${model || "no model"} · ~${tokens.toLocaleString()} / ${limit.toLocaleString()} tok`,
		});

		// Surface per-note frontmatter overrides so the active note can't change
		// the assistant's system prompt / model silently (a note from an
		// untrusted source could otherwise redirect it without any visible cue).
		const overridden = describeActiveOverride(
			getPerNoteOverride(this.app, this.app.workspace.getActiveFile()),
		);
		if (overridden.length > 0) {
			const badge = this.statusLineEl.createSpan({ cls: "ollama-chat-override-badge" });
			setIcon(badge.createSpan({ cls: "ollama-chat-override-badge-icon" }), "shield");
			badge.createSpan({ text: "note override" });
			setTooltip(
				badge,
				`This note's frontmatter is overriding the AI's ${overridden.join(" and ")}.`,
			);
		}
	}

	private historyChars(): number {
		let n = 0;
		for (const m of this.conv.messages) n += m.content.length;
		return n;
	}

	// ---------- actions ----------

	private setContextMode(mode: ContextMode): void {
		this.contextMode = mode;
		this.refreshSubheader();
		this.updateInputPlaceholder();
	}

	private openContextMenu(anchorEl: HTMLElement): void {
		const menu = new Menu();
		for (const mode of CONTEXT_MODE_ORDER) {
			menu.addItem((item) =>
				item
					.setTitle(CONTEXT_MODE_LABEL[mode])
					.setChecked(mode === this.contextMode)
					.onClick(() => this.setContextMode(mode)),
			);
		}
		this.showMenuUnder(menu, anchorEl);
	}

	private async openModelMenu(anchorEl: HTMLElement): Promise<void> {
		if (this.modelMenuLoading) return;
		this.modelMenuLoading = true;
		const provider = this.plugin.settings.provider;
		let models: string[];
		try {
			models = await this.plugin.chatClient.listModels();
			if (provider !== this.plugin.settings.provider) return;
		} catch {
			new Notice("Couldn't reach the server to list models.");
			return;
		} finally {
			this.modelMenuLoading = false;
		}
		if (models.length === 0) {
			new Notice("No models installed on the server.");
			return;
		}
		const menu = new Menu();
		for (const name of models) {
			menu.addItem((item) =>
				item
					.setTitle(name)
					.setChecked(name === chatModel(this.plugin.settings))
					.onClick(() => {
						if (provider === this.plugin.settings.provider) void this.selectModel(name);
					}),
			);
		}
		this.showMenuUnder(menu, anchorEl);
	}

	private async selectModel(name: string): Promise<void> {
		setChatModel(this.plugin.settings, name);
		// saveSettings() → notifyViews() → onSettingsChanged() → refreshSubheader(),
		// so the header label updates live; no explicit refresh needed here.
		await this.plugin.saveSettings();
	}

	private showMenuUnder(menu: Menu, anchorEl: HTMLElement): void {
		const r = anchorEl.getBoundingClientRect();
		menu.showAtPosition({ x: r.left, y: r.bottom });
	}

	private async onSendOrStop(): Promise<void> {
		if (this.streaming) {
			this.stopGeneration();
			return;
		}
		await this.sendMessage();
	}

	private async sendMessage(): Promise<void> {
		if (this.streaming || this.transitioning) return;
		const rawInput = this.inputEl.value.trim();
		if (rawInput.length === 0) return;

		const settings = this.plugin.settings;
		const defaultModel = chatModel(settings);
		const provider = settings.provider;
		const client = this.plugin.chatClient;
		if (!defaultModel) {
			new Notice("Pick a model in settings first.");
			return;
		}

		// Reserve the request before context reads/embeddings yield. The same
		// guard protects send, clear, switch and new-chat throughout preparation.
		this.streaming = true;
		const controller = new AbortController();
		this.abortController = controller;
		const contextMode = this.contextMode;
		let assistant: Message | undefined;
		this.setSendButtonState("stop");
		try {
			this.completionsEl.hide();

			// Expand slash command if present.
			const match = parseSlash(rawInput, settings.slashCommands);
			const userVisibleText = rawInput;
			const llmText = match
				? expandTemplate(match.command.template, { input: match.rest })
				: rawInput;

			// Build context.
			const ctx = await buildContext(this.app, contextMode, settings, {
				query: llmText,
				vectorStore: this.plugin.vectorStore,
				ollama: this.plugin.ollama,
			});
			if (controller.signal.aborted) return;
			if (contextMode === "retrieval") {
				if (ctx.retrievalStatus === "empty-index") {
					new Notice("Index is empty — run reindex in settings.", 5000);
				} else if (ctx.retrievalStatus === "no-model") {
					new Notice("Pick an embedder model in settings first.", 5000);
				} else if (ctx.retrievalStatus === "embed-failed") {
					new Notice("Embedding failed — check your server is reachable.", 5000);
				}
			}
			if (contextMode === "current-folder" && ctx.truncated) {
				new Notice(
					`Folder too large — context truncated to ${settings.truncationLimit.toLocaleString()} characters.`,
					5000,
				);
			}
			const sourcePath = ctx.sourceNote?.path;

			// Per-note frontmatter override.
			const override = getPerNoteOverride(this.app, ctx.sourceNote);
			const model = override.model ?? defaultModel;
			const systemPrompt = override.systemPrompt ?? settings.systemPrompt;
			const toolsActive =
				settings.toolsEnabled && override.toolsDisabled !== true;

			// Add user message.
			const userMsg = this.conv.addUser(userVisibleText, {
				contextSourceNote: sourcePath,
				contextMode,
			});
			this.renderMessage(userMsg);
			this.refreshEmptyState();

			// Clear input.
			this.inputEl.value = "";
			this.autosizeInput();
			this.updateStatus();

			// Build messages payload.
			const systemMessages: ChatMessage[] = [];
			if (systemPrompt && systemPrompt.trim().length > 0) {
				systemMessages.push({ role: "system", content: systemPrompt });
			}
			if (ctx.text.length > 0) {
				systemMessages.push({ role: "system", content: ctx.text });
			}
			if (ctx.truncated) {
				new Notice("Note context was truncated — content may be incomplete.", 4000);
			}
			const history: ChatMessage[] = this.conv.messages
				.filter((m) => m.role !== "system" && m !== userMsg)
				.map(messageToChatMessage);
			const payload: ChatMessage[] = [
				...systemMessages,
				...history,
				{ role: "user", content: llmText },
			];

			// Assistant placeholder.
			assistant = this.conv.addAssistant("", { model, provider });
			this.renderMessage(assistant);
			this.scrollToBottom();

			if (toolsActive) {
				const registry = buildVaultToolRegistry();
				const loop = runToolLoop({
					ollama: client,
					registry,
					baseMessages: payload,
					model,
					temperature: settings.temperature,
					maxTokens: settings.maxTokens,
					maxIterations: settings.toolsMaxIterations,
					ctx: { app: this.app },
					signal: controller.signal,
				});
				for await (const evt of loop) {
					if (evt.type === "iteration_start") {
						if (evt.iteration > 0) {
							this.flushMarkdownRender(assistant);
							assistant = this.conv.addAssistant("", { model, provider });
							this.renderMessage(assistant);
							this.scrollToBottom();
						}
					} else if (evt.type === "delta") {
						this.conv.appendToLast(evt.text);
						this.scheduleMarkdownRender(assistant);
					} else if (evt.type === "tool_calls") {
						const existing = assistant.toolCalls ?? [];
						assistant.toolCalls = [
							...existing,
							...evt.calls.map((c) => ({
								id: c.id,
								name: c.name,
								arguments: c.arguments,
							})),
						];
						this.rerenderAssistantCalls(assistant);
					} else if (evt.type === "tool_result") {
						const calls = assistant.toolCalls ?? [];
						const match = calls.find((c) => c.id === evt.call.id);
						if (match) {
							if (evt.error) match.error = evt.error;
							else match.result = evt.result;
						}
						const toolMsg = this.conv.addTool(evt.call.id, evt.call.name, evt.result);
						this.renderMessage(toolMsg);
						this.scrollToBottom();
					} else if (evt.type === "stats") {
						assistant.stats = evt.stats;
					} else if (evt.type === "cap_reached") {
						this.conv.appendToLast(
							`\n\n_[tool-use iteration cap reached at round ${evt.iteration + 1}]_`,
						);
						this.scheduleMarkdownRender(assistant);
					}
				}
			} else {
				for await (const evt of client.chatStream({
					messages: payload,
					model,
					temperature: settings.temperature,
					maxTokens: settings.maxTokens,
					signal: controller.signal,
				})) {
					if (evt.type === "delta") {
						this.conv.appendToLast(evt.text);
						this.scheduleMarkdownRender(assistant);
					} else if (evt.type === "stats") {
						assistant.stats = evt.stats;
					}
				}
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (controller.signal.aborted) {
				if (assistant) this.conv.markLastStopped();
			} else {
				if (assistant) {
					this.conv.appendToLast(
						`\n\n> **Error:** ${msg}\n\n_Check your settings and that the server is reachable._`,
					);
				}
				new Notice(`Chat error: ${msg}`, 6000);
			}
		} finally {
			this.streaming = false;
			this.abortController = null;
			this.setSendButtonState("send");
			if (assistant) this.flushMarkdownRender(assistant);
			this.updateStatus();
			this.scrollToBottom();
			this.refreshTitle();
			if (assistant) {
				void this.plugin.saveActiveConversation(this.conv);
				this.historyDrawer?.scheduleRefresh();
				this.maybeAutoSave();
			}
		}
	}

	private rerenderAssistantCalls(m: Message): void {
		const body = this.markdownContainers.get(m);
		const wrap = body?.parentElement;
		if (!wrap) return;
		const existing = wrap.querySelector(".ollama-chat-tool-calls");
		if (existing) existing.remove();
		if (!m.toolCalls || m.toolCalls.length === 0) return;
		const actions = wrap.querySelector(".ollama-chat-msg-actions");
		const row = this.renderToolCallsSummary(wrap, m.toolCalls);
		if (actions) wrap.insertBefore(row, actions);
	}

	private stopGeneration(): void {
		if (this.abortController) {
			this.abortController.abort();
		}
	}

	private setSendButtonState(state: "send" | "stop"): void {
		this.sendBtn.empty();
		if (state === "stop") {
			setIcon(this.sendBtn, "square");
			this.sendBtn.addClass("ollama-chat-send--stop");
			setTooltip(this.sendBtn, "Stop generating");
		} else {
			setIcon(this.sendBtn, "arrow-up");
			this.sendBtn.removeClass("ollama-chat-send--stop");
			setTooltip(this.sendBtn, "Send");
		}
	}

	clearConversation(): void {
		if (this.transitioning) return;
		if (this.streaming) {
			new Notice("Stop the response before clearing.");
			return;
		}
		this.conv.clear();
		this.renderAllMessages();
		this.updateStatus();
		this.refreshTitle();
		void this.plugin.saveActiveConversation(this.conv);
		this.historyDrawer?.scheduleRefresh();
	}

	private async saveAsNote(): Promise<void> {
		if (this.conv.isEmpty) {
			new Notice("Nothing to save — conversation is empty.");
			return;
		}
		const settings = this.plugin.settings;
		const activeTitle = this.app.workspace.getActiveFile()?.basename;
		try {
			await saveConversationAsNote(
				this.app,
				this.conv,
				settings.saveFolder,
				settings.filenameTemplate,
				activeTitle,
			);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(`Save failed: ${msg}`, 6000);
		}
	}

	private maybeAutoSave(): void {
		const n = this.plugin.settings.autoSaveEvery;
		if (n <= 0) return;
		const nonSystem = this.conv.messages.filter((m) => m.role !== "system").length;
		if (nonSystem > 0 && nonSystem % n === 0) void this.saveAsNote();
	}

	private openSettings(): void {
		const appAny = this.app as unknown as {
			setting?: { open: () => void; openTabById: (id: string) => void };
		};
		const s = appAny.setting;
		if (s) {
			s.open();
			s.openTabById(this.plugin.manifest.id);
		}
	}

	private openUserManual(): void {
		const url =
			"https://github.com/tdmarchetta/obsidian-ollama-notes-chat/blob/main/docs/user-guide.md";
		// Prefer Obsidian's Web viewer (core plugin, ≥ 1.7); fall back to the
		// system browser if it's disabled or the view type isn't registered.
		const internal = (
			this.app as unknown as {
				internalPlugins?: {
					getPluginById?: (id: string) => { enabled?: boolean } | null;
				};
			}
		).internalPlugins;
		const wvEnabled = internal?.getPluginById?.("webviewer")?.enabled === true;
		if (wvEnabled) {
			void this.app.workspace.getLeaf("tab").setViewState({
				type: "webviewer",
				active: true,
				state: { url, navigate: true },
			});
			return;
		}
		window.open(url, "_blank", "noopener,noreferrer");
	}

	private async copyMessage(m: Message): Promise<void> {
		try {
			await navigator.clipboard.writeText(m.content);
			new Notice("Copied to clipboard");
		} catch {
			new Notice("Copy failed");
		}
	}

	private insertIntoNote(m: Message): void {
		// This view lives in a sidebar, so by the time the button is clicked the
		// sidebar is the active leaf and getActiveViewOfType(MarkdownView) returns
		// null. Fall back to the most-recently-active main-area leaf so the insert
		// targets the note the user was last editing.
		const view =
			this.app.workspace.getActiveViewOfType(MarkdownView) ?? this.recentMarkdownView();
		if (!view) {
			new Notice("No active note to insert into");
			return;
		}
		view.editor.replaceSelection(m.content);
	}

	private recentMarkdownView(): MarkdownView | null {
		const leaf = this.app.workspace.getMostRecentLeaf();
		return leaf?.view instanceof MarkdownView ? leaf.view : null;
	}

	private async regenerate(m: Message): Promise<void> {
		if (this.transitioning) return;
		if (this.streaming) {
			new Notice("Stop the response before regenerating.");
			return;
		}
		// Only regen the last assistant message.
		const last = this.conv.last;
		if (!last || last.id !== m.id || last.role !== "assistant") {
			new Notice("Can only regenerate the most recent response");
			return;
		}
		// Replace the entire last turn, including any intermediate tool calls
		// and results, so stale results cannot precede the regenerated prompt.
		const lastUser = [...this.conv.messages].reverse().find((mm) => mm.role === "user");
		if (!lastUser) return;
		this.conv.messages = this.conv.messages.slice(0, this.conv.messages.indexOf(lastUser));
		this.renderAllMessages();
		this.inputEl.value = lastUser.content;
		await this.sendMessage();
	}

	// ---------- title / drawer ----------

	private refreshTitle(): void {
		if (!this.titleEl) return;
		this.titleEl.empty();
		const hasTitle = this.conv.title.trim().length > 0;
		const isEmptyChat = this.conv.isEmpty;
		if (hasTitle) {
			this.titleEl.createSpan({ cls: "ollama-chat-title-text", text: this.conv.title });
			setTooltip(this.titleEl, "Click to rename");
			this.titleEl.removeClass("ollama-chat-title--placeholder");
		} else {
			this.titleEl.createSpan({
				cls: "ollama-chat-title-text",
				text: isEmptyChat ? "New chat" : "Untitled",
			});
			this.titleEl.addClass("ollama-chat-title--placeholder");
			setTooltip(this.titleEl, isEmptyChat ? "Send a message to auto-title" : "Click to rename");
		}
	}

	private startTitleRename(): void {
		if (!this.titleEl) return;
		if (this.conv.isEmpty) return;
		const current = this.conv.title;
		this.titleEl.empty();
		const input = this.titleEl.createEl("input", {
			cls: "ollama-chat-title-input",
			value: current,
			attr: { type: "text" },
		});
		input.focus();
		input.select();

		let done = false;
		const commit = () => {
			if (done) return;
			done = true;
			const next = input.value.trim();
			if (next.length === 0 || next === current) {
				this.refreshTitle();
				return;
			}
			this.conv.setTitle(next);
			this.refreshTitle();
			void this.plugin.saveActiveConversation(this.conv);
			this.historyDrawer?.scheduleRefresh();
		};
		const cancel = () => {
			if (done) return;
			done = true;
			this.refreshTitle();
		};

		input.addEventListener("keydown", (evt) => {
			if (evt.key === "Enter") {
				evt.preventDefault();
				commit();
			} else if (evt.key === "Escape") {
				evt.preventDefault();
				cancel();
			}
		});
		input.addEventListener("blur", commit);
	}

	private ensureHistoryDrawer(): void {
		if (this.historyDrawer) return;
		this.historyDrawer = new HistoryDrawer(this.app, this.contentEl, {
			getRows: () => this.plugin.store.listForDrawer(),
			getActiveId: () => this.plugin.store.getActiveId(),
			onNew: () => void this.newChat(),
			onSelect: (id) => void this.switchToConversation(id),
			onRename: (id, title) => {
				void this.plugin.renameConversation(id, title);
				// The store update alone doesn't refresh the open view's in-memory
				// conversation, so the header would stay stale when the active chat
				// is renamed from the drawer. Sync it here.
				if (id === this.conv.id) {
					this.conv.setTitle(title.trim());
					this.refreshTitle();
				}
			},
			onDelete: (id) => void this.deleteConversationFromView(id),
		});
	}

	private toggleHistoryDrawer(): void {
		this.ensureHistoryDrawer();
		this.historyDrawer?.toggle();
	}

	async newChat(): Promise<void> {
		if (this.transitioning) return;
		if (this.streaming) {
			new Notice("Stop the response before starting a new chat.");
			return;
		}
		this.transitioning = true;
		try {
			await this.plugin.createConversation();
			this.conv = this.plugin.store.hydrateActive();
			this.renderAllMessages();
			this.refreshTitle();
			this.updateStatus();
			this.historyDrawer?.scheduleRefresh();
			this.focusInput();
		} finally {
			this.transitioning = false;
		}
	}

	private async switchToConversation(id: string): Promise<void> {
		if (this.transitioning) return;
		if (this.streaming) {
			new Notice("Stop the response before switching.");
			return;
		}
		const currentId = this.conv.id;
		if (currentId === id) {
			this.historyDrawer?.close();
			return;
		}
		// If the current conv is a never-saved empty, discard it.
		if (this.conv.isEmpty) {
			this.plugin.store.discardIfEmpty(currentId);
		}
		this.transitioning = true;
		try {
			await this.plugin.switchConversation(id);
			this.conv = this.plugin.store.hydrateActive();
			this.renderAllMessages();
			this.refreshTitle();
			this.updateStatus();
			this.historyDrawer?.close();
			this.focusInput();
		} finally {
			this.transitioning = false;
		}
	}

	private async deleteConversationFromView(id: string): Promise<void> {
		if (this.transitioning) return;
		if (this.streaming && id === this.conv.id) {
			new Notice("Stop the response before deleting.");
			return;
		}
		const deletingCurrent = id === this.conv.id;
		this.transitioning = true;
		try {
			const nextActive = await this.plugin.deleteConversation(id);
			if (!deletingCurrent) {
				// The live response is newer than its saved snapshot. Deleting an
				// unrelated history entry must not rehydrate and discard that response.
				this.historyDrawer?.scheduleRefresh();
				return;
			}
			if (nextActive) await this.plugin.switchConversation(nextActive);
			this.conv = this.plugin.store.hydrateActive();
			this.renderAllMessages();
			this.refreshTitle();
			this.updateStatus();
			this.historyDrawer?.scheduleRefresh();
		} finally {
			this.transitioning = false;
		}
	}

	private maybeRehydrateActive(): void {
		const activeId = this.plugin.store.getActiveId();
		if (activeId && activeId !== this.conv.id) {
			this.conv = this.plugin.store.hydrateActive();
			this.renderAllMessages();
			this.refreshTitle();
		}
	}
}

function isSafeExternalHref(href: string): boolean {
	try {
		const u = new URL(href, "https://localhost/");
		return u.protocol === "http:" || u.protocol === "https:";
	} catch {
		return false;
	}
}

function messageToChatMessage(m: Message): ChatMessage {
	const base: ChatMessage = {
		role: m.role,
		content: m.content,
	};
	if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
		base.tool_calls = m.toolCalls.map((c) => ({
			id: c.id,
			function: { name: c.name, arguments: c.arguments },
		}));
	}
	if (m.role === "tool") {
		if (m.toolCallId) base.tool_call_id = m.toolCallId;
		if (m.toolName) base.name = m.toolName;
	}
	return base;
}
