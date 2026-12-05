import { FileSystemAdapter, Plugin } from 'obsidian';
import { join } from 'node:path';
import { shell } from 'electron';
import { PluginStateService } from './data/plugin-state-service';
import { logger } from './utils/logger';
import { FilePilotSettingTab } from './ui/file-pilot-setting-tab';
import { t } from './i18n/index';
import { FileScanner } from './core/file-scanner';
import { ShadowNoteService } from './core/shadow-note-service';
import { FilePilotView, VIEW_TYPE } from './ui/file-pilot-view';
import { FileSyncService } from './core/file-sync';
import { FileActionService } from './core/file-action-service';
import type { SyncResult } from './core/file-sync';
import { ShadowNoteWatcher } from './core/shadow-note-watcher';
import {
	setShadowNotesHidden,
	registerFileGraphMenu,
	registerGraphRelationMenu,
} from './ui/obsidian-ui';
import type { FileRecord } from './core/file-interface';
import type { FileItemOpenAction } from './utils/file-item-gestures';
import { openWindowsFolder } from './utils/native-path-opener';
import { FileReferenceService } from './core/file-reference-service';
import {
	FileReferenceReadingRenderer,
	FILE_REFERENCE_HOVER_SOURCE,
} from './ui/file-reference-reading-renderer';
import {
	createFileReferenceEditorExtension,
} from './ui/file-reference-editor-extension';
import {
	FileReferenceSuggest,
	isInsideCode,
	isDirectlyBelowTable,
} from './ui/file-reference-suggest';
import { PortalNoteService } from './core/portal-note-service';
import { showPortalNoteFeedback, type PortalNoteFeedback } from './utils/portal-note-utils';
import type { FileGraphFeedback } from './utils/file-graph-utils';
import { FileGraphService } from './core/file-graph-service';
import { FileGraphStorage } from './data/file-graph-storage';
import { DEFAULT_GRAPH_NAME, areGraphRelationsEqual, getGraphScope } from './data/file-graph-data';
import { FileGraphStatusBars } from './ui/file-graph-status-bar';

export interface FullSyncResult {
	scan: SyncResult;
	portal: PortalNoteFeedback | { status: 'created' };
	graph: FileGraphFeedback | { status: 'skipped' };
}

export type GraphChangeCheckResult =
	| { status: 'unchanged'; name: string }
	| { status: 'changed'; name: string | null }
	| { status: 'unbound' }
	| { status: 'failure'; name: string; error: unknown };

export default class FilePilotPlugin extends Plugin {
	// The state service owns plugin settings and FileRecord data.
	public readonly stateService = new PluginStateService({
		loadData: () => this.loadData(),
		saveData: (data) => this.saveData(data),
	});
	private fileSyncService!: FileSyncService;
	private fileActionService!: FileActionService;
	public shadowNoteService!: ShadowNoteService;
	public shadowNoteWatcher!: ShadowNoteWatcher;
	public readonly fileReferenceService = new FileReferenceService();
	public portalNoteService!: PortalNoteService;
	public fileGraphService!: FileGraphService;
	public fileGraphStorage!: FileGraphStorage;
	private fileGraphStatusBars?: FileGraphStatusBars;

