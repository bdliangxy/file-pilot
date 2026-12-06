import { DEFAULT_SETTINGS, type SettingData, MAX_PROJECT_NAME_LENGTH } from './setting-data';
import { DEFAULT_PLUGIN_DATA, type PluginData } from './plugin-data';
import { DEFAULT_GRAPH_DATA, type GraphState } from './file-graph-data';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { FileScope, FileRecord } from '../core/file-interface';
import { FilePilotError } from '../error';
import ignore from 'ignore';
// Represents the complete structure stored in Obsidian's data.json.
interface Data {
	settingData: SettingData;
	graphData: GraphState;
	pluginData: PluginData;
}

const DEFAULT_DATA: Data = {
	settingData: DEFAULT_SETTINGS,
	graphData: DEFAULT_GRAPH_DATA,
	pluginData: DEFAULT_PLUGIN_DATA,
};

export interface DataAdapter {
	loadData(): Promise<unknown>;
	saveData(data: Data): Promise<void>;
}

export interface SettingsChanges {
	rootPath?: string;
	projectName?: string;
	ignorePatterns?: string[];
	hideShadowNotesFlag?: boolean;
}

export interface SettingsUpdateResult {
	updated: (keyof SettingsChanges)[];
	errors: Partial<Record<keyof SettingsChanges, Error>>;
}

export type PluginOperation =
	| 'sync'
	| 'clear'
	| 'settings'
	| 'portal'
	| 'save'
	| 'switch'
	| 'rename'
	| 'delete'
	| 'create'
	| 'edit';

export class PluginStateService {
	private data: Data | null = null;
	private currentOperation: PluginOperation | null = null;
	private mutationQueue: Promise<void> = Promise.resolve();
	constructor(private readonly dataAdapter: DataAdapter) { }
	get activeOperation(): PluginOperation | null {
		return this.currentOperation;
	}

	get isOperationInProgress(): boolean {
		return this.currentOperation !== null;
	}

	get isClearingData(): boolean {
		return this.currentOperation === 'clear';
	}

	// Acquire the operation lock before the first await and release it on completion.
	async runExclusive<T>(
		operation: PluginOperation,
		action: () => Promise<T>,
	): Promise<T> {
		if (this.currentOperation !== null) {
			throw new FilePilotError(
				this.isClearingData
					? 'CLEAR_IN_PROGRESS'
					: 'PLUGIN_OPERATION_IN_PROGRESS',
				`Cannot execute ${operation} while ${this.currentOperation} is in progress`,
			);
		}

		this.currentOperation = operation;

		try {
			return await action();
		} finally {
			this.currentOperation = null;
		}
	}
	// Responsible for serializing data modifications;
	// new tasks are always queued after the previous task.
	private enqueueMutation<T>(
		operation: () => Promise<T>,
	): Promise<T> {
		const task = this.mutationQueue.then(operation);

		this.mutationQueue = task.then(
			() => undefined,
			() => undefined,
		);

		return task;
	}
	// Responsible for admission control of regular modifications.
	// As long as clearing is in progress, reject any new regular data modifications.
	// This check is executed synchronously before the task enters the queue, so it does not need to wait for the previous task to finish.
	private enqueueRegularMutation<T>(
		operation: () => Promise<T>,
	): Promise<T> {
		if (this.isClearingData) {
			return Promise.reject(
				new FilePilotError(
					'CLEAR_IN_PROGRESS',
					'Cannot modify data while clearing',
				),
			);
		}

		return this.enqueueMutation(operation);
	}
	// Once clearing starts, new tasks are first blocked from entering,
	// and then it waits for all already-accepted tasks to finish.
	// Therefore, there is no situation where notes are being deleted during clearing
	// while earlier settings modifications are still being asynchronously written to `data.json`.
	async waitForPendingMutations(): Promise<void> {
		await this.mutationQueue;
	}
	// If the data meets the requirements after running load(),
	// return the loaded data; otherwise, load the default value.
	async load(): Promise<void> {
		const storedData = await this.dataAdapter.loadData();
		if (isData(storedData)) {
			const stored = structuredClone(storedData);
			const rawGraph = stored.graphData;
			// Missing graph state must not reset file records or authorize graph replacement.
			let graphData: GraphState = { activeGraphName: null, graphDirty: true };

			if (typeof rawGraph === 'object' && rawGraph !== null && !Array.isArray(rawGraph)) {
				const activeGraphName =
					'activeGraphName' in rawGraph &&
					typeof rawGraph.activeGraphName === 'string' &&
					rawGraph.activeGraphName.trim() !== ''
						? rawGraph.activeGraphName
						: null;
				const graphDirty =
					'graphDirty' in rawGraph && typeof rawGraph.graphDirty === 'boolean'
						? rawGraph.graphDirty
						: activeGraphName !== null || !('activeGraphName' in rawGraph);

				graphData = { activeGraphName, graphDirty };
			}

			this.data = {
				settingData: stored.settingData,
				graphData,
				pluginData: {
					version: stored.pluginData.version,
					fileRecords: stored.pluginData.fileRecords,
				},
			};
			return;
		}

		const defaultData = structuredClone(DEFAULT_DATA);
		await this.save(defaultData);
	}
	getFileScope(): FileScope {
		return structuredClone(this.getData().settingData.fileScope);
	}
	getFileRecords(): FileRecord[] {
		return structuredClone(
			this.getData().pluginData.fileRecords
		);
	}

