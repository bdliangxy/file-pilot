# File Pilot — C3 Component Diagram

The following views show direct component dependencies within the same plugin.

## File Management and Settings

```mermaid
flowchart TD
    View["FilePilotView"] -->|"Display data and request sync"| Main["FilePilotPlugin"]
    Settings["FilePilotSettingTab"] -->|"Save settings under operation lock"| State["PluginStateService"]
    Settings -->|"Clear plugin data"| Main
    Settings -->|"Edit rules"| IgnoreSection["IgnoreRulesSettingSection"]
    IgnoreSection -->|"Read rules"| State

    Main -->|"Read and save data; coordinate operations"| State
    Main -->|"Run sync"| Sync["FileSyncService"]
    Main -->|"Execute file actions"| Action["FileActionService"]
    Sync -->|"Scan"| Scanner["FileScanner"]
    Sync -->|"Import"| Import["file-import"]
    Import -->|"Create notes"| Shadow["ShadowNoteService"]
```

## Shadow Notes and Portal Note

```mermaid
flowchart TD
    Main["FilePilotPlugin"] -->|"Subscribe to Summary changes"| Watcher["ShadowNoteWatcher"]
    Main -->|"Manage Portal Note and annotations"| Portal["PortalNoteService"]
    Main -->|"Read summaries and clear notes"| Shadow["ShadowNoteService"]
    View["FilePilotView"] -->|"Watch Summary changes"| Watcher
    View -->|"Read and edit summaries"| Shadow
    Settings["FilePilotSettingTab"] -->|"Handle project name changes"| Portal

    Watcher -->|"Read and remove records"| State["PluginStateService"]
    Portal -->|"Read records and settings"| State
    Portal -->|"Format references"| Reference["FileReferenceService"]
    Portal -->|"Read summaries"| Shadow
    Portal -->|"Build and render tree"| PortalTree["PortalTreeUtils"]
    Portal -->|"Update Markdown"| ShadowUtils["ShadowNoteUtils"]
    Shadow -->|"Extract and update Summary"| ShadowUtils
    ShadowUtils -->|"Format tree annotations"| PortalTree
```

## File Graph

PluginStateService provides FileRecord identity lookup. FileGraphService shares scope-aware node identity collection between graph capture and snapshot resolution. Snapshot resolution identifies missing and conflicting nodes, separates restorable and skipped directed relationships, and reports unmatched notes and scope counts without modifying the Vault or graph state. FileGraphService also builds a read-only GraphUpdatePlan from restorable relationships. The plan uses an independent coverage scope, compares resolved destination sets, and records previous and desired managed links for changed notes, including obsolete links on conflicting or unmatched notes. Full Vault coverage replaces all managed links, while location coverage preserves out-of-scope and unresolved links. Graph capture and update planning share managed-link reading and validation. FileGraphService executes update plans sequentially, changes only the managed-link property, and restores attempted updates in reverse order on write failure. Rollback restores the original property value or absence, continues after individual restoration failures, and returns their note paths and errors. Execution and rollback do not manage graph state or acquire the operation lock; the calling operation owns these responsibilities. FileGraphWorkflowService provides a unified snapshot application interface that coordinates resolution, update planning, execution and state persistence. It persists the dirty flag before non-empty writes, commits the target binding after successful execution, and keeps partial or unbound graphs dirty. On write failure it restores the previous state if note rollback succeeded, or unbinds the working graph if rollback is incomplete. If final state persistence fails, it rolls back all planned note updates before recovering the state. Application results retain the resolution, execution counts or original errors, rollback failures and state recovery errors. The caller owns the exclusive operation lock. FileGraphService builds the default location snapshot directly from the supplied Portal tree. FileGraphWorkflowService saves the default snapshot when it changes and applies it through the unified snapshot application interface with location resolution and coverage only when preparation permits. Before replacing the saved baseline of an active or initializing working graph, it persists the dirty flag. If application fails after snapshot replacement, the new saved baseline is retained. Save-only synchronization preserves custom and dirty unbound working graphs. Synchronization feedback distinguishes updates, unchanged snapshots, partial recovery and failures, retaining application details for partial and failed results. Notices provide brief results and recovery warnings; detailed recovery reporting and blocking interaction during graph writes remain pending. FileGraphWorkflowService also owns the shared working graph save operation used by manual saving and synchronization preparation. It validates save targets before and after full graph capture, supports saving as a new custom graph or overwriting the active custom graph, and commits the active binding only after snapshot persistence succeeds. The caller owns the operation lock. If state persistence fails after saving, the snapshot is retained and the original state error is returned separately. Manual saving reports the state failure; synchronization preparation aborts. FileGraphStatusBar delegates saving to the workflow service and retains responsibility for presentation, operation locking, and rename and delete actions.

