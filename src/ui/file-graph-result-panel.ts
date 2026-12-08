import { Component, Notice } from 'obsidian';

import type {
	GraphApplyResult,
	GraphCreateResult,
	GraphSwitchResult,
} from '../core/file-graph-workflow-service';
import type { GraphNodeIdentity } from '../data/file-graph-data';
import {
	buildGraphResolutionReport,
	type GraphReportRelation,
} from '../utils/file-graph-report-utils';
import { enableModalDragging, getGraphOperationErrorMessage } from '../utils/file-graph-utils';
import { t } from '../i18n';

type GraphResult = GraphSwitchResult | GraphCreateResult;

interface ReportSection {
	title: string;
	blocks: string[];
	collapsible?: boolean;
}

type FailureStage =
	| 'load-target' | 'reload-target' | 'check' | 'decision'
	| 'save' | 'save-state' | 'prepare' | 'write' | 'state';

const failureStageKeys = {
	'load-target': 'graphResultLoadTarget',
	'reload-target': 'graphResultReloadTarget',
	check: 'graphResultCheck',
	decision: 'graphResultDecision',
	save: 'graphResultSave',
	'save-state': 'graphResultSaveState',
	prepare: 'graphResultPrepare',
	write: 'graphProgressWrite',
	state: 'graphProgressCommitState',
} as const;

function field(label: string, value: string | number): string {
	return t('graphResultField', { label, value });
}

function formatIdentity(identity: GraphNodeIdentity): string {
	return [
		field(t('graphResultOriginalPath'), identity.path),
		...(identity.fileId === undefined
			? []
			: [field(t('graphResultFileId'), identity.fileId)]),
	].join('\n');
}

function formatRelation(relation: GraphReportRelation): string {
	const endpoint = (identity: GraphNodeIdentity): string =>
		identity.fileId === undefined
			? identity.path
			: `${identity.path} (${t('graphResultFileId')}: ${identity.fileId})`;

	return `${endpoint(relation.source)} → ${endpoint(relation.target)}`;
}

function formatAffectedRelations(relations: GraphReportRelation[]): string {
	return [
		field(t('graphResultAffectedRelations'), relations.length),
		...relations.map(formatRelation),
	].join('\n');
}

function formatError(error: unknown): string {
	const message = getGraphOperationErrorMessage(error);
	const raw = error instanceof Error ? error.message : String(error);
	return raw && !message.includes(raw)
		? `${message}\n${raw}`
		: message;
}

function getResultTitle(result: GraphResult): string {
	return t('targetName' in result
		? 'graphResultSwitchTitle'
		: 'graphResultCreateTitle');
}

function getStatusText(result: GraphResult): string {
	switch (result.status) {
		case 'success':
			return t('targetName' in result
				? 'graphResultComplete'
				: 'graphResultCreated');
		case 'partial':
			return t('graphResultPartial');
		case 'failure':
			return t('targetName' in result
				? 'graphResultSwitchFailed'
				: 'graphResultCreateFailed');
		case 'cancelled':
			return t('graphResultCancelled');
		case 'unchanged':
			return t('graphResultUnchanged');
	}
}

