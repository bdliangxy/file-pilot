import type { FileGraphService } from './file-graph-service';
import type { FileGraphStorage } from '../data/file-graph-storage';
import type { PluginStateService } from '../data/plugin-state-service';
import type { PortalTreeNode } from '../utils/portal-tree-utils';
import { FilePilotError } from '../error';
import {
	DEFAULT_GRAPH_NAME,
	areGraphRelationsEqual,
	getGraphScope,
} from '../data/file-graph-data';

export type GraphChangeCheckResult =
	| { status: 'unchanged'; name: string }
	| { status: 'changed'; name: string | null }
	| { status: 'unbound' }
	| { status: 'failure'; name: string; error: unknown };

export type GraphSyncDecision =
	| { action: 'save-as'; name: string }
	| { action: 'discard' }
	| { action: 'cancel' };

export type GraphSyncDecisionResolver = (
	name: string | null,
) => Promise<GraphSyncDecision>;

export type LocationGraphSyncPreparation =
	| { status: 'cancelled' }
	| { status: 'ready'; shouldApply: boolean };

export type LocationGraphSyncFeedback =
	| { status: 'updated' }
	| { status: 'unchanged' }
	| { status: 'failure'; error: unknown };

/**
 * Coordinates graph persistence and working graph state.
 * The caller owns the exclusive operation lock.
 */
export class FileGraphWorkflowService {
	constructor(
		private readonly graphService: FileGraphService,
		private readonly storage: FileGraphStorage,
		private readonly stateService: PluginStateService,
	) { }

	/**
	 * Check for unsaved graph changes, using the dirty flag before reading notes.
	 */
	async checkActiveGraphChanges(): Promise<GraphChangeCheckResult> {
		const state = this.stateService.getGraphState();
		const name = state.activeGraphName;

		if (state.graphDirty) {
			return { status: 'changed', name };
		}

		if (name === null) {
			return { status: 'unbound' };
		}

		try {
			const scope = getGraphScope(name);
			const saved = await this.storage.loadGraph(
				scope === 'location' ? DEFAULT_GRAPH_NAME : name,
			);
			const current = await this.graphService.captureGraph(scope);

			return {
				status: areGraphRelationsEqual(saved, current)
					? 'unchanged'
					: 'changed',
				name,
			};
		} catch (error) {
			return { status: 'failure', name, error };
		}
	}

	/**
	 * Save the complete working graph as a new custom graph.
	 */
	private async saveWorkingGraphAs(name: string): Promise<void> {
		await this.storage.assertGraphNameAvailable(name);
		const snapshot = await this.graphService.captureGraph('all');
		await this.storage.assertGraphNameAvailable(name);
		await this.storage.saveGraph(name, snapshot);
		await this.stateService.setGraphState(name, false);
	}

	/**
	 * Protect the working graph before scanning and determine whether to apply the default graph.
	 */
	async prepareLocationGraphSync(
		resolveGraphChanges?: GraphSyncDecisionResolver,
	): Promise<LocationGraphSyncPreparation> {
		const state = this.stateService.getGraphState();
		const name = state.activeGraphName;
		const isDefault = getGraphScope(name) === 'location';
		const isInitializing = name === null && !state.graphDirty;
		let shouldApply = isDefault || isInitializing;
		let hasUnsavedChanges = false;

		if (isDefault) {
			const check = await this.checkActiveGraphChanges();
			if (check.status === 'failure') {
				throw check.error;
			}
			hasUnsavedChanges = check.status === 'changed';
		} else if (isInitializing) {
			// Protect existing location links before the first default graph is applied.
			const current = await this.graphService.captureGraph('location');
			hasUnsavedChanges = Object.values(current.relations).some(
				targets => targets.length > 0,
			);
		}

		if (hasUnsavedChanges) {
			const decision: GraphSyncDecision = resolveGraphChanges
				? await resolveGraphChanges(name)
				: { action: 'cancel' };
			if (decision.action === 'cancel') {
				return { status: 'cancelled' };
			}
			if (decision.action === 'save-as') {
				await this.saveWorkingGraphAs(decision.name);
				shouldApply = false;
			}
		}

		return { status: 'ready', shouldApply };
	}

	/**
	 * Save the default snapshot and apply it only when the preparation permits.
	 */
	async syncLocationGraph(
		tree: PortalTreeNode,
		shouldApply: boolean,
	): Promise<LocationGraphSyncFeedback> {
		try {
			const plan = this.graphService.buildLocationGraph(tree);
			let snapshotChanged = true;

			try {
				const saved = await this.storage.loadGraph(DEFAULT_GRAPH_NAME);
				snapshotChanged = JSON.stringify(saved) !== JSON.stringify(plan.snapshot);
			} catch (error) {
				// Regenerate missing or invalid system snapshots after successful preparation.
				const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
				const invalid = error instanceof FilePilotError && error.code === 'FILE_GRAPH_SNAPSHOT_INVALID';
				if (!missing && !invalid) {
					throw error;
				}
			}

			if (snapshotChanged) {
				if (shouldApply) {
					// Protect the working state before replacing its saved baseline.
					await this.stateService.markGraphDirty();
				}
				await this.storage.saveDefaultGraph(plan.snapshot);
			}

			let relationsChanged = false;
			if (shouldApply) {
				const result = await this.graphService.applyLocationGraph(plan);
				relationsChanged = result.updatedNoteCount > 0;
				await this.stateService.setGraphState(DEFAULT_GRAPH_NAME, false);
			}

			return {
				status: snapshotChanged || relationsChanged ? 'updated' : 'unchanged',
			};
		} catch (error) {
			return { status: 'failure', error };
		}
	}
}
