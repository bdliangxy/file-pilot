export type GraphProgress =
	| {
		stage: 'resolve' | 'commit-state' | 'recover-state';
	}
	| {
		stage: 'plan' | 'write' | 'rollback';
		completed: number;
		total: number;
	};

export type GraphProgressCallback = (progress: GraphProgress) => void;

/** Notify a synchronous progress observer without interrupting graph operations. */
export function reportGraphProgress(
	callback: GraphProgressCallback | undefined,
	progress: GraphProgress,
): void {
	try {
		callback?.(progress);
	} catch (error) {
		console.warn('Failed to report graph progress:', error);
	}
}
