
import {
	App,
	TFile,
	getFrontMatterInfo,
	parseYaml,
	parseLinktext,
} from 'obsidian';

import { PluginStateService } from '../data/plugin-state-service';
import { FilePilotError } from '../error';
import type { FileRecord } from './file-interface';
import type { PortalTreeNode } from '../utils/portal-tree-utils';
import { collectPortalTreeRelations } from '../utils/file-graph-utils';
import {
	GRAPH_SNAPSHOT_VERSION,
	getGraphScope,
	isGraphSnapshot,
	type GraphNodeIdentity,
	type GraphScope,
	type GraphSnapshot,
} from '../data/file-graph-data';

const GRAPH_LINKS_PROPERTY = 'file-pilot-links';

interface GraphNodeContext {
	notes: TFile[];
	identities: Map<string, GraphNodeIdentity>;
}

type GraphNodeResolution =
	| {
		status: 'resolved';
		note: TFile;
	}
	| {
		status: 'missing';
	};

export interface GraphRelation {
	sourceIndex: number;
	targetIndex: number;
}

export interface GraphResolutionResult {
	resolvedNodes: Map<number, TFile>;
	missingNodes: number[];
	conflictingNodes: {
		path: string;
		nodeIndices: number[];
	}[];
	extraNotePaths: string[];
	restorableRelations: GraphRelation[];
	skippedRelations: GraphRelation[];
	snapshotNodeCount: number;
	vaultNoteCount: number;
	scopeNoteCount: number;
	totalRelationCount: number;
}

export interface GraphNoteUpdate {
	note: TFile;
	previousLinks: string[] | undefined;
	nextLinks: string[];
}

export interface GraphUpdatePlan {
	updates: GraphNoteUpdate[];
	unchangedNoteCount: number;
}

export interface GraphRollbackFailure {
	path: string;
	error: unknown;
}

export type GraphUpdateExecutionResult =
	| {
		status: 'success';
		updatedNoteCount: number;
		unchangedNoteCount: number;
	}
	| {
		status: 'failure';
		failedNotePath: string;
		error: unknown;
		rollbackFailures: GraphRollbackFailure[];
	};

export interface LocationGraphPlan {
	snapshot: GraphSnapshot;
	portalPath: string;
}

export interface LocationGraphSyncResult {
	updatedNoteCount: number;
	unchangedNoteCount: number;
}

/**
 * Represents a connection between the current node and another note.
 */
export interface GraphConnection {
	/** The note at the other end of the connection. */
	note: TFile;
	/** Whether the connection exists in the file-pilot-links property. */
	filePilotLink: boolean;
	/** Whether the connection also exists in the note body or other properties. */
	otherLink: boolean;
}

/**
 * Groups all connections of a node by link direction.
 */
export interface GraphNodeConnections {
	/** Notes that link to the current node. */
	incoming: GraphConnection[];
	/** Notes that the current node links to. */
	outgoing: GraphConnection[];
}

export class FileGraphService {
	constructor(
		private readonly app: App,
		private readonly stateService: PluginStateService,
	) { }

	private getPortalNotePath(): string {
		const projectName = this.stateService.getProjectName();
		return `${projectName || 'PORTAL NOTE'}.md`;
	}

	/**
	 * Define the location graph scope using FileRecords and the current Portal Note.
	 * Relation editing is not restricted to this scope.
	 */
	private getLocationNodeIdentities(
		records: readonly FileRecord[] = this.stateService.getFileRecords(),
	): Map<string, GraphNodeIdentity> {
		const portalPath = this.getPortalNotePath();
		const identities = new Map<string, GraphNodeIdentity>();
		identities.set(portalPath, { path: portalPath });

		for (const record of records) {
			identities.set(record.shadowNotePath, {
				path: record.shadowNotePath,
				fileId: record.id,
			});
		}

		return identities;
	}