FileGraphWorkflowService also provides transition preparation for switching and creating graphs. It checks the dirty flag before comparing the saved snapshot with current relationships in the active graph scope; clean unbound graphs are checked for existing relationships across the whole Vault. When changes require a decision, preparation supplies the allowed actions to the decision resolver and rejects disallowed decisions. Overwriting is restricted to the active custom graph; saving as a new graph is not available for inherited creation. Cancellation and proceeding without saving do not change graph relationships, snapshots, or state. Saving delegates to the shared working graph save operation. Preparation returns ready, cancelled, or a failure with the original error and its check, decision, save, or save-state stage. The caller owns the operation lock and handles feedback. Transition preparation does not apply a target snapshot or create a working graph.

FileGraphWorkflowService now coordinates explicit switching through switchGraph. Selecting the active graph is a no-op. The workflow loads and validates the target snapshot before source protection, stops on cancellation or preparation failure, and reloads the target before applying it. Default graph names are canonicalized. Custom targets use full Vault resolution and coverage; the default target uses location resolution with full Vault coverage, unlike location-only automatic synchronization. Switching delegates all note updates, state commits and rollback to unified snapshot application. Successful application is classified as full or partial recovery according to missing and conflicting nodes, not unmatched Vault notes. Source saves completed during preparation are retained if subsequent loading or application fails; successful rollback restores the state immediately preceding application. Switch results preserve the original source name, target name, final working graph state, and the applied snapshot and application details when available. Loading and preparation failures retain their stage and original error, while application failures retain nested execution and recovery details. The caller owns the exclusive operation lock for the entire workflow. The explicit transition coordinator is connected to the per-view graph switching controls.

FileGraphWorkflowService also coordinates creation of unsaved working graphs through createGraph. Both modes reuse transition preparation and the caller-owned exclusive operation lock. Empty creation applies a versioned empty snapshot with full Vault resolution and coverage, clearing only managed links and reusing application rollback and state recovery. Inherited creation preserves the current relationships without applying a snapshot and commits only an unbound dirty state after preparation. Both modes finish with a null active binding and a dirty flag without creating a new saved snapshot; any completed source save is retained. Creation results preserve the source name, mode, final state and preparation or application failure details, with application statistics only for empty creation. FileGraphStatusBar checks the current active binding under the delete operation lock before deleting a snapshot, rejects deletion of the active graph, and leaves graph state unchanged when deleting an inactive snapshot. The toolbar omits the active graph's delete action while retaining the execution-time binding check.

Graph application supports an optional synchronous progress callback. FileGraphWorkflowService reports resolution, final state commit and state recovery stages and forwards the callback to FileGraphService for planning, writing and rollback. Planning counts all successfully checked notes, writing counts successful writes, and rollback counts completed restoration attempts including failures. Empty counted stages report zero of zero. Both explicit switching and empty creation forward application progress; inherited creation reports only state commit. Progress starts after source protection and target loading, is not a completion or cancellation signal, and does not manage the operation lock. FileGraphProgressUtils defines the shared event contract and isolates synchronous observer exceptions through logging so that progress feedback does not interrupt graph operations. Automatic location synchronization does not supply a progress observer. Blocking progress presentation and detailed result presentation remain UI responsibilities.

FileGraphReportUtils provides a pure report conversion function for a snapshot and its corresponding resolution result. It counts conflicting target nodes rather than conflict groups and includes out-of-scope notes in the unmatched Vault note count while excluding matched conflict notes. It indexes skipped directed relationships by both endpoints, resolves saved node identities, and groups affected relationships by missing node or actual conflicting note path. Within a conflict group, shared relationship references are deduplicated without merging opposite directions; relationships may appear in multiple anomaly details, while global counts use the original resolution result. The conversion does not access the Vault, persist data, acquire locks, or modify its inputs. Returned identities reference the original snapshot and are intended for read-only presentation. Operation results remain the source of execution and recovery details; planned or restorable relationships must not be reported as successfully restored when application fails. Report conversion can run after the operation lock is released. The result panel consumes this conversion after the operation lock is released.

