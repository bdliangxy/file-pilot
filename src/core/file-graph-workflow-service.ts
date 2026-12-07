import type {
	FileGraphService,
	GraphResolutionResult,
	GraphRollbackFailure,
	GraphUpdatePlan,
} from './file-graph-service';
import type { FileGraphStorage } from '../data/file-graph-storage';
import type { PluginStateService } from '../data/plugin-state-service';
import type { PortalTreeNode } from '../utils/portal-tree-utils';
import {
	reportGraphProgress,
	type GraphProgressCallback,
} from '../utils/file-graph-progress-utils';
import { FilePilotError } from '../error';
import {
	DEFAULT_GRAPH_NAME,
	GRAPH_SNAPSHOT_VERSION,
	areGraphRelationsEqual,
	getGraphScope,
	isDefaultGraphName,
	type GraphScope,
	type GraphSnapshot,
	type GraphState,
} from '../data/file-graph-data';

export type GraphApplyResult =
	| {
		status: 'success';
		resolution: GraphResolutionResult;
		updatedNoteCount: number;
		unchangedNoteCount: number;
	}
	| {
		status: 'failure';
		stage: 'prepare' | 'write' | 'state';
		error: unknown;
		resolution?: GraphResolutionResult;
		failedNotePath?: string;
		rollbackFailures: GraphRollbackFailure[];
		stateRecoveryError?: unknown;
	};

export type GraphSaveResult =
	| { status: 'success' }
	| { status: 'state-failure'; error: unknown };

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

export type GraphTransitionKind =
	| 'switch'
	| 'create-empty'
	| 'create-inherit';

export type GraphTransitionDecision =
	| GraphSyncDecision
	| { action: 'overwrite' };

export interface GraphTransitionContext {
	kind: GraphTransitionKind;
	activeName: string | null;
	allowedActions: readonly GraphTransitionDecision['action'][];
}

export type GraphTransitionDecisionResolver = (
	context: GraphTransitionContext,
) => Promise<GraphTransitionDecision>;

export type GraphTransitionPreparation =
	| { status: 'ready' }
	| { status: 'cancelled' }
	| {
		status: 'failure';
		stage: 'check' | 'decision' | 'save' | 'save-state';
		error: unknown;
	};

interface GraphSwitchContext {
	sourceName: string | null;
	targetName: string;
	finalState: GraphState;
}

export type GraphSwitchResult = GraphSwitchContext & (
	| { status: 'unchanged' | 'cancelled' }
	| {
		status: 'success' | 'partial';
		snapshot: GraphSnapshot;
		application: Extract<GraphApplyResult, { status: 'success' }>;
	}
	| {
		status: 'failure';
		stage: 'load-target' | 'reload-target' | 'check' | 'decision' | 'save' | 'save-state';
		error: unknown;
	}
	| {
		status: 'failure';
		stage: 'apply';
		snapshot: GraphSnapshot;
		application: Extract<GraphApplyResult, { status: 'failure' }>;
	}
);

export type GraphCreateMode = 'empty' | 'inherit';

interface GraphCreateContext {
	sourceName: string | null;
	mode: GraphCreateMode;
	finalState: GraphState;
}

export type GraphCreateResult = GraphCreateContext & (
	| Exclude<GraphTransitionPreparation, { status: 'ready' }>
	| {
		status: 'success';
		mode: 'inherit';
	}
	| {
		status: 'success';
		mode: 'empty';
		snapshot: GraphSnapshot;
		application: Extract<GraphApplyResult, { status: 'success' }>;
	}
	| {
		status: 'failure';
		mode: 'inherit';
		stage: 'state';
		error: unknown;
	}
	| {
		status: 'failure';
		mode: 'empty';
		stage: 'apply';
		snapshot: GraphSnapshot;
		application: Extract<GraphApplyResult, { status: 'failure' }>;
	}
);

export type LocationGraphSyncPreparation =
	| { status: 'cancelled' }
	| { status: 'ready'; shouldApply: boolean };