	/**
	 * Collect existing Markdown notes and their identities within the requested scope.
	 */
	private getGraphNodeContext(scope: GraphScope): GraphNodeContext {
		const locationIdentities = this.getLocationNodeIdentities();
		const notes = scope === 'location'
			? Array.from(locationIdentities.keys())
				.map(path => this.app.vault.getFileByPath(path))
				.filter(
					(note): note is TFile =>
						note !== null && note.extension === 'md',
				)
			: this.app.vault.getMarkdownFiles();

		const identities = new Map<string, GraphNodeIdentity>();
		for (const note of notes) {
			identities.set(
				note.path,
				locationIdentities.get(note.path) ?? { path: note.path },
			);
		}

		return { notes, identities };
	}

	/**
	 * Resolve a snapshot node without falling back to path when its ID is missing.
	 */
	private resolveGraphNode(
		identity: GraphNodeIdentity,
		context: GraphNodeContext,
		fileRecordIndex: ReadonlyMap<string, FileRecord>,
	): GraphNodeResolution {
		let path = identity.path;

		if (identity.fileId !== undefined) {
			const record = fileRecordIndex.get(identity.fileId);
			if (record === undefined) {
				return { status: 'missing' };
			}

			path = record.shadowNotePath;
		}

		if (!context.identities.has(path)) {
			return { status: 'missing' };
		}

		const note = this.app.vault.getFileByPath(path);

		return note !== null && note.extension === 'md'
			? { status: 'resolved', note }
			: { status: 'missing' };
	}

	/**
	 * Resolve snapshot nodes and classify relationships without modifying the Vault.
	 * The calling operation owns the exclusive lock.
	 */
	resolveGraphSnapshot(
		snapshot: GraphSnapshot,
		scope: GraphScope,
	): GraphResolutionResult {
		if (!isGraphSnapshot(snapshot)) {
			throw new FilePilotError(
				'FILE_GRAPH_SNAPSHOT_INVALID',
				'Invalid graph snapshot for resolution',
			);
		}

		const context = this.getGraphNodeContext(scope);
		const fileRecordIndex = this.stateService.getFileRecordIndex();
		const resolvedNodes = new Map<number, TFile>();
		const missingNodes: number[] = [];
		const matchedNoteOwners = new Map<string, number[]>();

		for (const [index, identity] of snapshot.nodes.entries()) {
			const resolution = this.resolveGraphNode(
				identity,
				context,
				fileRecordIndex,
			);
			if (resolution.status === 'missing') {
				missingNodes.push(index);
				continue;
			}

			const note = resolution.note;
			resolvedNodes.set(index, note);

			const owners = matchedNoteOwners.get(note.path);
			if (owners === undefined) {
				matchedNoteOwners.set(note.path, [index]);
			} else {
				owners.push(index);
			}
		}

		// Exclude every node involved in a collision, including the first match.
		const conflictingNodes: GraphResolutionResult['conflictingNodes'] = [];
		for (const [path, nodeIndices] of matchedNoteOwners) {
			if (nodeIndices.length > 1) {
				conflictingNodes.push({ path, nodeIndices });
				for (const index of nodeIndices) {
					resolvedNodes.delete(index);
				}
			}
		}

		// Conflicting notes are matched notes, not extra notes.
		const extraNotePaths = context.notes
			.filter(note => !matchedNoteOwners.has(note.path))
			.map(note => note.path);

		const restorableRelations: GraphRelation[] = [];
		const skippedRelations: GraphRelation[] = [];
		for (const [source, targets] of Object.entries(snapshot.relations)) {
			const sourceIndex = Number(source);
			for (const targetIndex of targets) {
				const relation = { sourceIndex, targetIndex };
				if (
					resolvedNodes.has(sourceIndex) &&
					resolvedNodes.has(targetIndex)
				) {
					restorableRelations.push(relation);
				} else {
					skippedRelations.push(relation);
				}
			}
		}

		return {
			resolvedNodes,
			missingNodes,
			conflictingNodes,
			extraNotePaths,
			restorableRelations,
			skippedRelations,
			snapshotNodeCount: snapshot.nodes.length,
			vaultNoteCount: scope === 'all'
				? context.notes.length
				: this.app.vault.getMarkdownFiles().length,
			scopeNoteCount: context.notes.length,
			totalRelationCount: restorableRelations.length + skippedRelations.length,
		};
	}

