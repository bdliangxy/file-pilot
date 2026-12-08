import {
	Component,
	Notice,
	setIcon,
	setTooltip,
	type App,
	type WorkspaceLeaf,
} from 'obsidian';

import type {
	FileGraphWorkflowService,
	GraphCreateMode,
	GraphCreateResult,
	GraphSwitchResult,
	GraphTransitionContext,
	GraphTransitionDecision,
} from '../core/file-graph-workflow-service';
import type { FileGraphStorage } from '../data/file-graph-storage';
import { isDefaultGraphName } from '../data/file-graph-data';
import type { PluginStateService } from '../data/plugin-state-service';

import {
	FileGraphActionModal,
	type GraphAction,
} from './file-graph-action-modal';

import { FileGraphCreateModal } from './file-graph-create-modal';
import { FileGraphTransitionModal } from './file-graph-transition-modal';
import { FileGraphProgressModal } from './file-graph-progress-modal';
import { FileGraphInteractionGuard } from './file-graph-interaction-guard';
import { FileGraphResultPanel } from './file-graph-result-panel';
import type { GraphProgress } from '../utils/file-graph-progress-utils';
import { getGraphOperationErrorMessage } from '../utils/file-graph-utils';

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
		private readonly workflowService: FileGraphWorkflowService,
		private readonly storage: FileGraphStorage,
		private readonly stateService: PluginStateService,
		private readonly actionState: GraphActionState,
		private readonly onGraphsChanged: () => void,
		private readonly onSwitchRequested: (targetName: string) => Promise<void>,
		private readonly onCreateRequested: () => Promise<void>,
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

		this.registerDomEvent(newButton, 'click', () => {
			this.closeMenu();
			void this.onCreateRequested();
		});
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

				this.activeName = activeName === null
					? null
					: names.find(name => name.toLowerCase() === activeName.toLowerCase()) ?? null;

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
			const isActive = name === this.activeName;
			const row = this.menuEl.createDiv({
				cls: 'file-pilot-graph-menu-row',
			});

			if (isActive) {
				row.addClass('is-active');
			}

			const nameButton = row.createEl('button', {
				cls: 'file-pilot-graph-menu-name',
				text: isActive
					? `✓ ${name}`
					: name,
			});

			nameButton.disabled = isActive;
			if (!isActive) {
				nameButton.addEventListener('click', () => {
					this.closeMenu();
					void this.onSwitchRequested(name);
				});
			}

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

			if (!isActive) {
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
				const result = await this.workflowService.saveWorkingGraph(
					name,
					overwrite,
				);
				const message = t('graphSaved', { name });

				if (result.status === 'state-failure') {
					console.error(
						'Failed to persist graph state:',
						result.error,
					);
					return t('graphStateUpdateFailed', { message });
				}

				return message;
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
				const activeName = this.stateService.getActiveGraphName();

				if (
					activeName !== null &&
					activeName.toLowerCase() === action.name.toLowerCase()
				) {
					throw new FilePilotError('FILE_GRAPH_ACTIVE_DELETE_PROTECTED');
				}

				const deleted =
					await this.storage.deleteGraph(action.name);

				if (!deleted) {
					throw new Error(
						t('graphMissing', {
							name: action.name,
						}),
					);
				}

				return t('graphDeleted', {
					name: action.name,
				});
			}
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

type GraphTransitionRequest =
	| { kind: 'switch'; targetName: string }
	| { kind: 'create'; mode: GraphCreateMode };

type GraphTransitionPresentation =
	| {
		kind: 'create' | 'decision';
		modal: FileGraphCreateModal | FileGraphTransitionModal;
		ownerWindow: Window;
		cancel: () => void;
	}
	| {
		kind: 'progress';
		modal: FileGraphProgressModal;
		ownerWindow: Window;
	};

interface GraphTransitionSession {
	ownerWindow: Window;
	presentation: GraphTransitionPresentation | null;
	guard: FileGraphInteractionGuard | null;
}

export class FileGraphStatusBars extends Component {
	private readonly entries =
		new Map<WorkspaceLeaf, GraphStatusBarEntry>();

	private readonly closedWindows =
		new WeakSet<Window>();

	private readonly actionState: GraphActionState = {
		modalOpen: false,
	};

	private activeTransition: GraphTransitionSession | null = null;
	private readonly resultPanels = new Map<Window, FileGraphResultPanel>();

	private loaded = false;
	private updatePending = false;

