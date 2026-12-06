import {
	Component,
	Notice,
	setIcon,
	setTooltip,
	type App,
	type WorkspaceLeaf,
} from 'obsidian';

import type { FileGraphService } from '../core/file-graph-service';
import type { FileGraphStorage } from '../data/file-graph-storage';
import { isDefaultGraphName } from '../data/file-graph-data';
import type { PluginStateService } from '../data/plugin-state-service';

import {
	FileGraphActionModal,
	type GraphAction,
} from './file-graph-action-modal';

import { FilePilotError } from '../error';
import { t } from '../i18n';
interface GraphActionState {
	modalOpen: boolean;
}
export class FileGraphStatusBar extends Component {
	private overlayEl!: HTMLDivElement;
	private statusBarEl!: HTMLDivElement;
	private selector!: HTMLButtonElement;
	private menuEl!: HTMLDivElement;

	private activeName: string | null = null;
	private activeModal: FileGraphActionModal | null = null;

	private loaded = false;
	private refreshVersion = 0;
	private addedHostClass = false;

	constructor(
		private readonly app: App,
		private readonly graphContainer: HTMLElement,
		private readonly graphService: FileGraphService,
		private readonly storage: FileGraphStorage,
		private readonly stateService: PluginStateService,
		private readonly actionState: GraphActionState,
		private readonly onGraphsChanged: () => void,
	) {
		super();
	}

	onload(): void {
		this.loaded = true;

		const win = this.graphContainer.ownerDocument.defaultView;

		if (
			win?.getComputedStyle(this.graphContainer).position
			=== 'static'
		) {
			this.graphContainer.addClass(
				'file-pilot-graph-host',
			);

			this.addedHostClass = true;
		}

		this.overlayEl = this.graphContainer.createDiv({
			cls: 'file-pilot-graph-overlay',
		});

		this.statusBarEl = this.overlayEl.createDiv({
			cls: 'file-pilot-graph-status',
		});

		this.createToolbar();
		this.createMenu();
		this.refresh();

		const activeName = this.stateService.getActiveGraphName();
		if (activeName !== null && isDefaultGraphName(activeName)) {
			const notice = new Notice(t('graphDefaultWarning'), 6000);
			notice.containerEl.addClass('file-pilot-notice-warning');
		}
	}

	private createToolbar(): void {
		this.selector = this.statusBarEl.createEl(
			'button',
			{
				cls: 'file-pilot-graph-selector',
				text: t('graphUnsaved'),
			},
		);

		this.selector.setAttribute(
			'aria-expanded',
			'false',
		);

		this.registerDomEvent(
			this.selector,
			'click',
			() => this.toggleMenu(),
		);

		const saveButton = this.createToolbarButton(
			'save',
			t('graphSave'),
		);

		this.registerDomEvent(
			saveButton,
			'click',
			() => {
				this.openAction({
					kind: 'save',
					activeName: this.activeName,
				});
			},
		);

		const newButton = this.createToolbarButton(
			'plus',
			t('graphNew'),
		);

		// Graph creation will be enabled in a later stage.
		newButton.disabled = true;
		newButton.title = t('graphComingLater');
	}

	private createToolbarButton(
		icon: string,
		label: string,
	): HTMLButtonElement {
		const button = this.statusBarEl.createEl(
			'button',
			{
				cls: 'file-pilot-graph-toolbar-button',
			},
		);

		setIcon(button.createSpan(), icon);
		button.createSpan({ text: label });

		return button;
	}

	private createMenu(): void {
		const doc = this.statusBarEl.ownerDocument;

		this.menuEl = this.overlayEl.createDiv({
			cls: 'file-pilot-graph-menu',
		});

		this.menuEl.hidden = true;

		this.registerDomEvent(
			doc,
			'pointerdown',
			event => {
				const target = event.target as Node | null;

				if (
					!this.statusBarEl.contains(target) &&
					!this.menuEl.contains(target)
				) {
					this.closeMenu();
				}
			},
		);

		this.registerDomEvent(
			doc,
			'keydown',
			event => {
				if (
					event.key === 'Escape' &&
					!this.menuEl.hidden
				) {
					this.closeMenu();
					this.selector.focus();
				}
			},
		);
	}

	private toggleMenu(): void {
		if (!this.menuEl.hidden) {
			this.closeMenu();
			return;
		}

		this.menuEl.hidden = false;
		this.menuEl.setText(t('graphLoading'));

		this.selector.setAttribute(
			'aria-expanded',
			'true',
		);

		this.refresh();
	}

	private closeMenu(): void {
		this.menuEl.hidden = true;

		this.selector.setAttribute(
			'aria-expanded',
			'false',
		);
	}

