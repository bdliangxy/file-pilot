import { Modal, Setting, type App } from 'obsidian';
import type { GraphSyncDecision } from '../core/file-graph-workflow-service';
import { t } from '../i18n';
import { getGraphOperationErrorMessage } from '../utils/file-graph-utils';

export class FileGraphSyncModal extends Modal {
	private settled = false;
	private validating = false;

	constructor(
		app: App,
		private readonly activeName: string | null,
		private readonly validateName: (name: string) => Promise<void>,
		private readonly resolve: (decision: GraphSyncDecision) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle(t('graphSyncUnsavedTitle'));
		this.modalEl.addClass('file-pilot-graph-action-modal');
		this.contentEl.createEl('p', {
			text: this.activeName === null
				? t('graphSyncInitialDescription')
				: t('graphSyncUnsavedDescription'),
		});

		const fields = this.contentEl.createEl('fieldset', {
			cls: 'file-pilot-graph-action-fields',
		});
		let action: 'save-as' | 'discard' = 'save-as';
		let name = '';

		const modeSetting = new Setting(fields)
			.setName(t('graphSyncDecision'));
		const nameSetting = new Setting(fields)
			.setName(t('graphName'))
			.addText(text => {
				text.onChange(value => { name = value.trim(); });
			});
		const discardWarning = fields.createEl('p', {
			cls: 'file-pilot-graph-sync-discard-warning',
			text: t('graphSyncDiscardWarning'),
		});
		discardWarning.hidden = true;

		const feedbackEl = fields.createDiv({
			cls: 'file-pilot-graph-action-feedback',
			attr: { 'aria-live': 'polite' },
		});
		modeSetting.addDropdown(dropdown => {
			dropdown
				.addOption('save-as', t('graphSyncSaveAs'))
				.addOption('discard', t('graphSyncDiscard'))
				.setValue(action)
				.onChange(value => {
					action = value === 'discard' ? 'discard' : 'save-as';
					nameSetting.settingEl.hidden = action === 'discard';
					discardWarning.hidden = action !== 'discard';
					feedbackEl.empty();
				});
		});

		new Setting(this.contentEl)
			.addButton(button => {
				button.setButtonText(t('graphCancel'))
					.onClick(() => this.close());
			})
			.addButton(button => {
				button.setButtonText(t('graphSyncContinue'))
					.setCta()
					.onClick(() => {
						void this.submit(action, name, fields, feedbackEl);
					});
			});
	}

	private async submit(
		action: 'save-as' | 'discard',
		name: string,
		fields: HTMLFieldSetElement,
		feedbackEl: HTMLElement,
	): Promise<void> {
		if (this.settled || this.validating) {
			return;
		}

		if (action === 'discard') {
			this.finish({ action: 'discard' });
			return;
		}

		this.validating = true;
		fields.disabled = true;
		feedbackEl.removeClass('is-error');
		feedbackEl.setText(t('graphProcessing'));

		try {
			await this.validateName(name);
			if (!this.settled) {
				this.finish({ action: 'save-as', name });
			}
		} catch (error) {
			if (!this.settled) {
				feedbackEl.addClass('is-error');
				feedbackEl.setText(getGraphOperationErrorMessage(error));
			}
		} finally {
			this.validating = false;
			fields.disabled = false;
		}
	}

	private finish(decision: GraphSyncDecision): void {
		if (this.settled) {
			return;
		}

		this.settled = true;
		this.resolve(decision);
		this.close();
	}

	onClose(): void {
		if (!this.settled) {
			this.settled = true;
			this.resolve({ action: 'cancel' });
		}
		this.contentEl.empty();
	}
}