function buildApplicationSections(
	result: Extract<GraphResult, { application: GraphApplyResult }>,
): ReportSection[] {
	const { snapshot, application } = result;
	const resolution = application.resolution;
	const sections: ReportSection[] = [];

	if ('targetName' in result) {
		const report = resolution === undefined
			? undefined
			: buildGraphResolutionReport(snapshot, resolution);
		const nodeBlocks = [
			field(t('graphResultTargetNodes'), snapshot.nodes.length),
		];

		if (resolution !== undefined && report !== undefined) {
			nodeBlocks.push(
				field(t('graphResultMatchedNodes'), resolution.resolvedNodes.size),
				field(t('graphResultMissingNodes'), resolution.missingNodes.length),
				field(t('graphResultConflictNodes'), report.conflictingNodeCount),
				field(t('graphResultUnmatchedNotes'), report.unmatchedVaultNoteCount),
			);
		}

		sections.push({
			title: t('graphResultNodeStats'),
			blocks: nodeBlocks,
		});

		const relationBlocks = [
			field(t('graphResultTargetRelations'), resolution?.totalRelationCount ??
				Object.values(snapshot.relations).reduce((total, targets) => total + targets.length, 0)),
		];

		if (resolution !== undefined) {
			relationBlocks.push(
				field(t(application.status === 'success'
					? 'graphResultRestoredRelations'
					: 'graphResultRestorableRelations'), resolution.restorableRelations.length),
				field(t('graphResultSkippedRelations'), resolution.skippedRelations.length),
			);
		}

		if (application.status === 'success') {
			relationBlocks.push(
				field(t('graphResultUpdatedNotes'), application.updatedNoteCount),
				field(t('graphResultUnchangedNotes'), application.unchangedNoteCount),
			);
		}

		sections.push({
			title: t('graphResultRelationStats'),
			blocks: relationBlocks,
		});

		if (report !== undefined && report.missingDetails.length > 0) {
			sections.push({
				title: t('graphResultMissingDetails', { count: report.missingDetails.length }),
				blocks: report.missingDetails.map(detail => [
					formatIdentity(detail.identity),
					formatAffectedRelations(detail.affectedRelations),
				].join('\n')),
				collapsible: true,
			});
		}

		if (report !== undefined && report.conflictDetails.length > 0) {
			sections.push({
				title: t('graphResultConflictDetails', {
					count: report.conflictingNodeCount,
					groups: report.conflictDetails.length,
				}),
				blocks: report.conflictDetails.map(detail => [
					field(t('graphResultActualPath'), detail.path),
					field(t('graphResultConflictIdentities'), detail.identities.length),
					...detail.identities.map(formatIdentity),
					formatAffectedRelations(detail.affectedRelations),
				].join('\n')),
				collapsible: true,
			});
		}
	} else if (application.status === 'success') {
		sections.push({
			title: t('graphResultClearStats'),
			blocks: [
				t('graphResultCleared'),
				field(t('graphResultUpdatedNotes'), application.updatedNoteCount),
				field(t('graphResultUnchangedNotes'), application.unchangedNoteCount),
			],
		});
	}

	return sections;
}

function buildFailureSections(
	result: Extract<GraphResult, { status: 'failure' }>,
): ReportSection[] {
	const application = 'application' in result
		? result.application
		: undefined;

	const stage: FailureStage = result.stage === 'apply'
		? result.application.stage
		: result.stage;
	const error = result.stage === 'apply' ? result.application.error : result.error;
	const blocks = [
		field(t('graphResultFailureStage'), t(failureStageKeys[stage])),
		field(t('graphResultFailureReason'), formatError(error)),
	];

	if (application?.failedNotePath !== undefined) {
		blocks.push(field(t('graphResultFailedNote'), application.failedNotePath));
	}

	const sections: ReportSection[] = [{
		title: t('graphResultFailureDetails'),
		blocks,
		collapsible: true,
	}];

	if (application === undefined) {
		return sections;
	}

	if (application.stage === 'prepare') {
		sections.push({
			title: t('graphResultRollback'),
			blocks: [t('graphResultRollbackNotRequired')],
		});
		return sections;
	}

	const rollbackFailed = application.rollbackFailures.length > 0;
	sections.push({
		title: t('graphResultRollback'),
		blocks: rollbackFailed
			? [
				t('graphRollbackIncomplete'),
				...application.rollbackFailures.map(failure => [
					field(t('graphResultFailedNote'), failure.path),
					field(t('graphResultFailureReason'), formatError(failure.error)),
				].join('\n')),
			]
			: [t('graphResultRollbackNoFailures')],
		collapsible: rollbackFailed,
	});

	sections.push({
		title: t('graphResultStateRecovery'),
		blocks: 'stateRecoveryError' in application
			? [
				t('graphStateRecoveryFailed'),
				field(t('graphResultFailureReason'), formatError(application.stateRecoveryError)),
			]
			: [t('graphResultStateRecoverySucceeded')],
	});

	return sections;
}