	refresh(): void {
		if (
			!this.loaded ||
			this.statusBarEl.hidden
		) {
			return;
		}

		const version = ++this.refreshVersion;

		void this.storage.listGraphs()
			.then(names => {
				if (
					!this.loaded ||
					version !== this.refreshVersion
				) {
					return;
				}

				const activeName =
					this.stateService.getActiveGraphName();

				const defaultActive = activeName !== null && isDefaultGraphName(activeName);
				this.activeName = defaultActive
					? names.find(isDefaultGraphName) ?? null
					: activeName !== null && names.includes(activeName)
						? activeName
						: null;

				this.selector.setText(
					this.activeName !== null
						? t('graphCurrentGraph', {
							name: this.activeName,
						})
						: t('graphUnsaved'),
				);

				if (!this.menuEl.hidden) {
					this.renderMenu(names);
				}
			})
			.catch((error: unknown) => {
				if (
					!this.loaded ||
					version !== this.refreshVersion
				) {
					return;
				}

				console.error(
					'Failed to refresh graph list:',
					error,
				);

				const message = t('graphOperationFailed', {
					error: error instanceof Error
						? error.message
						: String(error),
				});

				if (!this.menuEl.hidden) {
					this.menuEl.setText(message);
				} else {
					new Notice(message);
				}
			});
	}

	private renderMenu(names: string[]): void {
		this.menuEl.empty();

		if (names.length === 0) {
			this.menuEl.createDiv({
				cls: 'file-pilot-graph-menu-empty',
				text: t('graphNoSavedGraphs'),
			});

			return;
		}

		this.menuEl.createDiv({
			cls: 'file-pilot-graph-menu-heading',
			text: t('graphSavedGraphs'),
		});

		for (const name of names) {
			const row = this.menuEl.createDiv({
				cls: 'file-pilot-graph-menu-row',
			});

			if (name === this.activeName) {
				row.addClass('is-active');
			}

			const nameButton = row.createEl('button', {
				cls: 'file-pilot-graph-menu-name',
				text: name === this.activeName
					? `✓ ${name}`
					: name,
			});

			// Graph switching will be enabled later.
			nameButton.disabled = true;
			nameButton.title = t('graphComingLater');

			if (isDefaultGraphName(name)) {
				const protectedEl = row.createSpan({
					cls: 'file-pilot-graph-menu-protected',
					attr: {
						tabindex: '0',
						'aria-label': t('graphDefaultProtected'),
					},
				});
				setIcon(protectedEl, 'lock');
				setTooltip(protectedEl, t('graphDefaultProtected'));
				this.menuEl.createDiv({
					cls: 'file-pilot-graph-menu-warning',
					text: t('graphDefaultWarning'),
				});
				continue;
			}

			this.createMenuButton(
				row,
				'pencil',
				t('graphRename'),
				() => {
					this.openAction({
						kind: 'rename',
						name,
					});
				},
			);

			this.createMenuButton(
				row,
				'trash-2',
				t('graphDelete'),
				() => {
					this.openAction({
						kind: 'delete',
						name,
					});
				},
			);
		}
	}

	private createMenuButton(
		parent: HTMLElement,
		icon: string,
		label: string,
		callback: () => void,
	): void {
		const button = parent.createEl('button', {
			cls: 'file-pilot-graph-menu-action',
			attr: {
				'aria-label': label,
			},
		});

		setIcon(button, icon);

		button.addEventListener('click', callback);
	}

	private openAction(action: GraphAction): void {
		this.closeMenu();

		if (this.stateService.isClearingData) {
			new Notice(t('clearInProgress'));
			return;
		}

		if (
			this.activeModal ||
			this.actionState.modalOpen
		) {
			new Notice(t('graphActionAlreadyOpen'));
			return;
		}

		if (this.stateService.isOperationInProgress) {
			new Notice(t('pluginOperationInProgress'));
			return;
		}

		const modal = new FileGraphActionModal(
			this.app,
			action,
			async (name, overwrite) => {
				try {
					return await this.stateService.runExclusive(
						action.kind,
						() => this.executeAction(action, name, overwrite),
					);
				} finally {
					this.onGraphsChanged();
				}
			},
			() => {
				if (this.activeModal !== modal) {
					return;
				}

				this.activeModal = null;
				this.actionState.modalOpen = false;
			},
		);

		this.activeModal = modal;
		this.actionState.modalOpen = true;

		try {
			modal.open();
		} catch (error) {
			this.activeModal = null;
			this.actionState.modalOpen = false;
			throw error;
		}
	}

	private async executeAction(
		action: GraphAction,
		name: string,
		overwrite: boolean,
	): Promise<string> {
		switch (action.kind) {
			case 'save': {
				if (!this.storage.isValidGraphName(name)) {
					throw new FilePilotError(
						'FILE_GRAPH_NAME_INVALID',
						`Invalid graph name: ${name}`,
					);
				}

				await this.validateSaveTarget(
					name,
					overwrite,
				);

				const snapshot =
					await this.graphService.captureGraph('all');

				await this.validateSaveTarget(
					name,
					overwrite,
				);

				await this.storage.saveGraph(
					name,
					snapshot,
				);

				return this.updateGraphState(
					name,
					false,
					t('graphSaved', { name }),
				);
			}

			case 'rename': {
				await this.storage.renameGraph(
					action.name,
					name,
				);

				const message = t('graphRenamed', {
					oldName: action.name,
					newName: name,
				});

				if (
					this.stateService.getActiveGraphName() ===
					action.name
				) {
					return this.updateGraphState(
						name,
						this.stateService.getGraphState().graphDirty,
						message,
					);
				}

				return message;
			}

			case 'delete': {
				const deleted =
					await this.storage.deleteGraph(action.name);

				if (!deleted) {
					throw new Error(
						t('graphMissing', {
							name: action.name,
						}),
					);
				}

				const message = t('graphDeleted', {
					name: action.name,
				});

				if (
					this.stateService.getActiveGraphName() ===
					action.name
				) {
					return this.updateGraphState(
						null,
						true,
						message,
					);
				}

				return message;
			}
		}
	}