	async onload(): Promise<void> {

		// Load persisted plugin data.
		await this.stateService.load();
		// Initialize the file reference index.
		this.rebuildFileReferenceIndex();
		// Apply ShadowNotes visibility settings.
		this.applyShadowNotesVisibility();
		this.shadowNoteService = new ShadowNoteService(this.app);
		// Initialize file synchronization.
		this.fileSyncService = new FileSyncService(
			new FileScanner(),
			this.shadowNoteService,
			(records) => this.stateService.addFileRecords(records),
			() => this.stateService.getFileRecords(),
		);
		this.portalNoteService = new PortalNoteService(
			this.app,
			this.stateService,
			this.fileReferenceService,
			this.shadowNoteService,
		);
		this.fileActionService = new FileActionService(
			this.app,
			() => this.stateService.getRootPath(),
			(absolutePath, isDirectory) => {
				if (isDirectory && process.platform === 'win32') {
					return openWindowsFolder(absolutePath);
				}

				return shell.openPath(absolutePath);
			},
		);

		// Initialize the Shadow Note watcher.
		this.shadowNoteWatcher = new ShadowNoteWatcher(
			this.app.vault,
			this.app.metadataCache,
			this.stateService,
			() => {
				this.refreshViewFileList();
				this.rebuildFileReferenceIndex();
			},
			(record) => this.shadowNoteService.getFileSummary(record),
		);
		this.fileGraphService = new FileGraphService(
			this.app,
			this.stateService,
		);
		const adapter = this.app.vault.adapter;

		if (!(adapter instanceof FileSystemAdapter)) {
			throw new Error(
				'File Pilot requires a filesystem adapter',
			);
		}

		const pluginDirectory = this.manifest.dir ??
			`${this.app.vault.configDir}/plugins/${this.manifest.id}`;

		this.fileGraphStorage = new FileGraphStorage(
			join(
				adapter.getBasePath(),
				pluginDirectory,
				'graphs',
			),
		);
		this.fileGraphStatusBars = new FileGraphStatusBars(
			this.app,
			this.fileGraphService,
			this.fileGraphStorage,
			this.stateService,
		);

		this.addChild(this.fileGraphStatusBars);
		// Automatically update Portal Tree annotations when a File Summary changes.
		this.register(
			this.shadowNoteWatcher.onFileSummaryChanged(
				({ fileId, summary }) => {
					void this.portalNoteService
						.updateFileSummaryAnnotation(fileId, summary)
						.catch((error: unknown) => {
							console.error(
								'Failed to update Portal Tree annotation:',
								fileId,
								error,
							);
						});
				},
			),
		);

		this.addChild(this.shadowNoteWatcher);

		// Register settings.
		this.addSettingTab(
			new FilePilotSettingTab(this.app, this),
		);

		// Register the File Pilot view.
		this.registerView(
			VIEW_TYPE,
			(leaf) => new FilePilotView(leaf, this),
		);
		// Register File Pilot as a Page Preview source.
		this.registerHoverLinkSource(FILE_REFERENCE_HOVER_SOURCE, {
			display: t("pluginTitle"),
			defaultMod: true,
		});

		// Register file references in Markdown Reading Mode.
		const referenceRenderer = new FileReferenceReadingRenderer(
			this.app,
			this.fileReferenceService,
			(action, record) => this.executeFileItemAction(action, record),
		);

		this.registerMarkdownPostProcessor((element) => {
			referenceRenderer.render(element);
		});

		// Register file references in the CodeMirror editor.
		this.registerEditorExtension(
			createFileReferenceEditorExtension(
				this.fileReferenceService,
				this.app,
				(action, record) =>
					this.executeFileItemAction(action, record),
			),
		);

		const fileReferenceSuggest = new FileReferenceSuggest(
			this.app,
			this.fileReferenceService,
			() => this.stateService.getFileRecords(),
		);

		this.registerEditorSuggest(fileReferenceSuggest);

		// Register file actions for managed Shadow Notes.
		this.registerEvent(registerFileGraphMenu(
			this.app.workspace,
			this.stateService,
			this.fileActionService,
		));

		// Register graph relation editing for all Markdown notes.
		this.register(registerGraphRelationMenu(
			this.app,
			this.fileGraphService,
			this.shadowNoteService,
			this.stateService,
		));

		// Register the file reference insertion command.
		this.addCommand({
			id: "insert-file-reference",
			name: t('insertFileReferenceCommand'),
			icon: "file-search",

			editorCheckCallback: (checking, editor, ctx) => {
				// Disable the command inside code blocks.
				if (isInsideCode(editor, editor.getCursor())) {
					return false;
				}

				// Check command availability without executing it.
				if (checking) {
					return true;
				}

				// Insert a blank line when directly below a Markdown table.
				const insertText = isDirectlyBelowTable(editor)
					? "\n|||"
					: "|||";

				editor.replaceSelection(insertText);

				// Open suggestions after the slash command popover closes.
				window.requestAnimationFrame(() => {
					editor.focus();
					fileReferenceSuggest.openFromCommand(
						editor,
						ctx.file,
					);
				});

				return true;
			},
		});

		// Register the Portal Note directory tree update command.
		this.addCommand({
			id: 'update-portal-note-tree',
			name: t('updatePortalNoteTreeCommand'),
			callback: () => {
				void (async () => {
					try {
						const changed = await this.stateService.runExclusive(
							'portal',
							async () => {
								const tree =
									this.portalNoteService.buildCurrentPortalTree();
								return await this.portalNoteService.syncPortalNote(tree);
							},
						);

						showPortalNoteFeedback({
							status: 'success',
							changed,
						});
					} catch (error) {
						showPortalNoteFeedback({
							status: 'failure',
							error,
						});
					}
				})();
			},
		});

		// Add the ribbon icon.
		this.addRibbonIcon(
			'spline-pointer',
			t('filePilotRibbonTooltip'),
			() => {
				void this.activateFilePilotView().catch((error: unknown) => {
					console.error('Failed to activate File Pilot view', error);
				});
			},
		);

		logger.debug('Plugin loaded', {
			fileRecordCount: this.stateService.getFileRecordCount(),
		});
	}