	/** Build outgoing links from relationships that passed snapshot resolution. */
	private buildTargetLinks(
		resolution: GraphResolutionResult,
	): Map<string, Map<string, string>> {
		const targetLinks = new Map<string, Map<string, string>>();
		for (const { sourceIndex, targetIndex } of resolution.restorableRelations) {
			const source = resolution.resolvedNodes.get(sourceIndex);
			const target = resolution.resolvedNodes.get(targetIndex);
			if (source === undefined || target === undefined) {
				throw new Error('Restorable relationship has an unresolved endpoint');
			}

			const linktext = this.app.metadataCache.fileToLinktext(
				target,
				source.path,
				true,
			);
			const link = `[[${linktext}]]`;
			const links = targetLinks.get(source.path);
			if (links === undefined) {
				targetLinks.set(source.path, new Map([[target.path, link]]));
			} else {
				links.set(target.path, link);
			}
		}
		return targetLinks;
	}

	/** Read the current managed links from the note, preserving property absence. */
	private async readNoteLinks(note: TFile): Promise<string[] | undefined> {
		const content = await this.app.vault.read(note);
		const info = getFrontMatterInfo(content);

		let parsed: unknown = {};
		if (info.exists) {
			try {
				parsed = parseYaml(info.frontmatter) ?? {};
			} catch {
				throw new FilePilotError(
					'FILE_GRAPH_FRONTMATTER_INVALID',
					`Invalid Frontmatter: ${note.path}`,
				);
			}
		}
		if (
			typeof parsed !== 'object' ||
			parsed === null ||
			Array.isArray(parsed)
		) {
			throw new FilePilotError(
				'FILE_GRAPH_FRONTMATTER_INVALID',
				`Invalid Frontmatter properties: ${note.path}`,
			);
		}

		const raw = (parsed as Record<string, unknown>)[GRAPH_LINKS_PROPERTY];
		if (raw === undefined) {
			return undefined;
		}
		if (
			!Array.isArray(raw) ||
			!raw.every((value: unknown): value is string => typeof value === 'string')
		) {
			throw new FilePilotError(
				'FILE_GRAPH_FRONTMATTER_INVALID',
				`Invalid graph links: ${note.path}`,
			);
		}
		return raw;
	}

	/**
	 * Plan relationship replacement without modifying notes or graph state.
	 * The scope controls coverage, independently of snapshot resolution.
	 * The calling operation owns the exclusive lock.
	 */
	async buildGraphUpdatePlan(
		resolution: GraphResolutionResult,
		scope: GraphScope,
	): Promise<GraphUpdatePlan> {
		const targetLinks = this.buildTargetLinks(resolution);
		const { notes, identities } = this.getGraphNodeContext(scope);
		const updates: GraphNoteUpdate[] = [];
		let unchangedNoteCount = 0;

		for (const note of notes) {
			const previousLinks = await this.readNoteLinks(note);
			const desiredLinks = targetLinks.get(note.path) ?? new Map<string, string>();
			const currentTargets = new Set<string>();
			const preserved: string[] = [];
			let hasInvalidLink = false;

			for (const link of previousLinks ?? []) {
				const target = this.resolveManagedLink(note, link);
				if (
					target !== null &&
					target.extension === 'md' &&
					identities.has(target.path)
				) {
					currentTargets.add(target.path);
				} else if (scope === 'location') {
					// Keep out-of-scope and unresolved links during location synchronization.
					preserved.push(link);
				} else {
					// Full replacement must remove links that cannot be resolved.
					hasInvalidLink = true;
				}
			}

			// Compare destination sets rather than wikilink text or array order.
			if (
				!hasInvalidLink &&
				currentTargets.size === desiredLinks.size &&
				Array.from(currentTargets).every(path => desiredLinks.has(path))
			) {
				unchangedNoteCount++;
				continue;
			}

			const preservedSet = new Set(preserved);
			const nextLinks = [
				...Array.from(desiredLinks.values()).filter(link => !preservedSet.has(link)),
				...preserved,
			];
			updates.push({
				note,
				previousLinks,
				nextLinks,
			});
		}

		return { updates, unchangedNoteCount };
	}