	private async validateSaveTarget(
		name: string,
		overwrite: boolean,
	): Promise<void> {
		if (!overwrite) {
			await this.storage.assertGraphNameAvailable(name);
			return;
		}

		if (isDefaultGraphName(name)) {
			throw new FilePilotError('FILE_GRAPH_DEFAULT_PROTECTED');
		}

		// The active graph may have changed while the save dialog was open.
		if (this.stateService.getActiveGraphName() !== name) {
			throw new Error(t('graphActiveNameChanged'));
		}

		const names = await this.storage.listGraphs();

		if (!names.includes(name)) {
			throw new Error(
				t('graphMissing', { name }),
			);
		}
	}

	private async updateGraphState(
		name: string | null,
		dirty: boolean,
		message: string,
	): Promise<string> {
		try {
			await this.stateService.setGraphState(name, dirty);

			return message;
		} catch (error) {
			console.error(
				'Failed to persist graph state:',
				error,
			);

			return t('graphStateUpdateFailed', {
				message,
			});
		}
	}

	onunload(): void {
		this.loaded = false;
		this.refreshVersion++;

		this.activeModal?.dispose();
		this.activeModal = null;

		this.overlayEl.remove();

		if (this.addedHostClass) {
			this.graphContainer.removeClass(
				'file-pilot-graph-host',
			);

			this.addedHostClass = false;
		}
	}
}

interface GraphStatusBarEntry {
	container: HTMLElement;
	ownerWindow: Window;
	toolbar: FileGraphStatusBar;
}

export class FileGraphStatusBars extends Component {
	private readonly entries =
		new Map<WorkspaceLeaf, GraphStatusBarEntry>();

	private readonly closedWindows =
		new WeakSet<Window>();

	private readonly actionState: GraphActionState = {
		modalOpen: false,
	};

	private loaded = false;
	private updatePending = false;

	constructor(
		private readonly app: App,
		private readonly graphService: FileGraphService,
		private readonly storage: FileGraphStorage,
		private readonly stateService: PluginStateService,
	) {
		super();
	}

	onload(): void {
		this.loaded = true;

		const workspace = this.app.workspace;

		this.registerEvent(
			workspace.on('layout-change', () => {
				this.scheduleUpdate();
			}),
		);

		this.registerEvent(
			workspace.on('window-open', () => {
				this.scheduleUpdate();
			}),
		);

		this.registerEvent(
			workspace.on('window-close', (_, win) => {
				this.closedWindows.add(win);
				this.scheduleUpdate();
			}),
		);

		workspace.onLayoutReady(() => {
			this.scheduleUpdate();
		});
	}

	private scheduleUpdate(): void {
		if (!this.loaded || this.updatePending) {
			return;
		}

		this.updatePending = true;

		queueMicrotask(() => {
			this.updatePending = false;

			if (this.loaded) {
				this.updateToolbars();
			}
		});
	}

	private updateToolbars(): void {
		const graphs = new Map<
			WorkspaceLeaf,
			{
				container: HTMLElement;
				ownerWindow: Window;
			}
		>();

		this.app.workspace.iterateAllLeaves(leaf => {
			if (leaf.getViewState().type !== 'graph') {
				return;
			}

			const container = leaf.view.containerEl;
			const ownerWindow =
				container.ownerDocument.defaultView;

			if (
				!ownerWindow ||
				ownerWindow.closed ||
				this.closedWindows.has(ownerWindow)
			) {
				return;
			}

			graphs.set(leaf, {
				container,
				ownerWindow,
			});
		});

		// Remove closed graphs and toolbars moved to another window.
		for (const [leaf, entry] of this.entries) {
			const graph = graphs.get(leaf);

			if (
				!graph ||
				graph.container !== entry.container ||
				graph.ownerWindow !== entry.ownerWindow
			) {
				this.removeChild(entry.toolbar);
				this.entries.delete(leaf);
			}
		}

		// Create toolbars for newly opened or moved graphs.
		for (const [leaf, graph] of graphs) {
			if (this.entries.has(leaf)) {
				continue;
			}

			const toolbar = new FileGraphStatusBar(
				this.app,
				graph.container,
				this.graphService,
				this.storage,
				this.stateService,
				this.actionState,
				() => this.refresh(),
			);

			this.entries.set(leaf, {
				container: graph.container,
				ownerWindow: graph.ownerWindow,
				toolbar,
			});

			this.addChild(toolbar);
		}
	}

	refresh(): void {
		for (const { toolbar } of this.entries.values()) {
			toolbar.refresh();
		}
	}

	onunload(): void {
		this.loaded = false;
		this.entries.clear();
	}
}
