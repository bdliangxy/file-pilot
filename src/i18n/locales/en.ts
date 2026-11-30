const pluginName = 'File Pilot'
const syncButtonName = 'One-way scan'
export const en = {
	// basic words
	pluginTitle: pluginName,
	pluginLoaded: `${pluginName} loaded`,
	filePilotRibbonTooltip: `Open ${pluginName} management panel`,
	restorDefault: `Restore defaults`,
	clear: `Clear`,
	import: `Import`,
	export: `Export`,

	// words in setting view
	scanRootName: `project directory`,
	scanRootDesc: `The local folder managed by ${pluginName}.`,
	scanRootPlaceholder: `Enter the absolute path of the folder,press Enter to save.`,
	scanRootBrowse: `Browse`,
	scanRootSave: `Save`,
	scanRootSelect: `Select scan directory`,
	settingsSave: `Save settings`,
	settingsSaved: `Settings saved`,
	settingsPartiallySaved: `Some settings were saved`,
	settingsSaveFailed: `Failed to save settings`,
	settingsInvalid: `Invalid settings`,
	ignorePatternsInvalid: `Invalid ignore pattern`,
	settingsUnchanged: `No settings were changed`,
	ignorePatternsName: `Ignore patterns`,
	ignorePatternsDesc: `Skip matching files and folders during scanning. Please refer to .gitignore syntax or switch modes and select manually.`,
	ignoreImportDialogTitle: `Import ignore rules`,
	ignoreExportDialogTitle: `Export ignore rules`,
	ignoreImportedDraft: `Rules imported. Save settings to apply them.`,
	ignoreImportFailed: `Failed to import ignore rules`,
	ignoreExported: `Ignore rules exported`,
	ignoreExportFailed: `Failed to export ignore rules`,
	ignoreViewAll: 'All ignore rules',
	ignoreViewDirectories: 'Ignore folders',
	ignoreViewFilenames: 'Ignore filenames',
	ignoreViewExtensions: 'Ignore extensions',
	ignoreDirectoriesDesc: 'View ignored folder rules.',
	ignoreFilenamesDesc: 'View rules matching specific filenames.',
	ignoreExtensionsDesc: 'View rules matching file extensions.',
	ignoreCategoryPlaceholder: 'There is no matching content currently.',
	ignoreRemoveRule: 'Remove ignore rule',
	ignoreRootRequired: 'Add and save the project directory before adding ignore rules.',
	ignoreSelectFolders: 'Select folders to ignore',
	ignoreSelectFiles: 'Select files to ignore',
	ignoreOutsideRoot: 'Only files and folders inside the project directory can be selected.',
	ignoreSelectionFailed: 'Failed to select files or folders.',
	ignoreExtensionInput: 'Enter an extension to ignore',
	ignoreExtensionInvalid:
		'Extensions must contain only letters, numbers, underscores, hyphens, and dots between segments.',
	ignoreExtensionDuplicate:
		'This extension already exists in the ignore rules.',
	projectNameName: 'Project name',
	projectNameDesc: 'Set the project name. Leave blank to use the default.',
	projectNamePlaceholder: 'Enter a project name (optional)',
	projectNameInvalid:
		'Project name must be at most 30 characters, contain no control characters or \\ / : * ? " < > |, and not end with a period',
	// responses after selecting directory
	scanRootSaved: `Scan directory saved`,
	scanRootInvalid: `Enter a valid absolute directory path`,
	scanRootNotFound: `The directory does not exist or is not accessible`,
	scanRootLocked:
		'Cannot change the project directory while managed records exist',
	scanRootSaveFailed: `Failed to save the directory`,
	scanRootBrowseFailed: `Folder picker is unavailable. Enter the path manually.`,
	// file pilot view
	sync: `${syncButtonName}`,
	scanRootNotConfigured: `Please add a folder in the plugin settings page first`,
	scanCompleted:
		'Imported {fileCount} files and {folderCount} folders',
	noNewImportedEntries:
		'No new files or folders imported',
	SameNameFile: `The Shadow Note for file {fileName} has a naming conflict. ${pluginName} has appended a file ID to the end. It is strongly recommended that you manually rename the file.`,
	scanFailed: `Scan failed`,
	scanning: `scanning folder`,
	pluginOperationInProgress: `${pluginName} is executing another operation. Please try again later.`,
	managedEntryCount:
		'Managed: {fileCount} files, {folderCount} folders',
	emptyFileList:
		'No managed files or folders yet in project directory',
	fileStatusAvailable: 'Normal',
	fileStatusMissing: 'Missing',
	fileStatusIgnored: 'Ignored',
	hideShadowNotesName: 'Hide Shadow Notes',
	hideShadowNotesDesc:
		'Hide the ShadowNotes folder in the native file explorer without affecting the notes themselves.',
	clearAllData: 'Clear Data',
	clearAllDataSuccess: `Data cleared successfully`,
	clearAllDataFailed: 'Failed to clear data',
	clearInProgress: `Data clearing in progress`,
	fileSearchPlaceholder: 'Search files or paths...',
	filterStatusAll: 'All statuses',
	filterStatusLabel: 'Filter by status',
	noMatchingFiles: 'No matching files or folders',
	// File action feedback
	sourceFileNotFound: 'File or folder not found',
	shadowNoteNotFound: 'Shadow Note not found',
	sourceFileOpenFailed: 'Failed to open file',
	folderOpenFailed: 'Failed to open folder',
	shadowNoteOpenFailed: 'Failed to open Shadow Note',
	fileActionFailed: 'File operation failed',
	//about file summary
	fileSummaryPlaceholder: 'Add file summary...',
	fileSummaryEdit: 'Edit file summary',
	// File reference rendering
	fileReferenceNotFound: 'This file is not recorded',
	fileReferenceNotFoundHint: 'No managed file matches this reference.',
	fileReferenceCursorMoved: 'The file reference insertion position changed. Please try again',
	insertFileReferenceCommand: 'File reference',
	updatePortalNoteTreeCommand: 'Update directory tree',
	portalNoteUpdated: 'Directory tree updated',
	portalNoteUnchanged: 'Directory tree is already up to date',
	portalNoteUpdateFailed: 'Failed to update directory tree',
	portalNotePathOccupied:
		'Cannot create Portal Note: the target path is occupied by a folder.',
	portalNoteProjectNameChangeFailed:
		'Project name saved, but failed to rename or create Portal Note.',
	portalNoteNotFound:
		`Portal Note does not exist. Please click ${syncButtonName} first.`,
	portalNoteCreated: 'Portal Note created',
	portalNoteMultipleTreeBlocks:
		'Multiple file-pilot-tree code blocks were found in the Directory Tree section. Keep only one and try again.',

	// File graph feedback
	fileGraphUpdated: 'File graph updated',
	fileGraphUnchanged: 'File graph is already up to date',
	fileGraphUpdateFailed: 'Failed to update file graph',
	fileGraphRecordMissing:
		'File graph node is missing its FileRecord',
	fileGraphFrontmatterInvalid:
		'Invalid note properties',
	fileGraphShadowNoteNotFound:
		'Shadow Note not found',
	fileGraphPortalNoteNotFound:
		`Portal Note not found. Please click ${syncButtonName} first.`,
	fileGraphPortalNotePathOccupied:
		'Portal Note path is occupied',
	graphOpenSource: 'Open source file',
	graphOpenContainingFolder: 'Open containing folder',
	fileGraphSelfLink: 'A node cannot link to itself',
	fileGraphNoteNotFound: 'A connected note no longer exists',
	fileGraphInvalidNoteType: 'file-pilot-links must connect Markdown notes',
	// Graph relation editor
	graphEditRelations: 'Edit graph relations',
	graphCurrentNode: 'Current node',
	graphIncomingLinks: 'Incoming links',
	graphOutgoingLinks: 'Outgoing links',
	graphAddConnection: 'Add',
	graphRemoveConnection: 'Remove connection',
	graphNoConnections: 'No connections',
	graphSelectNote: 'Search reference nodes...',
	graphOrdinaryLinkTooltip:
		'The reference may be in the note body. Please edit it in the note manually.',
	// Graph management
	graphUnsaved: 'Unsaved graph',
	graphCurrentGraph: 'Current graph: {name}',
	graphSave: 'Save',
	graphNew: 'New',
	graphRename: 'Rename',
	graphDelete: 'Delete',
	graphCancel: 'Cancel',
	graphName: 'Graph name',
	graphSaveMode: 'Save mode',
	graphOverwrite: 'Overwrite {name}',
	graphSaveAs: 'Save as a new graph',
	graphSavedGraphs: 'Saved graphs',
	graphNoSavedGraphs: 'No saved graphs',
	graphLoading: 'Loading graphs...',
	graphProcessing: 'Processing...',
	graphComingLater: 'Not available yet',
	graphDeleteConfirm:
		'Delete "{name}"? Current graph relations will not be affected.',
	graphSaved: 'Graph "{name}" saved',
	graphRenamed:
		'Graph "{oldName}" renamed to "{newName}"',
	graphDeleted: 'Graph "{name}" deleted',
	graphMissing: 'Graph "{name}" does not exist',
	graphNameInvalid: 'Invalid graph name',
	graphNameExists: 'A graph with this name already exists',
	graphOperationFailed: 'Graph operation failed: {error}',
	graphStateUpdateFailed:
		'{message}, but failed to update the active graph name.',
	graphActionAlreadyOpen:
		'Another graph action dialog is already open.',
	graphActiveNameChanged:
		'The active graph has changed. Close this dialog and reopen it before overwriting.',
} as const;