	getFileRecordIndex(): Map<string, FileRecord> {
		return new Map(
			this.getFileRecords().map(record => [record.id, record]),
		);
	}

	getActiveGraphName(): string | null {
		return this.getData().graphData.activeGraphName;
	}

	getGraphState(): GraphState {
		return { ...this.getData().graphData };
	}

	async setGraphState(name: string | null, dirty: boolean): Promise<void> {
		return this.enqueueRegularMutation(async () => {
			const currentData = this.getData();

			if (
				currentData.graphData.activeGraphName === name &&
				currentData.graphData.graphDirty === dirty
			) {
				return;
			}

			const nextData = structuredClone(currentData);

			nextData.graphData = { activeGraphName: name, graphDirty: dirty };

			await this.save(nextData);
		});
	}

	async markGraphDirty(): Promise<void> {
		return this.enqueueRegularMutation(async () => {
			const currentData = this.getData();
			if (currentData.graphData.graphDirty) {
				return;
			}

			const nextData = structuredClone(currentData);
			nextData.graphData.graphDirty = true;

			await this.save(nextData);
		});
	}

	getRootPath(): string {
		return this.getData().settingData.fileScope.rootPath;
	}
	getProjectName(): string {
		return this.getData().settingData.projectName;
	}
	getPreviousProjectName(): string | null {
		return this.getData().settingData.previousProjectName;
	}
	getHideShadowNotesFlag(): boolean {
		return this.getData().settingData.hideShadowNotesFlag;
	}

	getIgnorePatterns(): string[] {
		return structuredClone(
			this.getData().settingData.fileScope.ignorePatterns,
		);
	}
	getFileRecordCount(): number {
		return this.getData().pluginData.fileRecords.length;
	}
	async clearPreviousProjectName(): Promise<void> {
		return this.enqueueRegularMutation(async () => {
			const currentData = this.getData();

			if (currentData.settingData.previousProjectName === null) {
				return;
			}

			const nextData = structuredClone(currentData);

			nextData.settingData.previousProjectName = null;

			await this.save(nextData);
		});
	}
	async addFileRecords(records: FileRecord[]): Promise<void> {
		if (records.length === 0) {
			return;
		}

		return this.enqueueRegularMutation(async () => {
			const nextData = structuredClone(this.getData());

			const fileRecords = nextData.pluginData.fileRecords;

			const existingIds = new Set(
				fileRecords.map(record => record.id),
			);

			const existingPaths = new Set(
				fileRecords.map(record => record.path),
			);

			for (const record of records) {

				if (!isValidFileId(record.id)) {
					throw new Error('Invalid FileRecord ID');
				}
				if (existingIds.has(record.id)) {
					throw new Error('Duplicate FileRecord ID');
				}

				if (existingPaths.has(record.path)) {
					throw new Error('Duplicate FileRecord path');
				}

				existingIds.add(record.id);
				existingPaths.add(record.path);
			}

			fileRecords.push(...structuredClone(records));

			await this.save(nextData);
		});
	}
	async removeFileRecord(id: string): Promise<void> {
		return this.enqueueRegularMutation(async () => {
			const nextData = structuredClone(this.getData());

			const records = nextData.pluginData.fileRecords;

			const index = records.findIndex(
				record => record.id === id,
			);

			if (index === -1) {
				return;
			}

			records.splice(index, 1);

			await this.save(nextData);
		});
	}

