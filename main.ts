import { Editor, Menu, Plugin, TAbstractFile, TFile, WorkspaceLeaf } from "obsidian";
import { StrataClient } from "./src/strata/StrataClient";
import { StrataKeys } from "./src/strata/StrataConnection";
import { OllamaClient, type ChatClient } from "./src/ollama/OllamaClient";
import { ChatView, VIEW_TYPE_CHAT } from "./src/view/ChatView";
import { OllamaChatSettings, mergeSettings } from "./src/settings/Settings";
import { OllamaChatSettingTab } from "./src/settings/SettingsTab";
import { Conversation, ConversationSnapshot, deriveAutoTitle, newId } from "./src/chat/Conversation";
import { ConversationStore } from "./src/chat/ConversationStore";
import { VectorStore } from "./src/rag/VectorStore";
import { Indexer } from "./src/rag/Indexer";
import { rewriteExtension } from "./src/rewrite/DiffView";
import { registerRewriteCommand } from "./src/rewrite/RewriteCommand";
import { ExportModal } from "./src/view/ExportModal";

const CURRENT_SCHEMA_VERSION = 2;

interface PersistedData {
	settings?: Partial<OllamaChatSettings>;
	conversations?: ConversationSnapshot[];
	activeConversationId?: string | null;
	schemaVersion?: number;
}

interface LegacyPersistedData extends PersistedData {
	conversation?: ConversationSnapshot;
}

export default class OllamaChatPlugin extends Plugin {
	settings!: OllamaChatSettings;
	ollama!: OllamaClient;
	strataKeys!: StrataKeys;

	store!: ConversationStore;
	vectorStore!: VectorStore;
	indexer!: Indexer;

	private lastEmbedderModel = "";

	get chatClient(): ChatClient {
		return this.settings.provider === "strata"
			? new StrataClient(this.settings, this.strataKeys)
			: this.ollama;
	}

