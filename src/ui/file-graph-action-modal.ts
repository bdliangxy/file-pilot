import {
	Modal,
	Notice,
	Setting,
	type App,
} from 'obsidian';

import { t } from '../i18n';
import { isDefaultGraphName } from '../data/file-graph-data';
import { getGraphOperationErrorMessage } from '../utils/file-graph-utils';

export type GraphAction =
	| {
		kind: 'save';
		activeName: string | null;
	}
	| {
		kind: 'rename' | 'delete';
		name: string;
	};

export class FileGraphActionModal extends Modal {
	private busy = false;
	private closed = false;

	constructor(
		app: App,
		private readonly action: GraphAction,
		private readonly execute: (
			name: string,
			overwrite: boolean,
		) => Promise<string>,
		private readonly onClosed: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl, action } = this;

		this.modalEl.addClass(
			'file-pilot-graph-action-modal',
		);

		const title = action.kind === 'save'
			? t('graphSave')
			: action.kind === 'rename'
				? t('graphRename')
				: t('graphDelete');

		this.setTitle(title);

		const fields = contentEl.createEl('fieldset', {
			cls: 'file-pilot-graph-action-fields',
		});

		let name = action.kind === 'save'
			? ''
			: action.name;

		const canOverwrite =
			action.kind === 'save' &&
			action.activeName !== null &&
			!isDefaultGraphName(action.activeName);
		let overwrite = canOverwrite;

		if (action.kind === 'save') {
			if (action.activeName !== null && isDefaultGraphName(action.activeName)) {
				fields.createEl('p', { text: t('graphDefaultSaveAsOnly') });
			}

			const modeSetting = canOverwrite
				? new Setting(fields).setName(t('graphSaveMode'))
				: null;

			const nameSetting = new Setting(fields)
				.setName(t('graphName'))
				.addText(text => {
					text.onChange(value => {
						name = value.trim();
					});
				});

			nameSetting.settingEl.hidden = overwrite;

			modeSetting?.addDropdown(dropdown => {
				if (action.activeName !== null) {
					dropdown.addOption(
						'overwrite',
						t('graphOverwrite', {
							name: action.activeName,
						}),
					);
				}

				dropdown
					.addOption('new', t('graphSaveAs'))
					.setValue(overwrite ? 'overwrite' : 'new')
					.onChange(value => {
						overwrite = value === 'overwrite';
						nameSetting.settingEl.hidden = overwrite;
					});
			});
		}

		if (action.kind === 'rename') {
			new Setting(fields)
				.setName(t('graphName'))
				.addText(text => {
					text
						.setValue(name)
						.onChange(value => {
							name = value.trim();
						});
				});
		}

		if (action.kind === 'delete') {
			fields.createEl('p', {
				text: t('graphDeleteConfirm', {
					name: action.name,
				}),
			});
		}

		const actionSetting = new Setting(fields);

		const feedbackEl = actionSetting.nameEl;
		feedbackEl.addClass('file-pilot-graph-action-feedback');

		actionSetting
			.addButton(button => {
				button
					.setButtonText(t('graphCancel'))
					.onClick(() => this.close());
			})
			.addButton(button => {
				button
					.setButtonText(title)
					.setCta()
					.onClick(() => {
						const targetName =
							action.kind === 'save' &&
								overwrite
								? action.activeName ?? ''
								: name;

						void this.submit(
							targetName,
							overwrite,
							fields,
							feedbackEl,
						);
					});

				if (action.kind === 'delete') {
					button.setDestructive();
				}
			});
	}

	private async submit(
		name: string,
		overwrite: boolean,
		fields: HTMLFieldSetElement,
		feedbackEl: HTMLElement,
	): Promise<void> {
		if (this.busy || this.closed) {
			return;
		}

		if (this.action.kind === 'rename' && name === this.action.name) {
			this.close();
			return;
		}

		this.busy = true;
		fields.disabled = true;

		feedbackEl.removeClass('is-error');
		feedbackEl.setText(t('graphProcessing'));

		try {
			const message = await this.execute(
				name,
				overwrite,
			);

			if (!this.closed) {
				new Notice(message);

				this.busy = false;
				this.close();
			}
		} catch (error) {
			console.error(
				'Graph operation failed:',
				error,
			);

			if (!this.closed) {
				feedbackEl.addClass('is-error');
				feedbackEl.setText(
					getGraphOperationErrorMessage(error),
				);
			}
		} finally {
			this.busy = false;
			fields.disabled = false;
		}
	}

	close(): void {
		if (!this.busy) {
			super.close();
		}
	}

	dispose(): void {
		super.close();
	}

	onClose(): void {
		this.closed = true;

		this.contentEl.empty();
		this.onClosed();
	}
}
