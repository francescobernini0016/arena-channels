import {
	Editor,
	MarkdownRenderChild,
	MarkdownView,
	Notice,
	Plugin,
	TFile,
} from "obsidian";
import {
	ArenaBlock,
	blockDescription,
	blockId,
	blockImage,
	blockSourceUrl,
	blockText,
	blockTitle,
	CaptionSource,
	fetchChannelBlocks,
	ImageVariant,
	isTextBlock,
} from "./arena";
import { ArenaSettings, ArenaSettingTab, DEFAULT_SETTINGS } from "./settings";

interface BlockParams {
	channel: string;
	columns: number;
	gap: number;
	variant: ImageVariant;
	caption: CaptionSource;
	description: boolean;
	link: boolean;
	fullWidth: boolean;
}

interface RenderInstance {
	el: HTMLElement;
	source: string;
	channel: string;
	blocks?: ArenaBlock[];
	revision: number;
}

interface CacheEntry {
	blocks: ArenaBlock[];
	ts: number;
}

const VARIANTS: ImageVariant[] = ["small", "medium", "large", "original"];

/** An are.na/share/<code> link, which the API cannot resolve to a channel. */
const SHARE_LINK = /are\.na\/share\//i;

export default class ArenaChannelsPlugin extends Plugin {
	settings!: ArenaSettings;
	private cache = new Map<string, CacheEntry>();
	private instances = new Set<RenderInstance>();

