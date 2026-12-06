export function makePluginData({
	rootPath = '',
	ignorePatterns = [],
	watchEnabled = true,
	hideShadowNotesFlag = true,
	projectName = '',
	previousProjectName = null,
	fileRecords = [], 
	version = 1,
	activeGraphName = null,
	graphDirty = false,
} = {}) {
	return {
		settingData: {
			fileScope: {
				rootPath,
				ignorePatterns: [...ignorePatterns],
				watchEnabled,
			},
			projectName,
			previousProjectName,
			hideShadowNotesFlag,
		},
		graphData: {
			activeGraphName,
			graphDirty,
		},
		pluginData: {
			version,
			fileRecords: structuredClone(fileRecords),
		},
	};
}
