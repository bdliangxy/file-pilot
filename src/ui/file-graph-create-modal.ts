import { Modal, Setting, type App } from 'obsidian';

import type {
	GraphCreateMode,
} from '../core/file-graph-workflow-service';

import { t } from '../i18n';

export class FileGraphCreateModal extends Modal {
	private settled = false;

	constructor(
		app: App,
		private readonly resolve: (
			mode: GraphCreateMode | null,
		) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle(t('graphCreateTitle'));

		this.modalEl.addClass(
			'file-pilot-graph-action-modal',
		);

		let mode: GraphCreateMode = 'empty';

		const modeSetting = new Setting(this.contentEl)
			.setName(t('graphCreateMode'))
			.setDesc(t('graphCreateEmptyDescription'));

		modeSetting.addDropdown(dropdown => {
			dropdown
				.addOption(
					'empty',
					t('graphCreateEmpty'),
				)
				.addOption(
					'inherit',
					t('graphCreateInherit'),
				)
				.setValue(mode)
				.onChange(value => {
					mode = value === 'inherit'
						? 'inherit'
						: 'empty';

					modeSetting.setDesc(
						mode === 'empty'
							? t('graphCreateEmptyDescription')
							: t('graphCreateInheritDescription'),
					);
				});
		});

		this.contentEl.createEl('p', {
			text: t('graphCreateUnsavedDescription'),
		});

		new Setting(this.contentEl)
			.addButton(button => {
				button
					.setButtonText(t('graphCancel'))
					.onClick(() => this.close());
			})
			.addButton(button => {
				button
					.setButtonText(t('graphNew'))
					.setCta()
					.onClick(() => this.finish(mode));
			});
	}

	private finish(mode: GraphCreateMode): void {
		if (this.settled) {
			return;
		}

		this.settled = true;
		this.close();
		this.resolve(mode);
	}

	onClose(): void {
		this.contentEl.empty();

		if (!this.settled) {
			this.settled = true;
			this.resolve(null);
		}
	}
}