	/** Write or remove only the managed link property. */
	private async writeNoteLinks(
		note: TFile,
		links: readonly string[] | undefined,
	): Promise<void> {
		await this.app.fileManager.processFrontMatter(
			note,
			(frontmatter: Record<string, unknown>) => {
				if (links === undefined) {
					delete frontmatter[GRAPH_LINKS_PROPERTY];
				} else {
					frontmatter[GRAPH_LINKS_PROPERTY] = [...links];
				}
			},
		);
	}

	/**
	 * Restore original managed links in reverse write order.
	 * Continue restoring the remaining notes even when a restoration fails.
	 * The calling operation owns the exclusive lock.
	 */
	async rollbackGraphUpdates(
		updates: readonly GraphNoteUpdate[],
	): Promise<GraphRollbackFailure[]> {
		const failures: GraphRollbackFailure[] = [];
		for (const update of [...updates].reverse()) {
			try {
				await this.writeNoteLinks(update.note, update.previousLinks);
			} catch (error) {
				failures.push({ path: update.note.path, error });
			}
		}
		return failures;
	}

	/**
	 * Execute planned note updates sequentially and roll back attempted writes on failure.
	 * The calling operation owns the exclusive lock and graph state persistence.
	 */
	async executeGraphUpdatePlan(
		plan: GraphUpdatePlan,
	): Promise<GraphUpdateExecutionResult> {
		const attemptedUpdates: GraphNoteUpdate[] = [];
		for (const update of plan.updates) {
			// A failed write may already have changed the note.
			attemptedUpdates.push(update);
			try {
				await this.writeNoteLinks(update.note, update.nextLinks);
			} catch (error) {
				const rollbackFailures = await this.rollbackGraphUpdates(attemptedUpdates);
				return {
					status: 'failure',
					failedNotePath: update.note.path,
					error,
					rollbackFailures,
				};
			}
		}

		return {
			status: 'success',
			updatedNoteCount: attemptedUpdates.length,
			unchangedNoteCount: plan.unchangedNoteCount,
		};
	}

	/**
	 * Capture File Pilot relationships within the requested graph scope.
	 * Only nodes participating in captured relationships are stored.
	 * The calling operation owns the exclusive lock.
	 */
	async captureGraph(scope: GraphScope): Promise<GraphSnapshot> {
		const { notes, identities } = this.getGraphNodeContext(scope);

		// Temporarily stores notes with outgoing links and their original file-pilot-links.
		const sourceLinks: {
			note: TFile;
			links: string[];
		}[] = [];

		// Read only notes belonging to the snapshot scope.
		for (const note of notes) {
			const links = await this.readNoteLinks(note);
			if (links !== undefined && links.length > 0) {
				sourceLinks.push({ note, links });
			}
		}

		// nodes: Stores the identities of nodes involved in graph relations.
		// relations: Stores directed relationships between nodes.
		// nodeIndices: Fast lookup of node indices by path.
		const nodes: GraphNodeIdentity[] = [];
		const relations: Record<number, number[]> = {};
		const nodeIndices = new Map<string, number>();

		// Assign an index when a node first participates in a relationship.
		const getNodeIndex = (
			identity: GraphNodeIdentity,
		): number => {
			const existing = nodeIndices.get(identity.path);

			if (existing !== undefined) {
				return existing;
			}

			const index = nodes.length;

			nodes.push(identity);
			nodeIndices.set(identity.path, index);

			return index;
		};

		// Resolve managed wikilinks and build the adjacency list.
		for (const { note, links } of sourceLinks) {
			const source = identities.get(note.path);

			if (source === undefined) {
				continue;
			}

			const targets = new Map<string, GraphNodeIdentity>();

			for (const link of links) {
				const target = this.resolveManagedLink(
					note,
					link,
				);

				if (
					target === null ||
					target.extension !== 'md' ||
					target.path === note.path
				) {
					continue;
				}

				const identity = identities.get(target.path);

				if (identity !== undefined) {
					targets.set(identity.path, identity);
				}
			}

			if (targets.size === 0) {
				continue;
			}

			const sourceIndex = getNodeIndex(source);

			relations[sourceIndex] = Array.from(
				targets.values(),
				getNodeIndex,
			);
		}

		return {
			version: GRAPH_SNAPSHOT_VERSION,
			nodes,
			relations,
		};
	}

