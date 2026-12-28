import { App, PluginSettingTab, Setting } from "obsidian";
import type ArenaChannelsPlugin from "./main";
import type { CaptionSource, ImageVariant } from "./arena";

export interface ArenaSettings {
	token: string;
	defaultColumns: number;
	gap: number;
	imageVariant: ImageVariant;
	captionSource: CaptionSource;
	showDescription: boolean;
	showLink: boolean;
	fullWidth: boolean;
	openInReadingMode: boolean;
	cacheMinutes: number;
}

export const DEFAULT_SETTINGS: ArenaSettings = {
	token: "",
	defaultColumns: 240,
	gap: 14,
	imageVariant: "medium",
	captionSource: "title",
	showDescription: false,
	showLink: true,
	fullWidth: true,
	openInReadingMode: false,
	cacheMinutes: 30,
};

// The same rows drive Obsidian's settings search (1.13+) and the older UI.
const GROUPS = [
	{
		heading: "Grid",
		items: [
			{
				name: "Column width",
				desc: "Target width in pixels. Wider columns fit fewer items per row.",
				control: { type: "slider", key: "defaultColumns", min: 120, max: 480, step: 10 },
			},
			{
				name: "Gap",
				desc: "Space between items in pixels.",
				control: { type: "slider", key: "gap", min: 0, max: 40, step: 1 },
			},
			{
				name: "Image quality",
				desc: "Larger variants look sharper but load more data.",
				control: {
					type: "dropdown", key: "imageVariant",
					options: { small: "Small", medium: "Medium", large: "Large", original: "Original" },
				},
			},
			{
				name: "Caption",
				desc: "Choose the text displayed under each block.",
				control: {
					type: "dropdown", key: "captionSource",
					options: { title: "Title", description: "Description", none: "Nothing" },
				},
			},
			{
				name: "Show description",
				desc: "Show the first line below the caption. Click to expand.",
				control: { type: "toggle", key: "showDescription" },
			},
			{
				name: "Full width",
				desc: "Use the full pane width for notes with an Are.na grid.",
				control: { type: "toggle", key: "fullWidth" },
			},
			{
				name: "Open in Reading view",
				desc: "Switch to Reading view when opening a note with an Are.na block. Press Ctrl/Cmd+E to edit.",
				control: { type: "toggle", key: "openInReadingMode" },
			},
			{
				name: "Show Are.na links",
				desc: "Display a link back to each block on Are.na.",
				control: { type: "toggle", key: "showLink" },
			},
		],
	},
	{
		heading: "Sync",
		items: [
			{
				name: "Cache duration",
				desc: "Minutes to reuse channel data. Run “Refresh Are.na grids” to force an update.",
				control: { type: "slider", key: "cacheMinutes", min: 0, max: 240, step: 5 },
			},
		],
	},
] as const;

const TOKEN_NAME = "Are.na access token";
const TOKEN_DESC = "Personal Access Token from are.na/settings/personal-access-tokens. Required only for private channels.";
const USAGE = "Add an arena code block to a note with the line “channel: your-channel-slug”.";

export class ArenaSettingTab extends PluginSettingTab {
	constructor(app: App, private readonly arena: ArenaChannelsPlugin) {
		super(app, arena);
	}

	getSettingDefinitions() {
		return [
			{
				name: TOKEN_NAME,
				desc: TOKEN_DESC,
				render: (setting: Setting) => this.renderToken(setting),
			},
			...GROUPS.map(({ heading, items }) => ({
				type: "group" as const, heading, items: [...items],
			})),
			{ name: "Usage", desc: USAGE },
		];
	}

	private renderToken(setting: Setting): void {
		setting.addText((text) => {
			text.inputEl.type = "password";
			text.setPlaceholder("Paste token")
				.setValue(this.arena.settings.token)
				.onChange((value) => this.setControlValue("token", value.trim()));
		});
	}

	async setControlValue(key: keyof ArenaSettings, value: unknown): Promise<void> {
		const settings = this.arena.settings;
		if (typeof value !== typeof settings[key] || settings[key] === value) return;
		Object.assign(settings, { [key]: value });
		await this.arena.saveSettings();
		if (key !== "token" && key !== "cacheMinutes" && key !== "openInReadingMode") {
			this.arena.rerenderGrids(key);
		}
	}

	/** Fallback for Obsidian versions before declarative settings. */
	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		this.renderToken(new Setting(containerEl).setName(TOKEN_NAME).setDesc(TOKEN_DESC));

		for (const { heading, items } of GROUPS) {
			new Setting(containerEl).setName(heading).setHeading();
			for (const { name, desc, control } of items) {
				const row = new Setting(containerEl).setName(name).setDesc(desc);
				const settings = this.arena.settings;
				const change = (value: unknown) => this.setControlValue(control.key, value);
				switch (control.type) {
					case "slider":
						row.addSlider((s) => s.setLimits(control.min, control.max, control.step)
							.setValue(settings[control.key]).onChange(change));
						break;
					case "toggle":
						row.addToggle((t) => t.setValue(settings[control.key]).onChange(change));
						break;
					case "dropdown":
						row.addDropdown((d) => d.addOptions(control.options)
							.setValue(settings[control.key]).onChange(change));
						break;
				}
			}
		}
		new Setting(containerEl).setName("Usage").setDesc(USAGE);
	}
}