FileGraphCreateModal collects the creation mode using a native Obsidian modal and dropdown, with localized descriptions for empty and inherited creation. It defaults to empty creation, explains that the new working graph remains unsaved, and returns the existing GraphCreateMode value or null when cancelled or closed. Each modal instance settles its callback once and clears its content before notifying the caller. Mode selection neither acquires the operation lock nor reads or modifies graph data, snapshots, or note relationships. FileGraphStatusBars executes the selected creation workflow after confirmation; the toolbar creation button requests this mode selection through an injected callback.

FileGraphTransitionModal collects unsaved-change decisions for explicit switching and both creation modes. It renders the supplied GraphTransitionContext.allowedActions in order, excludes cancellation from the dropdown in favor of a separate cancel button, and selects the first remaining action by default. It does not derive permissions from the active graph name. The name field is created only when saving as a new graph is allowed and is visible only for that selection. Discard uses operation-specific text; direct inheritance preserves existing working relationships and displays an informational hint rather than a destructive warning. Only save-as invokes the caller-provided asynchronous name validator with a trimmed name. Pending validation disables the fields and continue button while leaving cancellation available; failures are presented inline and allow retry. Cancellation settles immediately and ignores late validation results. Each instance settles its decision once after closing and clearing content. The modal uses the shared graph error formatter and localized text, does not save snapshots or manage the operation lock, and leaves final validation and business execution to the workflow. The existing synchronization decision modal remains separate. FileGraphStatusBars supplies the production decision callback.

FileGraphProgressModal presents explicit switch and creation progress using a native Obsidian modal and a native HTML progress element. It starts in an indeterminate preparation state and renders the latest GraphProgress event without maintaining a workflow state machine. Planning and writing display completed checks and successful writes respectively; rollback displays completed restoration attempts, including failures. Counted stages with zero total hide the progress element, and uncounted stages remove its value attribute. Existing DOM elements are reused and stage text is updated only when it changes. The modal rejects ordinary close and history-back requests and hides its own close button with scoped CSS. The caller explicitly finishes the single-use modal after the operation or during a presentation handoff; reaching the end of a counted stage does not close it. Finishing clears content and element references, and late progress events are ignored. This component does not acquire locks, execute graph operations, or enforce cross-window input protection. FileGraphStatusBars coordinates progress presentation and workspace-wide protection; actual Obsidian dismissal behavior remains pending runtime verification.

FileGraphInteractionGuard provides single-use, operation-scoped UI interaction protection independently of the exclusive business operation lock. It collects the main workspace window and live windows represented by all workspace leaves, including non-graph views, and also protects a supplied presentation window. It deduplicates windows and registers temporary workspace window-open and window-close listeners. Each protected window owns a fixed overlay and capture-phase input listeners using its own realm's AbortController. The presentation container determines overlay visibility and the sole interactive exception: only events whose composed path includes the connected interactive container are allowed; a non-interactive progress presentation hides the redundant overlay without allowing input. The caller retains protection during modal handoffs and disposes the guard after the workflow settles. Initial installation failures clean up partial and previously installed resources and propagate the original error. Failures while protecting newly opened windows are logged without releasing other windows or interrupting an active workflow; the failed window may remain unprotected. Closing one window releases only its resources and clears its presentation reference when applicable. Disposal unregisters workspace events and removes overlays and input listeners, with independent cleanup error handling. Cleanup failures are logged rather than guaranteeing removal of a resource whose cleanup itself failed. The guard neither owns the business lock nor cancels operations, and does not provide transaction isolation against other plugins, external writes, native OS actions or input paths outside DOM capture. FileGraphStatusBars now owns the guard during explicit transitions; actual Obsidian modal focus and shortcut behavior, IME behavior, and window coverage remain to be verified.