	/**
	 * Get the native graph connections and identify their sources.
	 */
	getNodeConnections(note: TFile): GraphNodeConnections {
		const resolved = this.app.metadataCache.resolvedLinks;

		const incoming: GraphConnection[] = [];
		const outgoing: GraphConnection[] = [];

		// Get all target paths linked from this note, or an empty list if none exist.
		for (const targetPath of Object.keys(
			resolved[note.path] ?? {},
		)) {
			if (targetPath === note.path) {
				continue;
			}

			const target = this.app.vault.getFileByPath(targetPath);

			if (target) {
				outgoing.push(this.createGraphConnection(note, target, target));
			}
		}

		for (const [sourcePath, targets] of Object.entries(resolved)) {
			if (
				sourcePath === note.path ||
				(targets[note.path] ?? 0) === 0
			) {
				continue;
			}

			const source = this.app.vault.getFileByPath(sourcePath);

			if (source) {
				incoming.push(this.createGraphConnection(source, note, source));
			}
		}

		return { incoming, outgoing };
	}

	/**
	 * Classify a resolved connection by its source.
	 */
	private createGraphConnection(
		source: TFile,
		target: TFile,
		connectedNote: TFile,
	): GraphConnection {
		const cache = this.app.metadataCache.getFileCache(source);

		const resolvesToTarget = (link: string): boolean => {
			const { path } = parseLinktext(link);

			return this.app.metadataCache.getFirstLinkpathDest(
				path,
				source.path,
			)?.path === target.path;
		};

		const isManagedProperty = (key: string): boolean =>
			key === GRAPH_LINKS_PROPERTY ||
			(
				key.startsWith(`${GRAPH_LINKS_PROPERTY}.`) &&
				/^\d+$/.test(
					key.slice(GRAPH_LINKS_PROPERTY.length + 1),
				)
			);

		const managedLinks = (cache?.frontmatterLinks ?? []).filter(
			link =>
				isManagedProperty(link.key) &&
				resolvesToTarget(link.link),
		);

		const otherFrontmatterLink = (
			cache?.frontmatterLinks ?? []
		).some(
			link =>
				!isManagedProperty(link.key) &&
				resolvesToTarget(link.link),
		);

		const otherBodyLink = [
			...(cache?.links ?? []),
			...(cache?.embeds ?? []),
		].some(link => resolvesToTarget(link.link));

		const hasFilePilotLink = managedLinks.length > 0;

		return {
			note: connectedNote,
			filePilotLink: hasFilePilotLink,
			otherLink:
				otherFrontmatterLink ||
				otherBodyLink ||
				!hasFilePilotLink,
		};
	}