export type LocationGraphSyncFeedback =
	| { status: 'updated' }
	| { status: 'unchanged' }
	| {
		status: 'partial';
		application: Extract<GraphApplyResult, { status: 'success' }>;
	}
	| {
		status: 'failure';
		error: unknown;
		application?: Extract<GraphApplyResult, { status: 'failure' }>;
	};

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
	 * Apply a snapshot and commit the working graph state.
	 * The caller owns the exclusive lock and provides the target snapshot.
	 */
	async applyGraphSnapshot(
		snapshot: GraphSnapshot,
		resolutionScope: GraphScope,
		coverageScope: GraphScope,
		targetGraphName: string | null,
		onProgress?: GraphProgressCallback,
	): Promise<GraphApplyResult> {
		let previousState: GraphState;
		let resolution: GraphResolutionResult | undefined;
		let plan: GraphUpdatePlan;
		try {
			previousState = this.stateService.getGraphState();
			reportGraphProgress(onProgress, { stage: 'resolve' });
			resolution = this.graphService.resolveGraphSnapshot(snapshot, resolutionScope);
			plan = await this.graphService.buildGraphUpdatePlan(resolution, coverageScope, onProgress);

			// Persist the dirty flag before changing any managed links.
			if (plan.updates.length > 0) {
				await this.stateService.markGraphDirty();
			}
		} catch (error) {
			return {
				status: 'failure',
				stage: 'prepare',
				error,
				...(resolution === undefined ? {} : { resolution }),
				rollbackFailures: [],
			};
		}

		const execution = await this.graphService.executeGraphUpdatePlan(plan, onProgress);
		if (execution.status === 'failure') {
			// The executor has already attempted to restore the affected notes.
			const recovery = await this.recoverGraphState(previousState, execution.rollbackFailures, onProgress);
			return {
				status: 'failure',
				stage: 'write',
				error: execution.error,
				resolution,
				failedNotePath: execution.failedNotePath,
				rollbackFailures: execution.rollbackFailures,
				...recovery,
			};
		}

		const dirty =
			targetGraphName === null ||
			resolution.missingNodes.length > 0 ||
			resolution.conflictingNodes.length > 0;
		try {
			reportGraphProgress(onProgress, { stage: 'commit-state' });
			await this.stateService.setGraphState(targetGraphName, dirty);
		} catch (error) {
			// All planned writes succeeded, but the working graph state was not committed.
			const rollbackFailures = await this.graphService.rollbackGraphUpdates(plan.updates, onProgress);
			const recovery = await this.recoverGraphState(previousState, rollbackFailures, onProgress);
			return {
				status: 'failure',
				stage: 'state',
				error,
				resolution,
				rollbackFailures,
				...recovery,
			};
		}

		return {
			status: 'success',
			resolution,
			updatedNoteCount: execution.updatedNoteCount,
			unchangedNoteCount: execution.unchangedNoteCount,
		};
	}

	/** Restore the previous binding, or unbind a graph that could not be fully restored. */
	private async recoverGraphState(
		previousState: GraphState,
		rollbackFailures: readonly GraphRollbackFailure[],
		onProgress?: GraphProgressCallback,
	): Promise<{ stateRecoveryError?: unknown }> {
		reportGraphProgress(onProgress, { stage: 'recover-state' });
		try {
			if (rollbackFailures.length > 0) {
				await this.stateService.setGraphState(null, true);
			} else {
				await this.stateService.setGraphState(
					previousState.activeGraphName,
					previousState.graphDirty,
				);
			}
			return {};
		} catch (stateRecoveryError) {
			return { stateRecoveryError };
		}
	}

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
	 * Save the complete working graph as a custom graph and commit its binding.
	 * The caller owns the exclusive operation lock.
	 */
	async saveWorkingGraph(
		name: string,
		overwrite: boolean,
	): Promise<GraphSaveResult> {
		await this.validateSaveTarget(name, overwrite);

		const snapshot = await this.graphService.captureGraph('all');

		await this.validateSaveTarget(name, overwrite);
		await this.storage.saveGraph(name, snapshot);

		try {
			await this.stateService.setGraphState(name, false);
		} catch (error) {
			return { status: 'state-failure', error };
		}

		return { status: 'success' };
	}

	private async validateSaveTarget(
		name: string,
		overwrite: boolean,
	): Promise<void> {
		if (!this.storage.isValidGraphName(name)) {
			throw new FilePilotError(
				'FILE_GRAPH_NAME_INVALID',
				`Invalid graph name: ${name}`,
			);
		}

		if (!overwrite) {
			await this.storage.assertGraphNameAvailable(name);
			return;
		}

		if (isDefaultGraphName(name)) {
			throw new FilePilotError('FILE_GRAPH_DEFAULT_PROTECTED');
		}

		// The active graph may have changed while the save dialog was open.
		if (this.stateService.getActiveGraphName() !== name) {
			throw new FilePilotError('FILE_GRAPH_ACTIVE_CHANGED');
		}

		const names = await this.storage.listGraphs();
		if (!names.includes(name)) {
			// The error message carries the graph name for localized feedback.
			throw new FilePilotError('FILE_GRAPH_NOT_FOUND', name);
		}
	}

	/**
	 * Determine the permitted decisions for the current graph and transition.
	 */
	private getAllowedTransitionActions(
		kind: GraphTransitionKind,
		activeName: string | null,
	): GraphTransitionDecision['action'][] {
		const actions: GraphTransitionDecision['action'][] = [];

		if (activeName !== null && !isDefaultGraphName(activeName)) {
			actions.push('overwrite');
		}

		if (kind !== 'create-inherit') {
			actions.push('save-as');
		}

		actions.push('discard', 'cancel');

		return actions;
	}

	/**
	 * Protect unsaved working graph changes before switching or creating a graph.
	 * The caller owns the exclusive operation lock.
	 */
	private async prepareGraphTransition(
		kind: GraphTransitionKind,
		resolveChanges?: GraphTransitionDecisionResolver,
	): Promise<GraphTransitionPreparation> {
		let stage: 'check' | 'decision' | 'save' = 'check';

		try {
			const activeName = this.stateService.getActiveGraphName();
			const check = await this.checkActiveGraphChanges();

			if (check.status === 'failure') {
				return { status: 'failure', stage: 'check', error: check.error };
			}

			let hasUnsavedChanges = check.status === 'changed';

			if (check.status === 'unbound') {
				const snapshot = await this.graphService.captureGraph('all');
				hasUnsavedChanges = Object.values(snapshot.relations)
					.some(targets => targets.length > 0);
			}

			if (!hasUnsavedChanges) {
				return { status: 'ready' };
			}

			if (!resolveChanges) {
				return { status: 'cancelled' };
			}

			stage = 'decision';

			const allowedActions = this.getAllowedTransitionActions(kind, activeName);
			const decision = await resolveChanges({
				kind,
				activeName,
				allowedActions,
			});

			if (!allowedActions.includes(decision.action)) {
				throw new FilePilotError('FILE_GRAPH_DECISION_INVALID');
			}

			if (decision.action === 'cancel') {
				return { status: 'cancelled' };
			}

			if (decision.action === 'discard') {
				return { status: 'ready' };
			}

			stage = 'save';

			let result: GraphSaveResult;

			if (decision.action === 'overwrite') {
				if (activeName === null) {
					throw new FilePilotError('FILE_GRAPH_DECISION_INVALID');
				}

				result = await this.saveWorkingGraph(activeName, true);
			} else {
				result = await this.saveWorkingGraph(decision.name, false);
			}

			if (result.status === 'state-failure') {
				return {
					status: 'failure',
					stage: 'save-state',
					error: result.error,
				};
			}

			return { status: 'ready' };
		} catch (error) {
			return { status: 'failure', stage, error };
		}
	}

	/**
	 * Switch the working graph to a saved snapshot.
	 * The caller owns the exclusive operation lock.
	 */
	async switchGraph(
		requestedName: string,
		resolveChanges?: GraphTransitionDecisionResolver,
		onProgress?: GraphProgressCallback,
	): Promise<GraphSwitchResult> {
		const sourceName = this.stateService.getActiveGraphName();
		const targetName = isDefaultGraphName(requestedName)
			? DEFAULT_GRAPH_NAME
			: requestedName;

		const getContext = (): GraphSwitchContext => ({
			sourceName,
			targetName,
			finalState: this.stateService.getGraphState(),
		});

		if (
			sourceName !== null &&
			sourceName.toLowerCase() === targetName.toLowerCase()
		) {
			return {
				...getContext(),
				status: 'unchanged',
			};
		}

		// Validate the target before requesting any save decision.
		try {
			await this.storage.loadGraph(targetName);
		} catch (error) {
			return {
				...getContext(),
				status: 'failure',
				stage: 'load-target',
				error,
			};
		}

		const preparation = await this.prepareGraphTransition(
			'switch',
			resolveChanges,
		);

		if (preparation.status !== 'ready') {
			return {
				...getContext(),
				...preparation,
			};
		}

		// Load the target again after the source graph is protected.
		let snapshot: GraphSnapshot;

		try {
			snapshot = await this.storage.loadGraph(targetName);
		} catch (error) {
			return {
				...getContext(),
				status: 'failure',
				stage: 'reload-target',
				error,
			};
		}

		const application = await this.applyGraphSnapshot(
			snapshot,
			getGraphScope(targetName),
			'all',
			targetName,
			onProgress,
		);

		if (application.status === 'failure') {
			return {
				...getContext(),
				status: 'failure',
				stage: 'apply',
				snapshot,
				application,
			};
		}

		const { resolution } = application;
		const partial =
			resolution.missingNodes.length > 0 ||
			resolution.conflictingNodes.length > 0;

		return {
			...getContext(),
			status: partial ? 'partial' : 'success',
			snapshot,
			application,
		};
	}

	/**
	 * Create an unbound working graph with empty or inherited relationships.
	 * The caller owns the exclusive operation lock.
	 */
	async createGraph(
		mode: GraphCreateMode,
		resolveChanges?: GraphTransitionDecisionResolver,
		onProgress?: GraphProgressCallback,
	): Promise<GraphCreateResult> {
		const sourceName = this.stateService.getActiveGraphName();

		const getContext = (): GraphCreateContext => ({
			sourceName,
			mode,
			finalState: this.stateService.getGraphState(),
		});

		const preparation = await this.prepareGraphTransition(
			mode === 'empty' ? 'create-empty' : 'create-inherit',
			resolveChanges,
		);

		if (preparation.status !== 'ready') {
			return {
				...getContext(),
				...preparation,
			};
		}

		if (mode === 'inherit') {
			try {
				reportGraphProgress(onProgress, { stage: 'commit-state' });
				await this.stateService.setGraphState(null, true);
			} catch (error) {
				return {
					...getContext(),
					mode,
					status: 'failure',
					stage: 'state',
					error,
				};
			}

			return {
				...getContext(),
				mode,
				status: 'success',
			};
		}

		const snapshot: GraphSnapshot = {
			version: GRAPH_SNAPSHOT_VERSION,
			nodes: [],
			relations: {},
		};

		const application = await this.applyGraphSnapshot(
			snapshot,
			'all',
			'all',
			null,
			onProgress,
		);

		if (application.status === 'failure') {
			return {
				...getContext(),
				mode,
				status: 'failure',
				stage: 'apply',
				snapshot,
				application,
			};
		}

		return {
			...getContext(),
			mode,
			status: 'success',
			snapshot,
			application,
		};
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
				const result = await this.saveWorkingGraph(decision.name, false);
				if (result.status === 'state-failure') {
					throw result.error;
				}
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
			const snapshot = this.graphService.buildLocationGraph(tree);
			let snapshotChanged = true;

			try {
				const saved = await this.storage.loadGraph(DEFAULT_GRAPH_NAME);
				snapshotChanged = JSON.stringify(saved) !== JSON.stringify(snapshot);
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
				await this.storage.saveDefaultGraph(snapshot);
			}

			let relationsChanged = false;
			if (shouldApply) {
				const result = await this.applyGraphSnapshot(
					snapshot,
					'location',
					'location',
					DEFAULT_GRAPH_NAME,
				);
				if (result.status === 'failure') {
					return {
						status: 'failure',
						error: result.error,
						application: result,
					};
				}

				const { resolution } = result;
				if (resolution.missingNodes.length > 0 || resolution.conflictingNodes.length > 0) {
					return { status: 'partial', application: result };
				}

				relationsChanged = result.updatedNoteCount > 0;
			}

			return {
				status: snapshotChanged || relationsChanged ? 'updated' : 'unchanged',
			};
		} catch (error) {
			return { status: 'failure', error };
		}
	}
}
