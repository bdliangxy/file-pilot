import type { FileRecord } from '../core/file-interface';
import type { LocationGraphSyncFeedback } from '../core/file-graph-workflow-service';
import type { PortalTreeNode } from './portal-tree-utils';
import { FilePilotError } from '../error';
import { Notice } from 'obsidian';
import { t } from '../i18n/index';

export interface PortalTreeRelation {
	parentRecordId: string | null;
	childRecord: FileRecord;
}

export function collectPortalTreeRelations(
	tree: PortalTreeNode,
): PortalTreeRelation[] {
	const relations: PortalTreeRelation[] = [];

	function visit(
		node: PortalTreeNode,
		parentRecordId: string | null,
	): void {
		if (node.record === null) {
			throw new FilePilotError(
				'FILE_GRAPH_RECORD_MISSING',
				`File graph node has no FileRecord: ${node.path}`,
			);
		}

		relations.push({
			parentRecordId,
			childRecord: node.record,
		});

		for (const child of node.children) {
			visit(child, node.record.id);
		}
	}

	for (const child of tree.children) {
		visit(child, null);
	}

	return relations;
}

/**
 * Enable dragging for a modal or floating panel using the specified handle.
 */
export function enableModalDragging(
	modalEl: HTMLElement,
	handleEl: HTMLElement,
): AbortController {
	const Controller = handleEl.ownerDocument.defaultView?.AbortController ?? AbortController;
	const controller = new Controller();
	const { signal } = controller;

	modalEl.addClass('file-pilot-graph-modal');
	handleEl.addClass('file-pilot-graph-modal-title');

	let pointerId: number | null = null;
	let startX = 0;
	let startY = 0;
	let offsetX = 0;
	let offsetY = 0;

	handleEl.addEventListener('pointerdown', event => {
		if (event.button !== 0 || pointerId !== null) {
			return;
		}

		event.preventDefault();

		pointerId = event.pointerId;
		startX = event.clientX - offsetX;
		startY = event.clientY - offsetY;

		handleEl.setPointerCapture(event.pointerId);
	}, { signal });

	handleEl.addEventListener('pointermove', event => {
		if (event.pointerId !== pointerId) {
			return;
		}

		offsetX = event.clientX - startX;
		offsetY = event.clientY - startY;

		modalEl.style.setProperty(
			'--file-pilot-modal-x',
			`${offsetX}px`,
		);

		modalEl.style.setProperty(
			'--file-pilot-modal-y',
			`${offsetY}px`,
		);
	}, { signal });

	const stopDragging = (event: PointerEvent): void => {
		if (event.pointerId === pointerId) {
			pointerId = null;
		}
	};

	handleEl.addEventListener('pointerup', stopDragging, { signal });
	handleEl.addEventListener('pointercancel', stopDragging, { signal });
	handleEl.addEventListener('lostpointercapture', stopDragging, { signal });

	// Clean up dragging state when the controller is aborted.
	signal.addEventListener('abort', () => {
		if (
			pointerId !== null &&
			handleEl.hasPointerCapture(pointerId)
		) {
			handleEl.releasePointerCapture(pointerId);
		}

		pointerId = null;

		modalEl.style.removeProperty('--file-pilot-modal-x');
		modalEl.style.removeProperty('--file-pilot-modal-y');

		modalEl.removeClass('file-pilot-graph-modal');
		handleEl.removeClass('file-pilot-graph-modal-title');
	}, { once: true });

	return controller;
}

export type FileGraphFeedback =
	| {
		status: 'success';
		changed: boolean;
	}
	| {
		status: 'failure';
		error: unknown;
	};