	/**
	 * Build the location graph from the supplied tree without reading or writing notes.
	 * The Portal Note represents the virtual root.
	 */
	buildLocationGraph(tree: PortalTreeNode): LocationGraphPlan {
		const relations = collectPortalTreeRelations(tree);
		const portalPath = this.getPortalNotePath();
		const nodes: GraphNodeIdentity[] = relations.length === 0
			? []
			: [{ path: portalPath }];
		const nodeIndices = new Map<string, number>();
		const graphRelations: Record<number, number[]> = {};

		for (const { childRecord: record } of relations) {
			if (nodeIndices.has(record.id)) {
				throw new FilePilotError(
					'FILE_GRAPH_SNAPSHOT_INVALID',
					`Duplicate location graph record: ${record.id}`,
				);
			}
			nodeIndices.set(record.id, nodes.length);
			nodes.push({
				path: record.shadowNotePath,
				fileId: record.id,
			});
		}

		for (const relation of relations) {
			const source = relation.parentRecordId === null
				? 0
				: nodeIndices.get(relation.parentRecordId);
			const target = nodeIndices.get(relation.childRecord.id);
			if (source === undefined || target === undefined) {
				throw new FilePilotError(
					'FILE_GRAPH_RECORD_MISSING',
					`Graph record not found: ${relation.childRecord.id}`,
				);
			}
			(graphRelations[source] ??= []).push(target);
		}

		const snapshot: GraphSnapshot = {
			version: GRAPH_SNAPSHOT_VERSION,
			nodes,
			relations: graphRelations,
		};
		if (!isGraphSnapshot(snapshot)) {
			throw new FilePilotError(
				'FILE_GRAPH_SNAPSHOT_INVALID',
				'Invalid location graph snapshot',
			);
		}

		return { snapshot, portalPath };
	}

	/**
	 * Apply a location graph plan to the notes used by its tree snapshot.
	 * The calling operation owns the exclusive lock.
	 */
	async applyLocationGraph(plan: LocationGraphPlan): Promise<LocationGraphSyncResult> {
		const { snapshot, portalPath } = plan;
		if (
			!isGraphSnapshot(snapshot) ||
			portalPath.trim().length === 0 ||
			(snapshot.nodes.length > 0 && (
				snapshot.nodes[0]?.path !== portalPath ||
				snapshot.nodes[0]?.fileId !== undefined ||
				snapshot.nodes.slice(1).some(node => node.fileId === undefined)
			))
		) {
			throw new FilePilotError(
				'FILE_GRAPH_SNAPSHOT_INVALID',
				'Invalid location graph plan',
			);
		}

		const portalEntry = this.app.vault.getAbstractFileByPath(portalPath);
		if (portalEntry === null) {
			throw new FilePilotError(
				'PORTAL_NOTE_NOT_FOUND',
				`Portal Note not found: ${portalPath}`,
			);
		}
		if (!(portalEntry instanceof TFile)) {
			throw new FilePilotError(
				'PORTAL_NOTE_PATH_OCCUPIED',
				`Portal Note path is occupied: ${portalPath}`,
			);
		}

		// Resolve every note before modifying any Properties.
		// Include the Portal Note even when the snapshot is empty.
		const notes: TFile[] = [portalEntry];
		for (const identity of snapshot.nodes.slice(1)) {
			const note = this.app.vault.getFileByPath(identity.path);
			if (note === null) {
				throw new FilePilotError(
					'SHADOW_NOTE_NOT_FOUND',
					`Shadow Note not found: ${identity.path}`,
				);
			}
			notes.push(note);
		}

		// Derive the update scope from the same plan as the desired relationships.
		const snapshotPaths = new Set(notes.map(note => note.path));
		let updatedNoteCount = 0;
		let unchangedNoteCount = 0;

		for (const [index, note] of notes.entries()) {
			// Visit leaf nodes as well to remove obsolete scoped links.
			const links = (snapshot.relations[index] ?? []).map(targetIndex => {
				const target = notes[targetIndex];
				if (target === undefined) {
					throw new FilePilotError(
						'FILE_GRAPH_SNAPSHOT_INVALID',
						`Invalid location graph target: ${targetIndex}`,
					);
				}
				const linktext = this.app.metadataCache.fileToLinktext(
					target,
					note.path,
					true,
				);
				return `[[${linktext}]]`;
			});

			const changed = await this.updateNoteLinks(
				note,
				links,
				snapshotPaths,
			);
			if (changed) {
				updatedNoteCount++;
			} else {
				unchangedNoteCount++;
			}
		}

		return { updatedNoteCount, unchangedNoteCount };
	}

