import {
	Modal,
	Setting,
	type App,
	type ButtonComponent,
} from 'obsidian';

import type {
	GraphTransitionContext,
	GraphTransitionDecision,
} from '../core/file-graph-workflow-service';

import { t } from '../i18n';

import {
	getGraphOperationErrorMessage,
} from '../utils/file-graph-utils';

type TransitionAction = Exclude<
	GraphTransitionDecision['action'],
	'cancel'
>;

export class FileGraphTransitionModal extends Modal {
	private settled = false;
	private validating = false;

	constructor(
		app: App,
		private readonly context: GraphTransitionContext,
		private readonly validateName: (
			name: string,
		) => Promise<void>,
		private readonly resolve: (
			decision: GraphTransitionDecision,
		) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle(t('graphSyncUnsavedTitle'));

		this.modalEl.addClass(
			'file-pilot-graph-action-modal',
		);

		const actions = this.context.allowedActions.filter(
			(action): action is TransitionAction =>
				action !== 'cancel',
		);

		const initialAction = actions[0];

		if (initialAction === undefined) {
			this.close();
			return;
		}

		let action = initialAction;
		let name = '';

		this.contentEl.createEl('p', {
			text: this.context.activeName === null
				? t('graphUnsaved')
				: t('graphCurrentGraph', {
					name: this.context.activeName,
				}),
		});

		this.contentEl.createEl('p', {
			text: t('graphTransitionDescription'),
		});

		const fields = this.contentEl.createEl(
			'fieldset',
			{
				cls: 'file-pilot-graph-action-fields',
			},
		);

		const modeSetting = new Setting(fields)
			.setName(t('graphSyncDecision'));

		const nameSetting = actions.includes('save-as')
			? new Setting(fields)
				.setName(t('graphName'))
				.addText(text => {
					text.onChange(value => {
						name = value.trim();
					});
				})
			: null;

		const inherited =
			this.context.kind === 'create-inherit';

		const discardDescription = fields.createEl('p', {
			text: inherited
				? t('graphTransitionInheritHint')
				: t('graphTransitionDiscardWarning'),
		});

		if (!inherited) {
			discardDescription.addClass(
				'file-pilot-graph-sync-discard-warning',
			);
		}

		const feedbackEl = fields.createDiv({
			cls: 'file-pilot-graph-action-feedback',
			attr: { 'aria-live': 'polite' },
		});

		const refreshFields = (): void => {
			if (nameSetting !== null) {
				nameSetting.settingEl.hidden =
					action !== 'save-as';
			}

			discardDescription.hidden =
				action !== 'discard';

			feedbackEl.removeClass('is-error');
			feedbackEl.empty();
		};

		modeSetting.addDropdown(dropdown => {
			for (const option of actions) {
				dropdown.addOption(
					option,
					this.getActionLabel(option),
				);
			}

			dropdown
				.setValue(action)
				.onChange(value => {
					const selected = actions.find(
						option => option === value,
					);

					if (selected === undefined) {
						return;
					}

					action = selected;
					refreshFields();
				});
		});

		refreshFields();

		new Setting(this.contentEl)
			.addButton(button => {
				button
					.setButtonText(t('graphCancel'))
					.onClick(() => this.close());
			})
			.addButton(button => {
				button
					.setButtonText(t('graphTransitionContinue'))
					.setCta()
					.onClick(() => {
						void this.submit(
							action,
							name,
							fields,
							feedbackEl,
							button,
						);
					});
			});
	}

	private getActionLabel(
		action: TransitionAction,
	): string {
		switch (action) {
			case 'overwrite':
				return t('graphOverwrite', {
					name: this.context.activeName ?? '',
				});

			case 'save-as':
				return t('graphSaveAs');

			case 'discard':
				switch (this.context.kind) {
					case 'switch':
						return t('graphTransitionDiscardSwitch');

					case 'create-empty':
						return t('graphTransitionDiscardEmpty');

					case 'create-inherit':
						return t('graphTransitionInheritDirect');
				}
		}
	}

	private async submit(
		action: TransitionAction,
		name: string,
		fields: HTMLFieldSetElement,
		feedbackEl: HTMLElement,
		confirmButton: ButtonComponent,
	): Promise<void> {
		if (this.settled || this.validating) {
			return;
		}

		if (action !== 'save-as') {
			this.finish({ action });
			return;
		}

		this.validating = true;
		fields.disabled = true;
		confirmButton.setDisabled(true);

		feedbackEl.removeClass('is-error');
		feedbackEl.setText(t('graphProcessing'));

		try {
			await this.validateName(name);
		} catch (error) {
			if (!this.settled) {
				feedbackEl.addClass('is-error');
				feedbackEl.setText(
					getGraphOperationErrorMessage(error),
				);
			}

			return;
		} finally {
			this.validating = false;

			if (!this.settled) {
				fields.disabled = false;
				confirmButton.setDisabled(false);
			}
		}

		if (!this.settled) {
			this.finish({
				action: 'save-as',
				name,
			});
		}
	}

	private finish(
		decision: GraphTransitionDecision,
	): void {
		if (this.settled) {
			return;
		}

		this.settled = true;
		this.close();
		this.resolve(decision);
	}

	onClose(): void {
		this.contentEl.empty();

		if (!this.settled) {
			this.settled = true;
			this.resolve({ action: 'cancel' });
		}
	}
}