function buildReportSections(result: GraphResult): ReportSection[] {
	const basic = [
		field(t('graphResultSource'), result.sourceName ?? t('graphUnsaved')),
		'targetName' in result
			? field(t('graphResultTarget'), result.targetName)
			: field(t('graphCreateMode'), t(result.mode === 'empty'
				? 'graphCreateEmpty'
				: 'graphCreateInherit')),
		field(t('graphResultStatus'), getStatusText(result)),
	];

	const sections: ReportSection[] = [{
		title: t('graphResultBasic'),
		blocks: basic,
	}];

	if ('application' in result) {
		sections.push(...buildApplicationSections(result));
	} else if ('mode' in result && result.status === 'success') {
		sections.push({
			title: t('graphResultOutcome'),
			blocks: [t('graphCreateInheritDescription')],
		});
	}

	if (result.status === 'failure') {
		sections.push(...buildFailureSections(result));
	}

	const finalBlocks = [
		field(t('graphResultFinalBinding'), result.finalState.activeGraphName ?? t('graphResultUnbound')),
		field(t('graphResultDirty'), t(result.finalState.graphDirty
			? 'graphResultYes'
			: 'graphResultNo')),
	];

	if ('mode' in result && result.status === 'success') {
		finalBlocks.push(t('graphCreateUnsavedDescription'));
	}

	sections.push({
		title: t('graphResultFinalState'),
		blocks: finalBlocks,
	});

	return sections;
}

function buildReportText(title: string, sections: ReportSection[]): string {
	return [
		title,
		...sections.map(section => [section.title, ...section.blocks].join('\n')),
	].join('\n\n');
}

export class FileGraphResultPanel extends Component {
	private panelEl: HTMLElement | null = null;
	private dragController: AbortController | null = null;
	private sections: ReportSection[] = [];
	private reportTitle = '';

	constructor(
		private readonly ownerDocument: Document,
		private readonly result: GraphResult,
		private readonly onRequestClose: () => void,
	) {
		super();
	}

	onload(): void {
		if (this.result.status === 'cancelled' || this.result.status === 'unchanged') {
			return;
		}

		this.reportTitle = getResultTitle(this.result);
		this.sections = buildReportSections(this.result);
		this.panelEl = this.ownerDocument.body.createDiv({
			cls: 'file-pilot-graph-result-panel',
			attr: { role: 'region' },
		});
		this.render();
	}

	private render(): void {
		const panel = this.panelEl;
		if (panel === null) {
			return;
		}

		const header = panel.createDiv({ cls: 'file-pilot-graph-result-header' });
		header.createDiv({
			cls: 'file-pilot-graph-result-title',
			text: this.reportTitle,
		});

		const status = header.createDiv({
			cls: 'file-pilot-graph-result-status',
			text: getStatusText(this.result),
		});
		status.addClass(`is-${this.result.status}`);
		this.dragController = enableModalDragging(panel, header);

		const content = panel.createDiv({ cls: 'file-pilot-graph-result-content' });

		for (const section of this.sections) {
			this.renderSection(content, section);
		}

		const footer = panel.createDiv({ cls: 'file-pilot-graph-result-footer' });
		const copyButton = footer.createEl('button', {
			text: t('graphResultCopy'),
			attr: { type: 'button' },
		});
		const closeButton = footer.createEl('button', {
			text: t('graphResultClose'),
			attr: { type: 'button' },
		});

		this.registerDomEvent(copyButton, 'click', () => {
			void this.copyReport();
		});
		this.registerDomEvent(closeButton, 'click', () => this.onRequestClose());
	}

	private renderSection(container: HTMLElement, section: ReportSection): void {
		const sectionEl = section.collapsible
			? container.createEl('details', { cls: 'file-pilot-graph-result-section' })
			: container.createDiv({ cls: 'file-pilot-graph-result-section' });

		sectionEl.createEl(section.collapsible ? 'summary' : 'div', {
			cls: 'file-pilot-graph-result-section-title',
			text: section.title,
		});

		for (const block of section.blocks) {
			sectionEl.createDiv({
				cls: 'file-pilot-graph-result-block',
				text: block,
			});
		}
	}

	private async copyReport(): Promise<void> {
		if (this.panelEl === null) {
			return;
		}

		const text = buildReportText(this.reportTitle, this.sections);

		try {
			const clipboard = this.ownerDocument.defaultView?.navigator.clipboard;
			if (clipboard === undefined || typeof clipboard.writeText !== 'function') {
				throw new Error('Clipboard API is unavailable.');
			}

			await clipboard.writeText(text);
			if (this.panelEl !== null) {
				new Notice(t('graphResultCopied'));
			}
		} catch (error) {
			console.error('Failed to copy graph operation report:', error);
			if (this.panelEl !== null) {
				new Notice(t('graphResultCopyFailed'));
			}
		}
	}

	onunload(): void {
		this.dragController?.abort();
		this.dragController = null;
		this.panelEl?.remove();
		this.panelEl = null;
		this.sections = [];
		this.reportTitle = '';
	}
}
