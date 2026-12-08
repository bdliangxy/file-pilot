import { Modal, type App } from 'obsidian';

import type { GraphProgress } from '../utils/file-graph-progress-utils';
import { t } from '../i18n';

const stageKeys = {
	resolve: 'graphProgressResolve',
	plan: 'graphProgressPlan',
	write: 'graphProgressWrite',
	'commit-state': 'graphProgressCommitState',
	rollback: 'graphProgressRollback',
	'recover-state': 'graphProgressRecoverState',
} as const;

const countKeys = {
	plan: 'graphProgressPlanCount',
	write: 'graphProgressWriteCount',
	rollback: 'graphProgressRollbackCount',
} as const;

export class FileGraphProgressModal extends Modal {
	private finished = false;
	private elements: {
		stage: HTMLElement;
		progress: HTMLProgressElement;
		count: HTMLElement;
	} | null = null;

	constructor(
		app: App,
		private readonly operation: 'switch' | 'create',
	) {
		super(app);
	}

	onOpen(): void {
		if (this.finished) {
			super.close();
			return;
		}

		this.setTitle(this.operation === 'switch'
			? t('graphProgressSwitchTitle')
			: t('graphProgressCreateTitle'));

		this.modalEl.addClass('file-pilot-graph-progress-modal');

		this.elements = {
			stage: this.contentEl.createDiv({
				cls: 'file-pilot-graph-progress-stage',
				attr: { 'aria-live': 'polite' },
			}),
			progress: this.contentEl.createEl('progress', {
				cls: 'file-pilot-graph-progress-bar',
			}),
			count: this.contentEl.createDiv({
				cls: 'file-pilot-graph-progress-count',
			}),
		};

		this.contentEl.createEl('p', {
			cls: 'file-pilot-graph-progress-warning',
			text: t('graphProgressWarning'),
		});

		this.renderProgress(t('graphProgressPreparing'));
	}

	updateProgress(progress: GraphProgress): void {
		if (this.finished || this.elements === null) {
			return;
		}

		const stage = t(stageKeys[progress.stage]);

		if ('completed' in progress) {
			this.renderProgress(stage, {
				completed: progress.completed,
				total: progress.total,
				text: t(countKeys[progress.stage], {
					completed: progress.completed,
					total: progress.total,
				}),
			});
		} else {
			this.renderProgress(stage);
		}
	}

	private renderProgress(
		stage: string,
		count?: {
			completed: number;
			total: number;
			text: string;
		},
	): void {
		if (this.elements === null) {
			return;
		}

		const { stage: stageEl, progress, count: countEl } = this.elements;

		if (stageEl.textContent !== stage) {
			stageEl.setText(stage);
		}

		progress.setAttribute('aria-label', stage);

		if (count !== undefined && count.total > 0) {
			progress.hidden = false;
			progress.max = count.total;
			progress.value = count.completed;
			countEl.setText(count.text);
			return;
		}

		progress.max = 1;
		progress.removeAttribute('value');
		progress.hidden = count !== undefined;

		countEl.setText(count === undefined
			? t('graphProcessing')
			: t('graphProgressNoWork'));
	}

	close(): void {
		// Prevent user dismissal during graph operations.
	}

	onHistoryBack(): void {
		// Prevent dismissal through navigation history.
	}

	finish(): void {
		if (this.finished) {
			return;
		}

		this.finished = true;
		super.close();
	}

	onClose(): void {
		this.finished = true;
		this.elements = null;
		this.contentEl.empty();
	}
}