	async onload(): Promise<void> {
		await this.loadSettings();
		this.addSettingTab(new ArenaSettingTab(this.app, this));

		this.registerMarkdownCodeBlockProcessor(
			"arena",
			async (source, el, ctx) => {
				const params = this.parseParams(source);
				if (!params.channel) {
					this.renderError(el, "Missing 'channel:' in the arena block.");
					return;
				}
				if (SHARE_LINK.test(params.channel)) {
					this.renderError(
						el,
						"Share links can't be read through the Are.na API. Use the " +
							"channel's address (are.na/<user>/<channel>) or its slug.",
					);
					return;
				}
				const instance: RenderInstance = { el, source, channel: params.channel, revision: 0 };
				const child = new MarkdownRenderChild(el);
				child.register(() => this.instances.delete(instance));
				this.instances.add(instance);
				ctx.addChild(child);
				await this.renderGrid(instance);
			},
		);

		this.addCommand({
			id: "refresh-arena-grids",
			name: "Refresh Are.na grids",
			callback: async () => {
				// Keep earlier, slower requests from repopulating the new cache.
				this.cache = new Map();
				await this.refreshAll();
				new Notice("Are.na grids refreshed.");
			},
		});

		this.addCommand({
			id: "insert-arena-block",
			name: "Insert Are.na channel block",
			editorCallback: (editor: Editor) => {
				editor.replaceSelection(
					"```arena\nchannel: your-channel-slug\n```\n",
				);
			},
		});

		this.registerEvent(
			this.app.workspace.on("file-open", (file) =>
				this.maybeOpenInReadingMode(file),
			),
		);
		// A note restored at startup is opened before this handler exists, and
		// its view may still be deferred; `active-leaf-change` fires once the
		// view is materialized and shown, which is when the flip actually sticks.
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => {
				if (leaf?.view instanceof MarkdownView) {
					void this.switchToReadingIfArena(leaf.view);
				}
			}),
		);
		// Belt and suspenders for the initial layout (e.g. the plugin enabled
		// while a note is already open).
		this.app.workspace.onLayoutReady(() => this.applyReadingModeToOpenLeaves());
	}

	onunload(): void {
		this.instances.clear();
		this.cache.clear();
	}

	/**
	 * Switch a freshly opened note to Reading view when it contains an arena
	 * block, so the grid is visible right away instead of as raw source.
	 */
	private async maybeOpenInReadingMode(file: TFile | null): Promise<void> {
		if (!this.settings.openInReadingMode || !file || file.extension !== "md") {
			return;
		}
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!view || view.file !== file) return;
		await this.switchToReadingIfArena(view);
	}

	/**
	 * Sweep every open markdown leaf — used once at startup. Works on the
	 * serialized view state rather than the view instance, so it also handles
	 * leaves whose views are still deferred (unloaded) after a restart.
	 */
	private async applyReadingModeToOpenLeaves(): Promise<void> {
		if (!this.settings.openInReadingMode) return;
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const vs = leaf.getViewState();
			const state = vs.state as { file?: string; mode?: string } | undefined;
			if (!state || typeof state.file !== "string" || state.mode === "preview") {
				continue;
			}
			const file = this.app.vault.getAbstractFileByPath(state.file);
			if (!(file instanceof TFile)) continue;
			const content = await this.app.vault.cachedRead(file);
			if (!this.settings.openInReadingMode || !this.hasArenaBlock(content)) continue;
			// Materialize a deferred view first, otherwise the restored source
			// mode overwrites our change once the view loads.
			await leaf.loadIfDeferred();
			const current = leaf.getViewState();
			if (!this.settings.openInReadingMode || current.type !== "markdown" ||
				current.state?.file !== state.file || current.state.mode === "preview") continue;
			await leaf.setViewState({ ...current, state: { ...current.state, mode: "preview" } });
		}
	}

	/** Flip a markdown view to Reading view if its note has an arena block. */
	private async switchToReadingIfArena(view: MarkdownView): Promise<void> {
		const file = view.file;
		if (!this.settings.openInReadingMode || !file || view.getMode() === "preview") return;
		const content = await this.app.vault.cachedRead(file);
		if (!this.settings.openInReadingMode || view.file !== file ||
			view.leaf.view !== view || view.getMode() === "preview" ||
			!this.hasArenaBlock(content)) return;
		await view.leaf.setViewState({
			type: "markdown",
			state: { ...view.getState(), mode: "preview" },
		});
	}

	/** True if the note has a fenced ```arena code block. */
	private hasArenaBlock(content: string): boolean {
		return /^[ \t]*`{3,}[ \t]*arena\b/m.test(content);
	}

	/** Redraw from existing data without refetching while a slider moves. */
	rerenderGrids(changed: keyof ArenaSettings): void {
		const layoutOnly = changed === "gap" || changed === "defaultColumns" || changed === "fullWidth";
		for (const instance of this.instances) {
			if (!instance.blocks) continue;
			const grid = instance.el.querySelector<HTMLElement>(".arena-grid");
			if (layoutOnly && grid) {
				this.applyLayout(grid, this.parseParams(instance.source));
			} else {
				this.drawGrid(instance, instance.blocks);
			}
		}
	}

	/* ---------------------------------------------------------------- params */

	private parseParams(source: string): BlockParams {
		const p: BlockParams = {
			channel: "",
			columns: this.settings.defaultColumns,
			gap: this.settings.gap,
			variant: this.settings.imageVariant,
			caption: this.settings.captionSource,
			description: this.settings.showDescription,
			link: this.settings.showLink,
			fullWidth: this.settings.fullWidth,
		};

		for (const raw of source.split("\n")) {
			const line = raw.trim();
			if (!line || line.startsWith("#")) continue;
			const idx = line.indexOf(":");
			if (idx === -1) {
				// Bare slug on its own line is allowed as a shortcut.
				if (!p.channel) p.channel = this.normalizeSlug(line);
				continue;
			}
			const key = line.slice(0, idx).trim().toLowerCase();
			const value = line.slice(idx + 1).trim();
			switch (key) {
				case "channel":
					p.channel = this.normalizeSlug(value);
					break;
				case "columns":
				case "column-width":
					if (Number.isFinite(Number(value))) p.columns = Number(value);
					break;
				case "gap":
					if (Number.isFinite(Number(value))) p.gap = Number(value);
					break;
				case "variant":
				case "quality":
					if (VARIANTS.includes(value as ImageVariant))
						p.variant = value as ImageVariant;
					break;
				case "caption":
				case "titles":
					p.caption = this.parseCaptionSource(value, p.caption);
					break;
				case "description":
				case "desc":
					p.description = this.parseBool(value, p.description);
					break;
				case "link":
				case "links":
					p.link = this.parseBool(value, p.link);
					break;
				case "fullwidth":
				case "full-width":
				case "wide":
					p.fullWidth = this.parseBool(value, p.fullWidth);
					break;
			}
		}
		return p;
	}

	private normalizeSlug(input: string): string {
		let v = input.trim();
		// Obsidian can turn a pasted URL into a Markdown link: use its target.
		const md = v.match(/^\[[^\]]*\]\(([^)\s]+)\)$/);
		if (md) v = md[1];
		// A share link's code is not a slug; keep it whole so it gets reported.
		if (SHARE_LINK.test(v)) return v;
		// API address: api.are.na/v3/channels/<slug>
		const api = v.match(/api\.are\.na\/v\d+\/channels\/([^/?#\s]+)/);
		if (api) return api[1];
		// Web address: are.na/<user>/<slug>
		const web = v.match(/are\.na\/[^/]+\/([^/?#\s]+)/);
		if (web) return web[1];
		return v;
	}

	private parseBool(value: string, fallback: boolean): boolean {
		const v = value.toLowerCase();
		if (["true", "yes", "on", "1"].includes(v)) return true;
		if (["false", "no", "off", "0"].includes(v)) return false;
		return fallback;
	}

	private parseCaptionSource(value: string, fallback: CaptionSource): CaptionSource {
		const v = value.toLowerCase();
		// `true`-ish keeps the legacy meaning (show the title).
		if (["title", "titles", "true", "yes", "on", "1"].includes(v)) return "title";
		if (["description", "desc"].includes(v)) return "description";
		if (["none", "false", "no", "off", "0"].includes(v)) return "none";
		return fallback;
	}

	/* --------------------------------------------------------------- render */

	private async renderGrid(instance: RenderInstance): Promise<void> {
		const { el, channel } = instance;
		const revision = ++instance.revision;
		instance.blocks = undefined;
		el.empty();
		el.createDiv({ cls: "arena-loading", text: "Loading Are.na…" });

		let blocks: ArenaBlock[];
		try {
			blocks = await this.getBlocks(channel);
		} catch (err) {
			if (!this.instances.has(instance) || revision !== instance.revision) return;
			const msg = err instanceof Error ? err.message : String(err);
			this.renderError(el, `Could not load "${channel}". ${msg}`);
			return;
		}

		// The note may have closed or refreshed while the request was in flight.
		if (!this.instances.has(instance) || revision !== instance.revision) return;
		instance.blocks = blocks;
		this.drawGrid(instance, blocks);
	}

	private drawGrid(instance: RenderInstance, blocks: ArenaBlock[]): void {
		const { el, source } = instance;
		const params = this.parseParams(source);
		el.empty();
		const grid = el.createDiv({ cls: "arena-grid" });
		this.applyLayout(grid, params);

		if (blocks.length === 0) {
			grid.createDiv({ cls: "arena-empty", text: "This channel has no blocks." });
			return;
		}

		for (const b of blocks) {
			this.renderCell(grid, b, params);
		}
	}

	private applyLayout(grid: HTMLElement, params: BlockParams): void {
		grid.toggleClass("arena-full-width", params.fullWidth);
		grid.style.setProperty("--arena-col", `${params.columns}px`);
		grid.style.setProperty("--arena-gap", `${params.gap}px`);
	}

	private renderCell(grid: HTMLElement, b: ArenaBlock, params: BlockParams): void {
		const cell = grid.createDiv({ cls: "arena-cell" });
		const id = blockId(b);
		const url = id ? `https://are.na/block/${id}` : null;
		const title = blockTitle(b);

		const img = blockImage(b, params.variant);
		if (img) {
			const host = url ? cell.createEl("a", { href: url }) : cell;
			host.createEl("img", {
				attr: { src: img, alt: title ?? "", loading: "lazy" },
			});
		} else if (isTextBlock(b)) {
			cell.createDiv({ cls: "arena-text", text: blockText(b) ?? "" });
		} else {
			const src = blockSourceUrl(b);
			if (src) {
				const box = cell.createDiv({ cls: "arena-text" });
				box.createEl("a", { href: src, text: src });
			}
		}

		const caption = this.captionFor(b, params.caption);
		if (caption) {
			cell.createDiv({ cls: "arena-cap", text: caption });
		}
		if (params.description) {
			const desc = blockDescription(b);
			if (desc) this.renderDescription(cell, desc);
		}
		if (params.link && url) {
			const s = cell.createDiv({ cls: "arena-src" });
			s.createEl("a", { href: url, text: "↗ Are.na" });
		}
	}

	private captionFor(b: ArenaBlock, source: CaptionSource): string | null {
		switch (source) {
			case "title":
				return blockTitle(b);
			case "description":
				return blockDescription(b);
			case "none":
				return null;
		}
	}

	/**
	 * Show a block's description collapsed to its first line. When the text
	 * overflows that line, the box becomes a click target that toggles
	 * between the clamped first line and the full text.
	 */
	private renderDescription(cell: HTMLElement, desc: string): void {
		const box = cell.createDiv({ cls: "arena-desc mod-collapsed", text: desc });
		box.win.requestAnimationFrame(() => {
			// No toggle needed if the whole description already fits one line.
			if (box.scrollHeight - box.clientHeight <= 1) {
				box.removeClass("mod-collapsed");
				return;
			}
			box.addClass("mod-clickable");
			box.setAttribute("role", "button");
			box.addEventListener("click", () => {
				box.toggleClass("mod-collapsed", !box.hasClass("mod-collapsed"));
			});
		});
	}

	private renderError(el: HTMLElement, message: string): void {
		el.empty();
		el.createDiv({ cls: "arena-error", text: message });
	}

	private async refreshAll(): Promise<void> {
		for (const inst of [...this.instances]) {
			if (this.instances.has(inst)) await this.renderGrid(inst);
		}
	}

	/* ---------------------------------------------------------------- fetch */

	private async getBlocks(slug: string): Promise<ArenaBlock[]> {
		const cache = this.cache;
		const hit = cache.get(slug);
		const ttl = this.settings.cacheMinutes * 60 * 1000;
		if (hit && ttl > 0 && Date.now() - hit.ts < ttl) {
			return hit.blocks;
		}
		const blocks = await fetchChannelBlocks(slug, this.settings.token);
		if (ttl > 0) cache.set(slug, { blocks, ts: Date.now() });
		return blocks;
	}

	/* ------------------------------------------------------------- settings */

	async loadSettings(): Promise<void> {
		const data = ((await this.loadData()) ?? {}) as Record<string, unknown>;
		// Migrate the pre-1.1 boolean caption toggle to the caption source.
		if (data.captionSource === undefined && typeof data.showCaption === "boolean") {
			data.captionSource = data.showCaption ? "title" : "none";
		}
		delete data.showCaption;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}
}