	async onload(): Promise<void> {
		await this.loadPersisted();
		this.strataKeys = new StrataKeys(this.app.secretStorage);
		this.ollama = new OllamaClient(this.settings.baseUrl, this.settings.allowRemoteHost);

		const indexPath = `${this.manifest.dir ?? `.obsidian/plugins/${this.manifest.id}`}/index.json`;
		this.vectorStore = new VectorStore(this.app.vault.adapter, indexPath);
		this.indexer = new Indexer(this.app, this.ollama, this.settings, this.vectorStore);
		this.lastEmbedderModel = this.settings.embedderModel;

		this.app.workspace.onLayoutReady(() => void this.bootstrapRag());

		this.registerEvent(
			this.app.vault.on("modify", (file: TAbstractFile) => {
				if (file instanceof TFile) this.indexer.scheduleFileUpdate(file);
			}),
		);
		this.registerEvent(
			this.app.vault.on("delete", (file: TAbstractFile) => {
				if (file instanceof TFile && file.extension === "md") {
					this.indexer.removeFile(file.path);
				}
			}),
		);
		this.registerEvent(
			this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
				if (file instanceof TFile && file.extension === "md") {
					this.indexer.renameFile(oldPath, file.path);
				}
			}),
		);

		this.registerView(VIEW_TYPE_CHAT, (leaf) => new ChatView(leaf, this));

		this.addRibbonIcon("messages-square", "Ollama chat", () => {
			void this.activateView();
		});

		this.addCommand({
			id: "open-panel",
			name: "Open panel",
			callback: () => void this.activateView(),
		});

		this.addCommand({
			id: "new-chat",
			name: "New chat",
			callback: () => void this.createConversationAndFocus(),
		});

		this.addCommand({
			id: "open-history",
			name: "Open chat history",
			callback: () => void this.openHistoryInActiveView(),
		});

		this.addCommand({
			id: "clear-conversation",
			name: "Clear active conversation",
			callback: () => void this.clearConversationInActiveView(),
		});

		this.addCommand({
			id: "export-conversations",
			name: "Export conversations",
			callback: () => {
				const active = this.store.hydrateActive();
				new ExportModal(this.app, this, active, "all").open();
			},
		});

		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu: Menu, editor: Editor) => {
				const selection = editor.getSelection();
				if (!selection) return;
				menu.addItem((item) =>
					item
						.setTitle("Chat about selection")
						.setIcon("messages-square")
						.onClick(async () => {
							await this.activateView();
							const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
							const chat = leaf?.view;
							if (chat instanceof ChatView) {
								chat.prefillInput(selection);
							}
						}),
				);
			}),
		);

		this.addSettingTab(new OllamaChatSettingTab(this.app, this));

		this.registerEditorExtension(rewriteExtension);
		registerRewriteCommand(this);
	}

	// ---------- persistence ----------

	private async loadPersisted(): Promise<void> {
		const raw = (await this.loadData()) as LegacyPersistedData | null;
		this.settings = mergeSettings(raw?.settings);

		let conversations = (raw?.conversations ?? []).slice();
		let activeId: string | null | undefined = raw?.activeConversationId ?? null;
		let migrated = false;

		const needsMigration = !raw?.schemaVersion || raw.schemaVersion < CURRENT_SCHEMA_VERSION;
		if (needsMigration && raw?.conversation) {
			const legacy = raw.conversation;
			if (isLegacyConversationValid(legacy)) {
				const promoted: ConversationSnapshot = {
					id: newId(),
					title: deriveAutoTitle(legacy.messages) ?? "Previous chat",
					titleManuallySet: false,
					messages: legacy.messages,
					createdAt: legacy.createdAt,
					updatedAt: legacy.updatedAt,
				};
				conversations = [promoted, ...conversations];
				if (!activeId) activeId = promoted.id;
				migrated = true;
			} else {
				console.warn("[ollama-notes-chat] legacy conversation failed validation; skipping migration");
				migrated = true;
			}
		}

		// Backfill auto-derived titles: chats sent as a bare "/summarize" were titled
		// with the slash literal. Re-derive (now note-name aware) so history reads by
		// note. Manually-renamed chats (titleManuallySet) are left untouched; a null
		// re-derivation is skipped so an existing title is never wiped to empty.
		for (const c of conversations) {
			if (c.titleManuallySet === true) continue;
			const next = deriveAutoTitle(c.messages);
			if (next && next !== c.title) {
				c.title = next;
				migrated = true;
			}
		}

		this.store = new ConversationStore(conversations, activeId);

		if (migrated) await this.savePersisted();
	}

	async saveSettings(): Promise<void> {
		await this.savePersisted();
		this.ollama?.setBaseUrl(this.settings.baseUrl);
		this.ollama?.setAllowRemoteHost(this.settings.allowRemoteHost);
		this.indexer?.updateSettings(this.settings);
		if (
			this.indexer &&
			this.settings.embedderModel &&
			this.settings.embedderModel !== this.lastEmbedderModel
		) {
			this.lastEmbedderModel = this.settings.embedderModel;
			void this.indexer.reindexAll();
		}
		this.notifyViews();
	}

	onunload(): void {
		this.indexer?.cancel();
		this.indexer?.cancelDebounced();
	}

	private async bootstrapRag(): Promise<void> {
		try {
			await this.vectorStore.load();
		} catch (err) {
			console.warn("[ollama-notes-chat] vector store load error", err);
		}
		if (this.settings.ragAutoIndex && this.settings.embedderModel) {
			void this.indexer.start();
		}
	}

	async saveActiveConversation(conv: Conversation): Promise<void> {
		this.store.upsert(conv.toSnapshot());
		await this.savePersisted();
	}

	async switchConversation(id: string): Promise<void> {
		this.store.setActive(id);
		await this.savePersisted();
		this.notifyViews();
	}

	async createConversation(): Promise<ConversationSnapshot> {
		const active = this.store.getActive();
		if (active && active.messages.length === 0) {
			this.store.setActive(active.id);
			return active;
		}
		const snap = this.store.createEmpty();
		await this.savePersisted();
		this.notifyViews();
		return snap;
	}

	async renameConversation(id: string, title: string): Promise<void> {
		const trimmed = title.trim();
		if (!trimmed) return;
		this.store.rename(id, trimmed);
		await this.savePersisted();
		this.notifyViews();
	}

	async deleteConversation(id: string): Promise<string | null> {
		const { nextActiveId } = this.store.delete(id);
		let finalActive = nextActiveId;
		if (!finalActive) {
			const fresh = this.store.createEmpty();
			finalActive = fresh.id;
		}
		await this.savePersisted();
		this.notifyViews();
		return finalActive;
	}

	private async savePersisted(): Promise<void> {
		const { conversations, activeConversationId } = this.store.toPersistable();
		const data: PersistedData = {
			settings: this.settings,
			conversations,
			activeConversationId,
			schemaVersion: CURRENT_SCHEMA_VERSION,
		};
		await this.saveData(data);
	}

	// ---------- views ----------

	async activateView(): Promise<void> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0] ?? null;
		if (!leaf) {
			leaf = workspace.getRightLeaf(false);
			if (!leaf) return;
			await leaf.setViewState({ type: VIEW_TYPE_CHAT, active: true });
		}
		void workspace.revealLeaf(leaf);
	}

	private async createConversationAndFocus(): Promise<void> {
		await this.activateView();
		const view = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0]?.view;
		if (view instanceof ChatView) await view.newChat();
	}

	private async clearConversationInActiveView(): Promise<void> {
		await this.activateView();
		const view = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0]?.view;
		if (view instanceof ChatView) view.clearConversation();
	}

	private async openHistoryInActiveView(): Promise<void> {
		await this.activateView();
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)) {
			const view = leaf.view;
			if (view instanceof ChatView) view.openHistoryDrawer();
		}
	}

	notifyViews(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)) {
			const view = leaf.view;
			if (view instanceof ChatView) view.onSettingsChanged();
		}
	}
}

function isLegacyConversationValid(x: unknown): x is ConversationSnapshot {
	if (!x || typeof x !== "object") return false;
	const s = x as Partial<ConversationSnapshot>;
	return (
		Array.isArray(s.messages) &&
		typeof s.createdAt === "number" &&
		typeof s.updatedAt === "number"
	);
}