FileGraphResultPanel presents completed switch and creation results as a non-modal, scrollable floating Component in the supplied owner document. Cancelled and unchanged results create no panel. It builds localized report sections once from the returned result and reuses buildGraphResolutionReport for missing nodes, conflicting identities, affected directed relationships, and unmatched Vault counts. Snapshot totals remain available when application preparation fails before resolution; unknown resolution or write statistics are omitted. Successful applications label restorable relationships as restored, while failures only report restorable relationships and resolution-time skips. Empty creation reports clearing and write statistics without target node counts; inherited creation reports preserved relationships without application statistics. Failure sections distinguish workflow and application stages, preserve localized and original error messages, and independently describe rollback failures and state recovery. Final binding and dirty flag reflect the returned completion state, not live state. Native details elements collapse anomaly and failure sections; all content is rendered as text. The same formatted sections supply the full clipboard report regardless of expansion state. Clipboard errors are logged and reported while the panel is present, and late completion after unload does not notify. The panel owns neither an operation lock nor input protection; the caller removes it through the close callback or component unload. It uses scoped fixed-position styles below the interaction guard and performs no Vault reads or business mutations. The panel initially appears in the bottom-right corner and reuses FileGraphUtils.enableModalDragging on its header, including the shared drag indicator, pointer capture and CSS translation. The drag helper uses the handle's owner-window AbortController when available, and the panel aborts its drag controller before removing its DOM on unload. Dragging does not acquire a lock, intercept body text selection, persist coordinates or constrain the movement range. The visible report title is retained without a redundant aria-label tooltip on the panel container. FileGraphStatusBars manages per-window replacement, window-close cleanup and post-lock presentation. Actual Obsidian layout, dragging, tooltip and clipboard behavior remain to be verified.

FileGraphStatusBars coordinates explicit switch and creation requests across all graph views. It reserves the shared graph action modal flag synchronously before awaiting a creation-mode choice, and acquires the existing exclusive operation lock once after the choice is confirmed. Inside the lock it starts FileGraphInteractionGuard and opens FileGraphProgressModal before calling FileGraphWorkflowService. The workflow's decision resolver closes the progress presentation, permits interaction only within FileGraphTransitionModal, validates save-as names through FileGraphStorage, and opens a fresh progress modal before returning a non-cancel decision. The guard remains active across handoffs and during writes, rollback and state recovery. Progress events are forwarded to the current progress presentation without controlling business completion. Modal ownership is obtained from the actual container document after opening; a closed choice window explicitly settles cancellation, whereas closure of the progress window does not cancel business work. UI cleanup precedes lock release on normal completion and failure. Plugin unload removes UI resources and cancels pending choices without forcibly releasing a running business lock; late callbacks are ignored. After the lock and shared modal flag are released, the coordinator refreshes all toolbars and presents structured results with a short Notice and one non-modal FileGraphResultPanel per initiating window, falling back to the main window if necessary. Cancelled and unchanged outcomes preserve existing reports. Report replacement, user close, window close and component unload remove the corresponding child component. Report rendering errors do not rerun or roll back completed business operations. Unexpected workflow rejections are logged and reported without fabricating a structured result. FileGraphStatusBar receives switch and creation request callbacks from FileGraphStatusBars, which bind each request to its graph view's owner window. Clicking the new button or an inactive saved graph name closes the menu and delegates to the coordinator. The current graph name is matched case-insensitively against saved names, displayed using the stored spelling, and disabled in the menu. The default graph can be selected when inactive but cannot be renamed or deleted. Custom graphs retain rename actions; only inactive custom graphs have delete actions. An unbound working graph can select any saved snapshot. The toolbar does not acquire a second transition lock or implement its own transition workflow. Actual Obsidian focus, shortcut, window coverage and presentation behavior still require runtime verification.

