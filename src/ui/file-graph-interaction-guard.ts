import type { App, EventRef } from 'obsidian';

import { t } from '../i18n';

const blockedEvents = [
	'keydown',
	'keypress',
	'keyup',
	'beforeinput',
	'compositionstart',
	'compositionupdate',
	'compositionend',
	'pointerdown',
	'pointermove',
	'pointerup',
	'pointercancel',
	'mousedown',
	'mousemove',
	'mouseup',
	'click',
	'dblclick',
	'auxclick',
	'contextmenu',
	'touchstart',
	'touchmove',
	'touchend',
	'wheel',
	'paste',
	'cut',
	'copy',
	'dragstart',
	'dragenter',
	'dragover',
	'drop',
] as const;

interface GuardedWindow {
	overlayEl: HTMLElement;
	controller: AbortController;
}

interface GuardPresentation {
	container: HTMLElement;
	ownerWindow: Window;
	interactive: boolean;
}

export class FileGraphInteractionGuard {
	private started = false;
	private disposed = false;

	private presentation: GuardPresentation | null = null;

	private readonly windows = new Map<Window, GuardedWindow>();
	private readonly workspaceEvents: EventRef[] = [];

	constructor(private readonly app: App) {}

	start(): void {
		if (this.started || this.disposed) {
			return;
		}

		this.started = true;
		const workspace = this.app.workspace;

		try {
			this.workspaceEvents.push(
				workspace.on('window-open', (_, win) => {
					try {
						this.protectWindow(win);
					} catch (error) {
						console.error('Failed to protect a newly opened graph operation window:', error);
					}
				}),
			);

			this.workspaceEvents.push(
				workspace.on('window-close', (_, win) => {
					this.releaseWindow(win);
				}),
			);

			for (const win of this.collectWindows()) {
				this.protectWindow(win);
			}
		} catch (error) {
			this.dispose();
			throw error;
		}
	}

	setPresentation(
		container: HTMLElement | null,
		interactive: boolean,
	): void {
		if (this.disposed) {
			return;
		}

		if (container === null) {
			this.presentation = null;
		} else {
			const win = container.ownerDocument.defaultView;

			if (win === null || win.closed || !container.isConnected) {
				throw new Error('Graph presentation is not attached to a live window.');
			}

			if (this.started) {
				this.protectWindow(win);
			}

			this.presentation = {
				container,
				ownerWindow: win,
				interactive,
			};
		}

		this.refreshOverlays();
	}

	private collectWindows(): Set<Window> {
		const workspace = this.app.workspace;
		const windows = new Set<Window>();

		windows.add(workspace.rootSplit.win);

		workspace.iterateAllLeaves(leaf => {
			const win = leaf.view.containerEl.ownerDocument.defaultView;

			if (win !== null && !win.closed) {
				windows.add(win);
			}
		});

		if (this.presentation !== null) {
			windows.add(this.presentation.ownerWindow);
		}

		return windows;
	}

	private readonly handleInteraction = (event: Event): void => {
		if (this.disposed) {
			return;
		}

		const presentation = this.presentation;

		if (
			presentation !== null &&
			presentation.interactive &&
			presentation.container.isConnected &&
			event.composedPath().includes(presentation.container)
		) {
			return;
		}

		if (event.cancelable) {
			event.preventDefault();
		}

		event.stopImmediatePropagation();
	};

	private protectWindow(win: Window): void {
		if (this.disposed || win.closed || this.windows.has(win)) {
			return;
		}

		const doc = win.document;
		const ownerWindow = doc.defaultView;

		if (ownerWindow === null || !doc.body) {
			throw new Error('Graph operation window is not ready for interaction protection.');
		}

		// Use the target window's AbortController for cross-window DOM listeners.
		const controller = new ownerWindow.AbortController();
		const overlayEl = doc.body.createDiv({
			cls: 'file-pilot-graph-interaction-overlay',
		});
		const entry: GuardedWindow = { overlayEl, controller };

		try {
			const messageEl = overlayEl.createDiv({
				cls: 'file-pilot-graph-interaction-message',
			});

			messageEl.createDiv({
				cls: 'file-pilot-graph-interaction-title',
				text: t('graphInteractionBlockedTitle'),
			});

			messageEl.createDiv({
				cls: 'file-pilot-graph-interaction-description',
				text: t('graphInteractionBlockedDescription'),
			});

			for (const eventName of blockedEvents) {
				win.addEventListener(eventName, this.handleInteraction, {
					capture: true,
					passive: false,
					signal: controller.signal,
				});
			}

			this.windows.set(win, entry);
			this.refreshOverlay(win, entry);
		} catch (error) {
			this.windows.delete(win);
			this.cleanupWindow(entry);
			throw error;
		}
	}

	private refreshOverlay(win: Window, entry: GuardedWindow): void {
		const presentation = this.presentation;

		entry.overlayEl.hidden =
			presentation !== null &&
			presentation.ownerWindow === win &&
			presentation.container.isConnected;
	}

	private refreshOverlays(): void {
		for (const [win, entry] of this.windows) {
			this.refreshOverlay(win, entry);
		}
	}

	private releaseWindow(win: Window): void {
		const entry = this.windows.get(win);

		if (this.presentation?.ownerWindow === win) {
			this.presentation = null;
		}

		if (entry !== undefined) {
			this.windows.delete(win);
			this.cleanupWindow(entry);
		}

		this.refreshOverlays();
	}

	private cleanupWindow(entry: GuardedWindow): void {
		try {
			entry.controller.abort();
		} catch (error) {
			console.error('Failed to remove graph interaction listeners:', error);
		}

		try {
			entry.overlayEl.remove();
		} catch (error) {
			console.error('Failed to remove graph interaction overlay:', error);
		}
	}

	dispose(): void {
		if (this.disposed) {
			return;
		}

		this.disposed = true;
		this.presentation = null;

		for (const event of this.workspaceEvents) {
			try {
				this.app.workspace.offref(event);
			} catch (error) {
				console.error('Failed to remove graph interaction workspace listener:', error);
			}
		}

		this.workspaceEvents.length = 0;

		for (const entry of this.windows.values()) {
			this.cleanupWindow(entry);
		}

		this.windows.clear();
	}
}
