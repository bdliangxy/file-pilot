import type { FileRecord } from "../core/file-interface"

export interface GraphState {
	activeGraphName: string | null;
	graphDirty: boolean;
}

export interface PluginData extends GraphState {
	version: number; // Schema version of data.json for compatibility with future upgrades.
	fileRecords: FileRecord[];
}

export const DEFAULT_PLUGIN_DATA: PluginData = {
	version: 1,
	fileRecords: [],
	activeGraphName: null,
	graphDirty: false,
};