	/**
	 * Replace only links within the snapshot scope, preserving all other links.
	 * Skip writing when the scoped links are already identical.
	 */
	private async updateNoteLinks(
		note: TFile,
		links: readonly string[],
		snapshotPaths: ReadonlySet<string>,
	): Promise<boolean> {
		const previousLinks = await this.readNoteLinks(note);

		const getUpdatedLinks = (raw: unknown): string[] | null => {
			if (raw === undefined) {
				return [...links];
			}

			if (
				!Array.isArray(raw) ||
				!raw.every((value: unknown): value is string => typeof value === 'string')
			) {
				throw new FilePilotError(
					'FILE_GRAPH_FRONTMATTER_INVALID',
					`Invalid graph links: ${note.path}`,
				);
			}

			const scoped: string[] = [];
			const preserved: string[] = [];
			for (const link of raw) {
				const target = this.resolveManagedLink(note, link);
				if (
					target !== null &&
					target.extension === 'md' &&
					snapshotPaths.has(target.path)
				) {
					scoped.push(link);
				} else {
					preserved.push(link);
				}
			}

			if (
				scoped.length === links.length &&
				scoped.every((value, index) => value === links[index])
			) {
				return null;
			}

			// Preserve unresolved links and links to notes outside the snapshot.
			const preservedSet = new Set(preserved);
			const nextLinks = [...links.filter(link => !preservedSet.has(link)), ...preserved];
			return raw.length === nextLinks.length &&
				raw.every((value, index) => value === nextLinks[index])
				? null
				: nextLinks;
		};

		if (getUpdatedLinks(previousLinks) === null) {
			return false;
		}

		// Persist the dirty flag before changing the working graph.
		await this.stateService.markGraphDirty();

		let changed = false;
		await this.app.fileManager.processFrontMatter(
			note,
			(frontmatter: Record<string, unknown>) => {
				const nextLinks = getUpdatedLinks(frontmatter[GRAPH_LINKS_PROPERTY]);
				if (nextLinks !== null) {
					frontmatter[GRAPH_LINKS_PROPERTY] = nextLinks;
					changed = true;
				}
			},
		);

		return changed;
	}

	/**
	 * Add or remove a File Pilot managed connection.
	 */
	async setNodeConnection(
		source: TFile,
		target: TFile,
		connected: boolean,
	): Promise<boolean> {
		return this.stateService.runExclusive(
			'edit',
			() => this.setNodeConnectionInternal(source, target, connected),
		);
	}

	private affectsActiveGraph(source: TFile, target: TFile): boolean {
		if (
			source.extension !== 'md' ||
			target.extension !== 'md' ||
			source.path === target.path
		) {
			return false;
		}

		const scope = getGraphScope(this.stateService.getActiveGraphName());
		if (scope === 'all') {
			return true;
		}

		const identities = this.getLocationNodeIdentities();
		return identities.has(source.path) && identities.has(target.path);
	}

