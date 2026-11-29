export type FilePilotErrorCode =
	| 'SYNC_IN_PROGRESS'
	| 'FILE_GRAPH_OPERATION_IN_PROGRESS'
	| 'SCAN_ROOT_NOT_CONFIGURED'
	| 'SCAN_ROOT_LOCKED'
	| 'SCAN_ROOT_INVALID'
	| 'SCAN_ROOT_NOT_FOUND'
	| 'DATA_LOST'
	| 'CLEAR_IN_PROGRESS'
	| 'SHADOW_NOTE_NOT_FOUND'
	| 'FILE_OPEN_FAILED'
	| 'SOURCE_FILE_NOT_FOUND'
	| "FILE_REFERENCE_NOT_FOUND"
	| 'PORTAL_NOTE_PATH_OCCUPIED'
	| 'PORTAL_NOTE_NOT_FOUND'
	| 'PORTAL_NOTE_MULTIPLE_TREE_BLOCKS'
	| 'FILE_GRAPH_RECORD_MISSING'
	| 'FILE_GRAPH_FRONTMATTER_INVALID'
	| 'FILE_GRAPH_SELF_LINK'
	| 'FILE_GRAPH_NOTE_NOT_FOUND'
	| 'FILE_GRAPH_INVALID_NOTE_TYPE'
	| 'FILE_GRAPH_NAME_INVALID'//Invalid graph filename
	| 'FILE_GRAPH_NAME_EXISTS'
	| 'FILE_GRAPH_SNAPSHOT_INVALID';//Invalid graph data format

export class FilePilotError extends Error {
	constructor(
		public readonly code: FilePilotErrorCode,
		message: string = code,
	) {
		super(message);
		this.name = 'FilePilotError';
	}
}
