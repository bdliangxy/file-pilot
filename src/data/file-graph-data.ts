import { FilePilotError } from '../error';

export interface GraphState {
	activeGraphName: string | null;
	graphDirty: boolean;
}

export const DEFAULT_GRAPH_DATA: GraphState = {
	activeGraphName: null,
	graphDirty: false,
};

export const GRAPH_SNAPSHOT_VERSION = 1;
export const DEFAULT_GRAPH_NAME = 'File Location';

export function isDefaultGraphName(name: string): boolean {
	return name.toLowerCase() === DEFAULT_GRAPH_NAME.toLowerCase();
}

export type GraphScope = 'location' | 'all';

export function getGraphScope(name: string | null): GraphScope {
	return name !== null && isDefaultGraphName(name)
		? 'location'
		: 'all';
}

export interface GraphNodeIdentity {
	path: string;
	fileId?: string;
}

export interface GraphSnapshot {
	version: number;
	nodes: GraphNodeIdentity[];
	relations: Record<number, number[]>;
}

function isObject(
	value: unknown,
): value is Record<string, unknown> {
	return (
		typeof value === 'object' &&
		value !== null &&
		!Array.isArray(value)
	);
}

/**
 * Validates whether a value conforms to the GraphSnapshot structure.
 *
 * Checks:
 * - Supported snapshot version.
 * - Valid nodes array and relations object.
 * - Non-empty and unique node paths.
 * - Non-empty file IDs when provided.
 * - Valid source and target node indices.
 * - No self-references or duplicate outgoing relationships.
 *
 * Duplicate file IDs are allowed and handled during graph restoration.
 * This function does not verify whether the referenced notes exist
 * in the current Vault.
 *
 * @returns Whether the value is a valid GraphSnapshot.
 */
export function isGraphSnapshot(
	value: unknown,
): value is GraphSnapshot {
	if (!isObject(value)) {
		return false;
	}

	if (value.version !== GRAPH_SNAPSHOT_VERSION) {
		return false;
	}

	if (
		!Array.isArray(value.nodes) ||
		!isObject(value.relations)
	) {
		return false;
	}

	const nodes: unknown[] = value.nodes;
	const paths = new Set<string>();

	for (const node of nodes) {
		if (!isObject(node)) {
			return false;
		}

		if (
			typeof node.path !== 'string' ||
			node.path.trim().length === 0 ||
			paths.has(node.path)
		) {
			return false;
		}

		if (
			node.fileId !== undefined &&
			(
				typeof node.fileId !== 'string' ||
				node.fileId.trim().length === 0
			)
		) {
			return false;
		}

		paths.add(node.path);
	}

	for (const [key, targets] of Object.entries(
		value.relations,
	)) {
		const source = Number(key);

		if (
			!Number.isInteger(source) ||
			source < 0 ||
			source >= nodes.length ||
			String(source) !== key ||
			!Array.isArray(targets)
		) {
			return false;
		}

		const uniqueTargets = new Set<number>();

		for (const target of targets as unknown[]) {
			if (
				typeof target !== 'number' ||
				!Number.isInteger(target) ||
				target < 0 ||
				target >= nodes.length ||
				target === source ||
				uniqueTargets.has(target)
			) {
				return false;
			}

			uniqueTargets.add(target);
		}
	}

	return true;
}

function getGraphNodeKey(node: GraphNodeIdentity): string {
	return node.fileId !== undefined
		? JSON.stringify(['file', node.fileId])
		: JSON.stringify(['path', node.path]);
}

function collectGraphRelationKeys(snapshot: GraphSnapshot): Set<string> {
	if (!isGraphSnapshot(snapshot)) {
		throw new FilePilotError(
			'FILE_GRAPH_SNAPSHOT_INVALID',
			'Invalid graph snapshot for comparison',
		);
	}

	const nodeKeys = snapshot.nodes.map(getGraphNodeKey);
	const participatingNodes = new Map<string, number>();
	const relations = new Set<string>();

	const getParticipatingNodeKey = (index: number): string => {
		const key = nodeKeys[index]!;
		const existing = participatingNodes.get(key);
		if (existing !== undefined && existing !== index) {
			throw new FilePilotError(
				'FILE_GRAPH_SNAPSHOT_INVALID',
				`Ambiguous graph node identity: ${key}`,
			);
		}
		participatingNodes.set(key, index);
		return key;
	};

	for (const [source, targets] of Object.entries(snapshot.relations)) {
		for (const target of targets) {
			const sourceKey = getParticipatingNodeKey(Number(source));
			const targetKey = getParticipatingNodeKey(target);
			relations.add(JSON.stringify([sourceKey, targetKey]));
		}
	}

	return relations;
}

/**
 * Compare directed relationships independently of node indices and link order.
 * Isolated nodes do not affect equality.
 */
export function areGraphRelationsEqual(
	first: GraphSnapshot,
	second: GraphSnapshot,
): boolean {
	const firstRelations = collectGraphRelationKeys(first);
	const secondRelations = collectGraphRelationKeys(second);

	if (firstRelations.size !== secondRelations.size) {
		return false;
	}

	for (const relation of firstRelations) {
		if (!secondRelations.has(relation)) {
			return false;
		}
	}

	return true;
}
