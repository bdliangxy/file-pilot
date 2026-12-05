import {
	mkdir,
	readFile,
	writeFile,
	readdir,
	rename,
	unlink,
	rm,
} from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { FilePilotError } from '../error';
import {
	DEFAULT_GRAPH_NAME,
	isDefaultGraphName,
	isGraphSnapshot,
	type GraphSnapshot,
} from './file-graph-data';

export class FileGraphStorage {
	constructor(
		private readonly directory: string,
	) { }

	async saveGraph(
		name: string,
		snapshot: GraphSnapshot,
	): Promise<void> {
		this.assertCustomGraphName(name);
		await this.writeGraph(name, snapshot);
	}

	/**
	 * Save or replace the system-managed location graph.
	 */
	async saveDefaultGraph(snapshot: GraphSnapshot): Promise<void> {
		await this.writeGraph(DEFAULT_GRAPH_NAME, snapshot);
	}

	private async writeGraph(
		name: string,
		snapshot: GraphSnapshot,
	): Promise<void> {
		const filePath = this.getGraphPath(name);

		if (!isGraphSnapshot(snapshot)) {
			throw new FilePilotError(
				'FILE_GRAPH_SNAPSHOT_INVALID',
				'Invalid graph snapshot',
			);
		}

		await mkdir(this.directory, {
			recursive: true,
		});

		const temporaryPath = join(
			this.directory,
			`${randomUUID()}.tmp`,
		);

		try {
			await writeFile(
				temporaryPath,
				JSON.stringify(snapshot),
				{
					encoding: 'utf8',
					flag: 'wx',
				},
			);

			await rename(
				temporaryPath,
				filePath,
			);
		} catch (error) {
			try {
				await rm(temporaryPath, {
					force: true,
				});
			} catch (cleanupError) {
				console.warn(
					'Failed to remove temporary graph file:',
					cleanupError,
				);
			}

			throw error;
		}
	}

	async loadGraph(
		name: string,
	): Promise<GraphSnapshot> {
		const filePath = this.getGraphPath(name);

		const content = await readFile(
			filePath,
			'utf8',
		);

		let snapshot: unknown;

		try {
			snapshot = JSON.parse(content);
		} catch {
			throw new FilePilotError(
				'FILE_GRAPH_SNAPSHOT_INVALID',
				`Invalid graph JSON: ${name}`,
			);
		}

		if (!isGraphSnapshot(snapshot)) {
			throw new FilePilotError(
				'FILE_GRAPH_SNAPSHOT_INVALID',
				`Invalid graph snapshot: ${name}`,
			);
		}

		return snapshot;
	}

	async listGraphs(): Promise<string[]> {
		try {
			const entries = await readdir(
				this.directory,
				{ withFileTypes: true },
			);

			return entries
				.filter(entry =>
					entry.isFile() &&
					entry.name.endsWith('.json'),
				)
				.map(entry => entry.name.slice(0, -5))
				.filter(name => this.isValidGraphName(name))
				.sort((a, b) => a.localeCompare(b));
		} catch (error) {
			if (this.isNotFound(error)) {
				return [];
			}

			throw error;
		}
	}

	async assertGraphNameAvailable(
		name: string,
		excludedName?: string,
	): Promise<void> {
		this.assertCustomGraphName(name);
		this.getGraphPath(name);

		const names = await this.listGraphs();

		const exists = names.some(existingName =>
			existingName !== excludedName &&
			existingName.toLowerCase() === name.toLowerCase(),
		);

		if (exists) {
			throw new FilePilotError(
				'FILE_GRAPH_NAME_EXISTS',
				`Graph already exists: ${name}`,
			);
		}
	}

	async deleteGraph(
		name: string,
	): Promise<boolean> {
		this.assertCustomGraphName(name);
		const filePath = this.getGraphPath(name);

		try {
			await unlink(filePath);
			return true;
		} catch (error) {
			if (this.isNotFound(error)) {
				return false;
			}

			throw error;
		}
	}

	async renameGraph(
		oldName: string,
		newName: string,
	): Promise<void> {
		this.assertCustomGraphName(oldName);
		this.assertCustomGraphName(newName);
		const oldPath = this.getGraphPath(oldName);
		const newPath = this.getGraphPath(newName);

		await this.assertGraphNameAvailable(
			newName,
			oldName,
		);

		await rename(oldPath, newPath);
	}

	private assertCustomGraphName(name: string): void {
		if (isDefaultGraphName(name)) {
			throw new FilePilotError(
				'FILE_GRAPH_DEFAULT_PROTECTED',
				`Default graph is protected: ${name}`,
			);
		}
	}

	private getGraphPath(name: string): string {
		if (!this.isValidGraphName(name)) {
			throw new FilePilotError(
				'FILE_GRAPH_NAME_INVALID',
				`Invalid graph name: ${name}`,
			);
		}

		return join(
			this.directory,
			`${name}.json`,
		);
	}

	isValidGraphName(name: string): boolean {
		const hasControlCharacters = Array.from(name).some(
			char => {
				const code = char.charCodeAt(0);
				return code < 32 || code === 127;
			},
		);

		const hasInvalidCharacters =
			/[\\/:*?"<>|]/.test(name);

		const isReservedName =
			/^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(\.|$)/i.test(
				name,
			);

		return (
			name.length > 0 &&
			name === name.trim() &&
			!name.endsWith('.') &&
			!hasControlCharacters &&
			!hasInvalidCharacters &&
			!isReservedName
		);
	}

	private isNotFound(error: unknown): boolean {
		return (
			error instanceof Error &&
			'code' in error &&
			error.code === 'ENOENT'
		);
	}
}