export function showFileGraphFeedback(
	feedback: FileGraphFeedback,
): void {
	if (feedback.status === 'success') {
		new Notice(
			feedback.changed
				? t('fileGraphUpdated')
				: t('fileGraphUnchanged'),
		);
		return;
	}

	const { error } = feedback;

	console.error('File graph update failed:', error);

	if (!(error instanceof FilePilotError)) {
		new Notice(t('fileGraphUpdateFailed'));
		return;
	}

	let message: string;

	switch (error.code) {
		case 'FILE_GRAPH_RECORD_MISSING':
			message = t('fileGraphRecordMissing');
			break;

		case 'FILE_GRAPH_FRONTMATTER_INVALID':
			message = t('fileGraphFrontmatterInvalid');
			break;

		case 'SHADOW_NOTE_NOT_FOUND':
			message = t('fileGraphShadowNoteNotFound');
			break;

		case 'PORTAL_NOTE_NOT_FOUND':
			message = t('fileGraphPortalNoteNotFound');
			break;

		case 'PORTAL_NOTE_PATH_OCCUPIED':
			message = t('fileGraphPortalNotePathOccupied');
			break;

		case 'CLEAR_IN_PROGRESS':
			new Notice(t('clearInProgress'));
			return;

		case 'PLUGIN_OPERATION_IN_PROGRESS':
			new Notice(t('pluginOperationInProgress'));
			return;

		case 'FILE_GRAPH_SELF_LINK':
			new Notice(t('fileGraphSelfLink'));
			return;

		case 'FILE_GRAPH_NOTE_NOT_FOUND':
			message = t('fileGraphNoteNotFound');
			break;

		case 'FILE_GRAPH_INVALID_NOTE_TYPE':
			new Notice(t('fileGraphInvalidNoteType'));
			return;

		default:
			new Notice(t('fileGraphUpdateFailed'));
			return;
	}

	new Notice(`${message}\n${error.message}`);
}

/** Format graph management errors consistently across dialogs and synchronization. */
export function getGraphOperationErrorMessage(error: unknown): string {
	if (error instanceof FilePilotError) {
		switch (error.code) {
			case 'CLEAR_IN_PROGRESS':
				return t('clearInProgress');
			case 'PLUGIN_OPERATION_IN_PROGRESS':
				return t('pluginOperationInProgress');
			case 'FILE_GRAPH_NAME_INVALID':
				return t('graphNameInvalid');
			case 'FILE_GRAPH_NAME_EXISTS':
				return t('graphNameExists');
			case 'FILE_GRAPH_DEFAULT_PROTECTED':
				return t('graphDefaultProtected');
			case 'FILE_GRAPH_ACTIVE_CHANGED':
				return t('graphActiveNameChanged');
			case 'FILE_GRAPH_NOT_FOUND':
				return t('graphMissing', { name: error.message });
			case 'FILE_GRAPH_SNAPSHOT_INVALID':
				return t('graphSnapshotInvalid');
			case 'FILE_GRAPH_RECORD_MISSING':
				return t('fileGraphRecordMissing');
			case 'SHADOW_NOTE_NOT_FOUND':
				return t('fileGraphShadowNoteNotFound');
			case 'PORTAL_NOTE_NOT_FOUND':
				return t('fileGraphPortalNoteNotFound');
			case 'PORTAL_NOTE_PATH_OCCUPIED':
				return t('fileGraphPortalNotePathOccupied');
			case 'FILE_GRAPH_FRONTMATTER_INVALID':
				return `${t('fileGraphFrontmatterInvalid')}\n${error.message}`;
		}
	}

	return t('graphOperationFailed', {
		error: error instanceof Error ? error.message : String(error),
	});
}

export function showLocationGraphSyncFeedback(
	feedback: LocationGraphSyncFeedback,
): void {
	switch (feedback.status) {
		case 'updated':
			new Notice(t('graphDefaultApplied'));
			break;
		case 'unchanged':
			new Notice(t('graphDefaultUnchanged'));
			break;
		case 'partial':
			new Notice(t('graphDefaultPartial'));
			break;
		case 'failure': {
			console.error('Default graph synchronization failed:', feedback.error, feedback.application);
			const messages = [
				t('graphDefaultSyncFailed'),
				getGraphOperationErrorMessage(feedback.error),
			];
			if (feedback.application && feedback.application.rollbackFailures.length > 0) {
				messages.push(t('graphRollbackIncomplete'));
			}
			if (feedback.application && 'stateRecoveryError' in feedback.application) {
				messages.push(t('graphStateRecoveryFailed'));
			}
			new Notice(messages.join('\n'));
			break;
		}
	}
}