	constructor(
		private readonly app: App,
		private readonly workflowService: FileGraphWorkflowService,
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
				this.handleTransitionWindowClose(win);
				this.scheduleUpdate();
			}),
		);

		workspace.onLayoutReady(() => {
			this.scheduleUpdate();
		});
	}

	async requestSwitch(targetName: string, ownerWindow: Window): Promise<void> {
		await this.runTransitionRequest(ownerWindow, { kind: 'switch', targetName });
	}

	async requestCreate(ownerWindow: Window): Promise<void> {
		await this.runTransitionRequest(ownerWindow, { kind: 'create' });
	}

	private isLiveWindow(win: Window): boolean {
		return !win.closed && !this.closedWindows.has(win);
	}

	private isCurrentTransition(session: GraphTransitionSession): boolean {
		return this.loaded && this.activeTransition === session;
	}

	private async runTransitionRequest(
		ownerWindow: Window,
		intent: Extract<GraphTransitionRequest, { kind: 'switch' }> | { kind: 'create' },
	): Promise<void> {
		if (!this.loaded || !this.isLiveWindow(ownerWindow)) {
			return;
		}

		if (this.stateService.isClearingData) {
			new Notice(t('clearInProgress'));
			return;
		}

		if (this.actionState.modalOpen) {
			new Notice(t('graphActionAlreadyOpen'));
			return;
		}

		if (this.stateService.isOperationInProgress) {
			new Notice(t('pluginOperationInProgress'));
			return;
		}

		const session: GraphTransitionSession = {
			ownerWindow,
			presentation: null,
			guard: null,
		};
		this.activeTransition = session;
		this.actionState.modalOpen = true;

		let result: GraphSwitchResult | GraphCreateResult | undefined;

		try {
			let request: GraphTransitionRequest;
			if (intent.kind === 'create') {
				const mode = await this.requestCreateMode(session);
				if (
					mode === null ||
					!this.isCurrentTransition(session) ||
					!this.isLiveWindow(ownerWindow)
				) {
					return;
				}
				request = { kind: 'create', mode };
			} else {
				request = intent;
			}

			result = await this.executeTransition(request, session);
		} catch (error) {
			console.error('Failed to execute graph transition:', error);
			if (this.isCurrentTransition(session)) {
				new Notice(getGraphOperationErrorMessage(error));
			}
		} finally {
			this.cleanupTransition(session);
			if (this.activeTransition === session) {
				this.activeTransition = null;
				this.actionState.modalOpen = false;
			}
			if (this.loaded) {
				this.refresh();
			}
		}

		if (result !== undefined && this.loaded) {
			this.presentTransitionResult(session.ownerWindow, result);
		}
	}

	private requestCreateMode(session: GraphTransitionSession): Promise<GraphCreateMode | null> {
		return this.requestChoice<GraphCreateMode | null>(
			session,
			'create',
			resolve => new FileGraphCreateModal(this.app, resolve),
			null,
		);
	}

	private async executeTransition(
		request: GraphTransitionRequest,
		session: GraphTransitionSession,
	): Promise<GraphSwitchResult | GraphCreateResult> {
		return this.stateService.runExclusive(request.kind, async () => {
			const guard = new FileGraphInteractionGuard(this.app);
			session.guard = guard;

			try {
				guard.start();
				this.openProgress(session, request.kind);

				const resolveChanges = (context: GraphTransitionContext) =>
					this.resolveTransitionDecision(session, request.kind, context);
				const onProgress = (progress: GraphProgress): void =>
					this.updateProgress(session, progress);

				if (request.kind === 'switch') {
					return await this.workflowService.switchGraph(
						request.targetName,
						resolveChanges,
						onProgress,
					);
				}

				return await this.workflowService.createGraph(
					request.mode,
					resolveChanges,
					onProgress,
				);
			} finally {
				this.cleanupTransition(session);
			}
		});
	}

	private async resolveTransitionDecision(
		session: GraphTransitionSession,
		operation: GraphTransitionRequest['kind'],
		context: GraphTransitionContext,
	): Promise<GraphTransitionDecision> {
		if (!this.isCurrentTransition(session)) {
			return { action: 'cancel' };
		}

		this.closePresentation(session);

		const decision = await this.requestChoice<GraphTransitionDecision>(
			session,
			'decision',
			resolve => new FileGraphTransitionModal(
				this.app,
				context,
				name => this.storage.assertGraphNameAvailable(name),
				resolve,
			),
			{ action: 'cancel' },
		);

		if (decision.action === 'cancel' || !this.isCurrentTransition(session)) {
			return { action: 'cancel' };
		}

		this.openProgress(session, operation);
		return decision;
	}

	private requestChoice<T>(
		session: GraphTransitionSession,
		kind: 'create' | 'decision',
		createModal: (resolve: (value: T) => void) => FileGraphCreateModal | FileGraphTransitionModal,
		cancelValue: T,
	): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			let settled = false;
			let presentation: GraphTransitionPresentation | null = null;

			const settle = (value: T): void => {
				if (settled) {
					return;
				}
				settled = true;

				if (presentation !== null && session.presentation === presentation) {
					session.presentation = null;
					try {
						session.guard?.setPresentation(null, false);
					} catch (error) {
						reject(error instanceof Error ? error : new Error(String(error)));
						return;
					}
				}

				resolve(value);
			};

			try {
				const modal = createModal(settle);
				presentation = {
					kind,
					modal,
					ownerWindow: session.ownerWindow,
					cancel: () => settle(cancelValue),
				};
				session.presentation = presentation;
				modal.open();

				// A native modal may settle synchronously during opening.
				if (!settled) {
					presentation.ownerWindow = this.getPresentationWindow(modal.containerEl);
					session.guard?.setPresentation(modal.containerEl, true);
				}
			} catch (error) {
				settled = true;
				reject(error instanceof Error ? error : new Error(String(error)));
				this.tryCleanup(() => this.closePresentation(session));
			}
		});
	}

	private getPresentationWindow(container: HTMLElement): Window {
		const win = container.ownerDocument.defaultView;
		if (win === null || !this.isLiveWindow(win) || !container.isConnected) {
			throw new Error('Graph operation presentation is not attached to a live window.');
		}
		return win;
	}

	private openProgress(
		session: GraphTransitionSession,
		operation: GraphTransitionRequest['kind'],
	): void {
		if (!this.isCurrentTransition(session)) {
			throw new Error('Graph transition is no longer active.');
		}

		const modal = new FileGraphProgressModal(this.app, operation);
		const presentation: GraphTransitionPresentation = {
			kind: 'progress',
			modal,
			ownerWindow: session.ownerWindow,
		};
		session.presentation = presentation;
		modal.open();
		presentation.ownerWindow = this.getPresentationWindow(modal.containerEl);
		session.guard?.setPresentation(modal.containerEl, false);
	}

	private updateProgress(session: GraphTransitionSession, progress: GraphProgress): void {
		if (this.isCurrentTransition(session) && session.presentation?.kind === 'progress') {
			session.presentation.modal.updateProgress(progress);
		}
	}

	private closePresentation(session: GraphTransitionSession): void {
		const presentation = session.presentation;
		session.presentation = null;

		try {
			session.guard?.setPresentation(null, false);
		} finally {
			if (presentation !== null) {
				if (presentation.kind === 'progress') {
					presentation.modal.finish();
				} else {
					try {
						presentation.modal.close();
					} finally {
						presentation.cancel();
					}
				}
			}
		}
	}

	private tryCleanup(cleanup: () => void): void {
		try {
			cleanup();
		} catch (error) {
			console.error('Failed to clean up graph transition UI:', error);
		}
	}

	private cleanupTransition(session: GraphTransitionSession): void {
		this.tryCleanup(() => this.closePresentation(session));
		const guard = session.guard;
		session.guard = null;
		if (guard !== null) {
			this.tryCleanup(() => guard.dispose());
		}
	}

	private handleTransitionWindowClose(win: Window): void {
		const session = this.activeTransition;
		if (session?.presentation?.ownerWindow === win) {
			this.tryCleanup(() => this.closePresentation(session));
		}
		this.removeResultPanel(win);
	}

	private presentTransitionResult(
		ownerWindow: Window,
		result: GraphSwitchResult | GraphCreateResult,
	): void {
		if (result.status === 'cancelled' || result.status === 'unchanged') {
			return;
		}

		const switching = 'targetName' in result;
		if (result.status === 'failure') {
			console.error('Graph transition failed:', result);
			new Notice(t(switching ? 'graphResultSwitchFailed' : 'graphResultCreateFailed'));
		} else if (result.status === 'partial') {
			new Notice(t('graphResultPartial'));
		} else {
			new Notice(t(switching ? 'graphResultComplete' : 'graphResultCreated'));
		}

		const win = this.isLiveWindow(ownerWindow)
			? ownerWindow
			: this.app.workspace.rootSplit.win;

		if (!this.isLiveWindow(win)) {
			return;
		}

		try {
			this.showResultPanel(win, result);
		} catch (error) {
			// The operation has completed; a report failure must not alter its result.
			console.error('Failed to display graph transition report:', error);
		}
	}

	private showResultPanel(win: Window, result: GraphSwitchResult | GraphCreateResult): void {
		this.removeResultPanel(win);

		const panel = new FileGraphResultPanel(win.document, result, () => {
			if (this.resultPanels.get(win) === panel) {
				this.removeResultPanel(win);
			}
		});

		this.resultPanels.set(win, panel);
		try {
			this.addChild(panel);
		} catch (error) {
			this.removeResultPanel(win);
			throw error;
		}
	}

	private removeResultPanel(win: Window): void {
		const panel = this.resultPanels.get(win);
		if (panel !== undefined) {
			this.resultPanels.delete(win);
			this.tryCleanup(() => this.removeChild(panel));
		}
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
				this.workflowService,
				this.storage,
				this.stateService,
				this.actionState,
				() => this.refresh(),
				name => this.requestSwitch(name, graph.ownerWindow),
				() => this.requestCreate(graph.ownerWindow),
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
		if (this.activeTransition !== null) {
			this.cleanupTransition(this.activeTransition);
		}
		for (const win of this.resultPanels.keys()) {
			this.removeResultPanel(win);
		}
		this.entries.clear();
	}
}