```mermaid
flowchart TD
    Main["FilePilotPlugin"] -->|"Initialize graph service"| Graph["FileGraphService"]
    Main -->|"Initialize graph storage"| Storage["FileGraphStorage"]
    Main -->|"Prepare and synchronize location graph"| Workflow["FileGraphWorkflowService"]
    Main -->|"Acquire sync operation lock"| State
    Workflow -->|"Capture, build and apply graph"| Graph
    Workflow -->|"Load and save graph snapshots"| Storage
    Workflow -->|"Read and update graph state"| State
    Workflow -->|"Resolve graph scope, compare directed relationships and identify protected default graph"| GraphData
    Workflow -->|"Use PortalTreeNode"| PortalTree
    Workflow -->|"Report stages and forward progress callbacks"| ProgressUtils["FileGraphProgressUtils"]
    Main -->|"Register relation editor"| GraphMenu["ObsidianUI"]
    GraphMenu -->|"Open relation editor"| Modal["FileGraphRelationModal"]
    Main -->|"Manage and refresh graph toolbars"| Bars["FileGraphStatusBars"]
    Bars -->|"Create and manage per-view toolbars"| Bar["FileGraphStatusBar"]
    Bar -->|"Request switch or creation through injected callbacks"| Bars
    Bars -->|"Collect creation mode"| CreateModal["FileGraphCreateModal"]
    Bars -->|"Collect unsaved-change decisions"| TransitionModal["FileGraphTransitionModal"]
    Bars -->|"Present operation progress"| ProgressModal["FileGraphProgressModal"]
    Bars -->|"Protect workspace interaction"| InteractionGuard["FileGraphInteractionGuard"]
    Bars -->|"Manage per-window result reports"| ResultPanel["FileGraphResultPanel"]
    Bars -->|"Switch and create working graphs"| Workflow
    Bars -->|"Validate save-as names"| Storage
    Bars -->|"Acquire exclusive transition lock"| State
    Bars -->|"Format operation errors"| GraphUtils
    TransitionModal -->|"Format validation errors"| GraphUtils
    ResultPanel -->|"Convert resolution report details"| ReportUtils["FileGraphReportUtils"]
    ResultPanel -->|"Format operation errors and enable dragging"| GraphUtils
    Bar -->|"Open snapshot action dialogs"| ActionModal["FileGraphActionModal"]
    Bar -->|"Save working graph"| Workflow
    Bar -->|"List, rename and delete snapshots"| Storage
    Bar -->|"Read and update graph state under operation lock"| State["PluginStateService"]
    Graph -->|"Resolve graph scope; build and validate snapshots"| GraphData["FileGraphData"]
    Storage -->|"Validate snapshots and identify reserved default graph name"| GraphData

    Modal -->|"Query and edit Vault note connections"| Graph
    Modal -->|"Read File Summary"| Shadow["ShadowNoteService"]
    Modal -->|"Identify managed folders"| State
    Modal -->|"Show graph feedback and enable dragging"| GraphUtils["FileGraphUtils"]

    Main -->|"Build shared tree and update Portal Note"| Portal["PortalNoteService"]
    View["FilePilotView"] -->|"Show graph synchronization feedback"| GraphUtils
    View -->|"Request synchronization with a decision callback"| Main
    View -->|"Open synchronization decision dialog"| SyncModal["FileGraphSyncModal"]
    View -->|"Validate custom graph names"| Storage
    SyncModal -->|"Format validation errors"| GraphUtils
    ActionModal -->|"Format graph operation errors"| GraphUtils
    ActionModal -->|"Identify protected default graph"| GraphData
    Bar -->|"Identify protected default graph"| GraphData
    State -->|"Define and initialize graph state"| GraphData

    Portal -->|"Build PortalTreeNode"| PortalTree["PortalTreeUtils"]
    Graph -->|"Read records, settings and graph state; acquire edit lock and mark graph dirty"| State
    Graph -->|"Collect parent-child relationships"| GraphUtils
    Graph -->|"Report note processing progress"| ProgressUtils
    Graph -->|"Use PortalTreeNode"| PortalTree
    GraphUtils -->|"Traverse PortalTreeNode"| PortalTree
```

## File References

```mermaid
flowchart TD
    Main["FilePilotPlugin"] -->|"Rebuild index"| Reference["FileReferenceService"]
    Main -->|"Render references"| ReadingRenderer["FileReferenceReadingRenderer"]
    Main -->|"Register editor extension"| EditorExtension["FileReferenceEditorExtension"]
    Main -->|"Register suggestions"| Suggest["FileReferenceSuggest"]

    ReadingRenderer -->|"Resolve references"| Reference
    EditorExtension -->|"Resolve references"| Reference
    Suggest -->|"Format references"| Reference

    ReadingRenderer -->|"Find references"| ReferenceUtils["FileReferenceUtils"]
    EditorExtension -->|"Find references"| ReferenceUtils
    Suggest -->|"Detect completed references"| ReferenceUtils
    Reference -->|"Parse references"| ReferenceUtils

    ReadingRenderer -->|"Create interactive element"| ReferenceElement["FileReferenceElement"]
    EditorExtension -->|"Create interactive element"| ReferenceElement
    ReferenceElement -->|"Resolve current record"| Reference

    ReadingRenderer -->|"Get display data"| ReferenceDisplay["FileReferenceDisplay"]
    EditorExtension -->|"Get display data"| ReferenceDisplay
```
