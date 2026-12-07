import type {
	GraphResolutionResult,
} from '../core/file-graph-service';

import type {
	GraphNodeIdentity,
	GraphSnapshot,
} from '../data/file-graph-data';

export interface GraphReportRelation {
	source: GraphNodeIdentity;
	target: GraphNodeIdentity;
}

export interface GraphMissingNodeDetail {
	identity: GraphNodeIdentity;
	affectedRelations: GraphReportRelation[];
}

export interface GraphConflictDetail {
	path: string;
	identities: GraphNodeIdentity[];
	affectedRelations: GraphReportRelation[];
}

export interface GraphResolutionReport {
	conflictingNodeCount: number;
	unmatchedVaultNoteCount: number;
	missingDetails: GraphMissingNodeDetail[];
	conflictDetails: GraphConflictDetail[];
}

/**
 * Build report details from a snapshot and its resolution result.
 * The snapshot and resolution must belong to the same application.
 */
export function buildGraphResolutionReport(
	snapshot: GraphSnapshot,
	resolution: GraphResolutionResult,
): GraphResolutionReport {
	const relationsByNode = new Map<
		number,
		GraphReportRelation[]
	>();

	const getIdentity = (index: number): GraphNodeIdentity => {
		const identity = snapshot.nodes[index];

		if (identity === undefined) {
			throw new Error(
				`Invalid graph report node index: ${index}`,
			);
		}

		return identity;
	};

	const addRelation = (
		index: number,
		relation: GraphReportRelation,
	): void => {
		const relations = relationsByNode.get(index);

		if (relations === undefined) {
			relationsByNode.set(index, [relation]);
		} else {
			relations.push(relation);
		}
	};

	// Index each skipped directed relationship by both endpoints.
	for (const relation of resolution.skippedRelations) {
		const detail: GraphReportRelation = {
			source: getIdentity(relation.sourceIndex),
			target: getIdentity(relation.targetIndex),
		};

		addRelation(relation.sourceIndex, detail);
		addRelation(relation.targetIndex, detail);
	}

	const missingDetails: GraphMissingNodeDetail[] =
		resolution.missingNodes.map(index => ({
			identity: getIdentity(index),
			affectedRelations: relationsByNode.get(index) ?? [],
		}));

	const conflictDetails: GraphConflictDetail[] =
		resolution.conflictingNodes.map(conflict => {
			const affectedRelations =
				new Set<GraphReportRelation>();

			for (const index of conflict.nodeIndices) {
				for (const relation of relationsByNode.get(index) ?? []) {
					affectedRelations.add(relation);
				}
			}

			return {
				path: conflict.path,
				identities: conflict.nodeIndices.map(getIdentity),
				affectedRelations: [...affectedRelations],
			};
		});

	const conflictingNodeCount =
		resolution.conflictingNodes.reduce(
			(count, conflict) =>
				count + conflict.nodeIndices.length,
			0,
		);

	const unmatchedVaultNoteCount =
		resolution.extraNotePaths.length +
		resolution.vaultNoteCount -
		resolution.scopeNoteCount;

	return {
		conflictingNodeCount,
		unmatchedVaultNoteCount,
		missingDetails,
		conflictDetails,
	};
}