	private async setNodeConnectionInternal(
		source: TFile,
		target: TFile,
		connected: boolean,
	): Promise<boolean> {
		if (connected && source.path === target.path) {
			throw new FilePilotError(
				'FILE_GRAPH_SELF_LINK',
				`A graph node cannot link to itself: ${source.path}`,
			);
		}

		if (
			this.app.vault.getFileByPath(source.path) !== source ||
			this.app.vault.getFileByPath(target.path) !== target
		) {
			throw new FilePilotError(
				'FILE_GRAPH_NOTE_NOT_FOUND',
				`Graph connection endpoint no longer exists: ${source.path} -> ${target.path}`,
			);
		}

		// Validate graph connection endpoint types.
		if (
			source.extension !== 'md' ||
			(connected && target.extension !== 'md')
		) {
			throw new FilePilotError(
				'FILE_GRAPH_INVALID_NOTE_TYPE',
				'Graph connection endpoints must be Markdown notes',
			);
		}

		const matchesTarget = (link: string): boolean =>
			this.resolveManagedLink(source, link)?.path === target.path;

		const content = await this.app.vault.read(source);
		const info = getFrontMatterInfo(content);

		let parsed: unknown = {};

		if (info.exists) {
			try {
				parsed = parseYaml(info.frontmatter) ?? {};
			} catch {
				throw new FilePilotError(
					'FILE_GRAPH_FRONTMATTER_INVALID',
					`Invalid Frontmatter: ${source.path}`,
				);
			}
		}

		if (
			typeof parsed !== 'object' ||
			parsed === null ||
			Array.isArray(parsed)
		) {
			throw new FilePilotError(
				'FILE_GRAPH_FRONTMATTER_INVALID',
				`Invalid Frontmatter: ${source.path}`,
			);
		}

		const raw = (
			parsed as Record<string, unknown>
		)[GRAPH_LINKS_PROPERTY];

		let existing: string[] = [];

		if (raw !== undefined) {
			if (
				!Array.isArray(raw) ||
				!raw.every(value => typeof value === 'string')
			) {
				throw new FilePilotError(
					'FILE_GRAPH_FRONTMATTER_INVALID',
					`Invalid graph links: ${source.path}`,
				);
			}

			existing = raw;
		}

		if (existing.some(matchesTarget) === connected) {
			return false;
		}

		// Only changes within the active graph scope affect its dirty flag.
		if (this.affectsActiveGraph(source, target)) {
			await this.stateService.markGraphDirty();
		}

		let changed = false;

		await this.app.fileManager.processFrontMatter(
			source,
			(frontmatter: Record<string, unknown>) => {
				if (
					this.app.vault.getFileByPath(source.path) !== source ||
					this.app.vault.getFileByPath(target.path) !== target
				) {
					throw new FilePilotError(
						'FILE_GRAPH_NOTE_NOT_FOUND',
						`Graph connection endpoint no longer exists: ${source.path} -> ${target.path}`,
					);
				}

				const value: unknown =
					frontmatter[GRAPH_LINKS_PROPERTY];

				let links: string[] = [];

				if (value !== undefined) {
					if (
						!Array.isArray(value) ||
						!value.every(item => typeof item === 'string')
					) {
						throw new FilePilotError(
							'FILE_GRAPH_FRONTMATTER_INVALID',
							`Invalid graph links: ${source.path}`,
						);
					}

					links = value;
				}

				if (links.some(matchesTarget) === connected) {
					return;
				}

				if (connected) {
					const linktext =
						this.app.metadataCache.fileToLinktext(
							target,
							source.path,
							true,
						);

					frontmatter[GRAPH_LINKS_PROPERTY] = [
						...links,
						`[[${linktext}]]`,
					];
				} else {
					frontmatter[GRAPH_LINKS_PROPERTY] =
						links.filter(link => !matchesTarget(link));
				}

				changed = true;
			},
		);

		return changed;
	}

	/**
	 * Resolve a managed wikilink to its destination note.
	 * Determine which note a given link in file-pilot-links actually points to.
	 */
	private resolveManagedLink(
		source: TFile,
		link: string,
	): TFile | null {
		const match = /^\[\[([^\]\r\n]+)\]\]$/.exec(link);
		const content = match?.[1];

		if (!content) {
			return null;
		}

		const linktext = content.split('|', 1)[0]?.trim();

		if (!linktext) {
			return null;
		}

		const { path } = parseLinktext(linktext);

		if (!path) {
			return null;
		}

		return this.app.metadataCache.getFirstLinkpathDest(
			path,
			source.path,
		);
	}

}