	onunload(): void {
		setShadowNotesHidden(false);
		logger.debug('Plugin unloaded');
	}
	private async activateFilePilotView(): Promise<void> {
		const workspace = this.app.workspace;

		const existingLeaf =
			workspace.getLeavesOfType(VIEW_TYPE)[0];

		if (existingLeaf) {
			await workspace.revealLeaf(existingLeaf);
			return;
		}
		await workspace.ensureSideLeaf(
			VIEW_TYPE,
			'right',
			{
				active: true,
				reveal: true,
			},
		);
	}

	/**
	 * Check for unsaved graph changes, using the dirty flag before reading notes.
	 * The calling operation owns the exclusive lock.
	 */
	async checkActiveGraphChanges(): Promise<GraphChangeCheckResult> {
		const state = this.stateService.getGraphState();
		const name = state.activeGraphName;

		if (state.graphDirty) {
			return { status: 'changed', name };
		}

		if (name === null) {
			return { status: 'unbound' };
		}

		try {
			const scope = getGraphScope(name);
			const saved = await this.fileGraphStorage.loadGraph(
				scope === 'location' ? DEFAULT_GRAPH_NAME : name,
			);
			const current = await this.fileGraphService.captureGraph(scope);

			return {
				status: areGraphRelationsEqual(saved, current)
					? 'unchanged'
					: 'changed',
				name,
			};
		} catch (error) {
			return { status: 'failure', name, error };
		}
	}

	async syncFiles(): Promise<FullSyncResult> {
		return this.stateService.runExclusive('sync', async () => {
			const scan = await this.fileSyncService.syncFiles(
				this.stateService.getFileScope(),
			);

			// Rebuild references after new FileRecords are persisted.
			if (scan.importedCount > 0) {
				this.rebuildFileReferenceIndex();
			}

			try {
				const tree = this.portalNoteService.buildCurrentPortalTree();
				const created = await this.portalNoteService.createPortalNote(tree);
				const portal: FullSyncResult['portal'] = created
					? { status: 'created' }
					: {
						status: 'success',
						changed: await this.portalNoteService.syncPortalNote(tree),
					};

				// Update the graph only after the Portal Note succeeds.
				try {
					const plan = this.fileGraphService.buildLocationGraph(tree);
					const result = await this.fileGraphService.applyLocationGraph(plan);
					return {
						scan,
						portal,
						graph: {
							status: 'success',
							changed: result.updatedNoteCount > 0,
						},
					};
				} catch (error) {
					return { scan, portal, graph: { status: 'failure', error } };
				}
			} catch (error) {
				return {
					scan,
					portal: { status: 'failure', error },
					graph: { status: 'skipped' },
				};
			}
		});
	}

	refreshViewRootPath(): void {
		const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);

		for (const leaf of leaves) {
			if (leaf.view instanceof FilePilotView) {
				leaf.view.refreshRootPath();
			}
		}
	}

	refreshViewProjectName(): void {
		const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);

		for (const leaf of leaves) {
			if (leaf.view instanceof FilePilotView) {
				leaf.view.refreshProjectName();
			}
		}
	}

	refreshViewFileList(): void {
		const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);

		for (const leaf of leaves) {
			if (leaf.view instanceof FilePilotView) {
				leaf.view.refreshFileList();
			}
		}
	}

	private rebuildFileReferenceIndex(): void {
		const records = this.stateService.getFileRecords();

		this.fileReferenceService.rebuildReferenceIndex(records);
	}


	applyShadowNotesVisibility(): void {
		setShadowNotesHidden(
			this.stateService.getHideShadowNotesFlag()
		);
	}

	async clearUserData(): Promise<void> {
		await this.stateService.runExclusive('clear', async () => {
			// Finish all previously accepted data mutations.
			await this.stateService.waitForPendingMutations();

			// Delete the current Portal Note.
			await this.portalNoteService.deletePortalNote();

			// Delete the plugin-managed Shadow Notes.
			await this.shadowNoteService.deleteAllShadowNotes();

			// Finish previously queued note deletion handlers.
			await this.shadowNoteWatcher.waitForPendingDeletions();

			// Restore the default plugin data.
			await this.stateService.resetAllData();

			// Clear the reference index.
			this.rebuildFileReferenceIndex();

			this.refreshViewRootPath();
			this.refreshViewProjectName();
			this.refreshViewFileList();
			this.applyShadowNotesVisibility();

			this.fileGraphStatusBars?.refresh();
		});
	}

	async executeFileItemAction(
		action: FileItemOpenAction,
		record: FileRecord,
	): Promise<void> {
		await this.fileActionService.execute(
			action,
			record,
		);
	}

}