	private async validateRootPath(
		rootPath: string,
		currentData: Data,
	): Promise<void> {
		// Prevent changing the scan root after importing files.
		if (currentData.pluginData.fileRecords.length > 0) {
			throw new FilePilotError(
				'SCAN_ROOT_LOCKED',
				'Scan root cannot be changed after files have been imported',
			);
		}
		// Validate the root path.
		if (rootPath !== '' && !isAbsolute(rootPath)) {
			throw new FilePilotError(
				'SCAN_ROOT_INVALID',
				'Scan root must be an absolute path',
			);
		}

		if (rootPath !== '') {
			let isDirectory: boolean;

			try {
				const info = await stat(rootPath);
				isDirectory = info.isDirectory();
			} catch {
				throw new FilePilotError(
					'SCAN_ROOT_NOT_FOUND',
					'Scan root directory does not exist or is inaccessible',
				);
			}

			if (!isDirectory) {
				throw new FilePilotError(
					'SCAN_ROOT_NOT_FOUND',
					'Scan root path is not a directory',
				);
			}
		}
	}

	async updateSettings(
		changes: SettingsChanges,
	): Promise<SettingsUpdateResult> {
		return this.enqueueRegularMutation(async () => {
			const currentData = this.getData();
			const nextData = structuredClone(currentData);

			const result: SettingsUpdateResult = {
				updated: [],
				errors: {},
			};
			// validate and handle rootpath scanning
			if (changes.rootPath !== undefined) {
				const newPath = changes.rootPath.trim();

				if (newPath !== currentData.settingData.fileScope.rootPath) {
					try {
						await this.validateRootPath(
							newPath,
							currentData,
						);

						nextData.settingData.fileScope.rootPath = newPath;
						result.updated.push('rootPath');
					} catch (error) {
						if (!(error instanceof FilePilotError)) {
							throw error;
						}

						result.errors.rootPath = error;
					}
				}
			}
			// Validate and update the project name.
			if (changes.projectName !== undefined) {
				const newName = changes.projectName.trim();

				const hasControlCharacters = Array.from(newName).some(
					(char) => {
						const code = char.codePointAt(0)!;
						return code < 32 || code === 127;
					},
				);

				const hasInvalidFileNameCharacters =
					/[\\/:*?"<>|]/.test(newName);

				const hasTrailingDot = newName.endsWith('.');

				if (
					Array.from(newName).length > MAX_PROJECT_NAME_LENGTH ||
					hasControlCharacters ||
					hasInvalidFileNameCharacters ||
					hasTrailingDot
				) {
					result.errors.projectName =
						new Error('Invalid project name');
				} else if (
					newName !== currentData.settingData.projectName
				) {
					// Preserve the first project name until Portal Note name handling completes.
					if (currentData.settingData.previousProjectName === null) {
						nextData.settingData.previousProjectName =
							currentData.settingData.projectName;
					}

					nextData.settingData.projectName = newName;
					result.updated.push('projectName');
				}
			}
			// validate and handle Ignore rule
			if (changes.ignorePatterns !== undefined) {
				// Remove empty lines, but preserve other pattern characters.
				const nextPatterns = changes.ignorePatterns.filter(
					(pattern) => pattern.trim().length > 0,
				);

				try {
					// Validate with the same parser used by FileScanner.
					ignore().add(nextPatterns);


					const previous =
						currentData.settingData.fileScope.ignorePatterns;

					const unchanged =
						previous.length === nextPatterns.length
						&& previous.every(
							(pattern, index) => pattern === nextPatterns[index],
						);

					if (!unchanged) {
						nextData.settingData.fileScope.ignorePatterns = nextPatterns;
						result.updated.push('ignorePatterns');
					}
				} catch (error) {
					result.errors.ignorePatterns =
						error instanceof Error
							? error
							: new Error(String(error));
				}
			}

			// Update ShadowNotes visibility preference.
			if (changes.hideShadowNotesFlag !== undefined) {
				const hidden = changes.hideShadowNotesFlag;

				if (
					hidden !==
					currentData.settingData.hideShadowNotesFlag
				) {
					nextData.settingData.hideShadowNotesFlag = hidden;
					result.updated.push('hideShadowNotesFlag');
				}
			}

			if (result.updated.length === 0) {
				return result;
			}

			await this.save(nextData);

			return result;
		});
	}


	private async save(data: Data): Promise<void> {
		const orderedData: Data = {
			settingData: data.settingData,
			graphData: data.graphData,
			pluginData: data.pluginData,
		};
		await this.dataAdapter.saveData(orderedData);
		this.data = orderedData;
	}

	private getData(): Data {
		if (this.data === null) {
			throw new FilePilotError('DATA_LOST', 'Plugin data has lost');
		}

		return this.data;
	}

	async resetAllData(): Promise<void> {
		if (!this.isClearingData) {
			throw new Error(
				'Data reset requires an active clearing operation',
			);
		}

		return this.enqueueMutation(async () => {
			const defaultData = structuredClone(DEFAULT_DATA);

			await this.save(defaultData);
		});
	}
}

export function isValidFileId(id: unknown): id is string {
	return (
		typeof id === 'string' &&
		id.length === 12 &&
		/^[A-Za-z0-9_-]{12}$/.test(id)
	);
}

// Check whether the local data is valid
function isData(value: unknown): value is Omit<Data, 'graphData'> & { graphData?: unknown } {
	if (value === null || value === undefined) {
		return false;
	}

	if (typeof value !== 'object') {
		console.warn('[File Pilot] Invalid data.json: expected an object.');
		return false;
	}

	if (!('settingData' in value)) {
		console.warn('[File Pilot] Invalid data.json: missing settingData.');
		return false;
	}

	if (!('pluginData' in value)) {
		console.warn('[File Pilot] Invalid data.json: missing pluginData.');
		return false;
	}

	const pluginData = value.pluginData;

	if (typeof pluginData !== 'object' || pluginData === null) {
		console.warn('[File Pilot] Invalid data.json: pluginData must be an object.');
		return false;
	}

	if (!('version' in pluginData)) {
		console.warn('[File Pilot] Invalid data.json: missing pluginData.version.');
		return false;
	}

	if (pluginData.version !== DEFAULT_PLUGIN_DATA.version) {
		console.warn(
			`[File Pilot] Invalid data.json: expected version ${DEFAULT_PLUGIN_DATA.version}, received:`,
			pluginData.version,
		);
		return false;
	}

	if (
		!('fileRecords' in pluginData) ||
		!Array.isArray(pluginData.fileRecords)
	) {
		console.warn('[File Pilot] Invalid data.json: pluginData.fileRecords must be an array.');
		return false;
	}

	// Validate FileRecord IDs and reject duplicates.
	const ids = new Set<string>();

	for (const [index, record] of (pluginData.fileRecords as unknown[]).entries()) {
		if (typeof record !== 'object' || record === null) {
			console.warn(`[File Pilot] Invalid data.json: fileRecords[${index}] must be an object.`);
			return false;
		}

		if (!('id' in record)) {
			console.warn(`[File Pilot] Invalid data.json: missing fileRecords[${index}].id.`);
			return false;
		}

		if (!isValidFileId(record.id)) {
			console.warn(`[File Pilot] Invalid data.json: fileRecords[${index}].id must be a 12-character Base64URL string.`);
			return false;
		}

		if (ids.has(record.id)) {
			console.warn(`[File Pilot] Invalid data.json: duplicate FileRecord ID "${record.id}" at fileRecords[${index}].`);
			return false;
		}

		ids.add(record.id);
	}

	return true;
}


