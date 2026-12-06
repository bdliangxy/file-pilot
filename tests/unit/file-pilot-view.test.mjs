import assert from 'node:assert/strict';
import test from 'node:test';
import { createJiti } from 'jiti';
import { fileURLToPath } from 'node:url';
import { FakeElement, Notice } from '../fakes/obsidian-view.mjs';
import { makeFileRecord, makeScannedFolder } from '../factories/file-record.mjs';

const jiti = createJiti(import.meta.url, {
    alias: {
        obsidian: fileURLToPath(new URL('../fakes/obsidian-view.mjs', import.meta.url)),
    },
});
const { FilePilotView } = await jiti.import('../../src/ui/file-pilot-view.ts');

function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
}

function setup(summaryReader = async () => null) {
    const record = makeFileRecord('file-1', {
        shadowNotePath: 'ShadowNotes/report.md',
    });
    let ignorePatterns = [];
    let records = [record];
    let projectName = '';
    const listeners = new Set();
    let subscribed = 0;
    let unsubscribed = 0;
    let reads = 0;
    const app = {};
    const plugin = {
        shadowNoteWatcher: {
            onFileSummaryChanged(callback) {
                subscribed++;
                listeners.add(callback);
                return () => {
                    if (listeners.delete(callback)) {
                        unsubscribed++;
                    }
                };
            },
        },
        stateService: {
            getRootPath: () => 'C:/files',
            getProjectName: () => projectName,
            getFileRecords: () => records,
            getIgnorePatterns: () => [...ignorePatterns],
        },
        shadowNoteService: {
            getFileSummary: (received) => {
                reads++;
                return summaryReader(received);
            },
        },
    };
    const view = new FilePilotView({
        app,
        contentEl: new FakeElement(),
    }, plugin);
    const find = (cls) => {
        function search(el) {
            if (el.classes.has(cls)) return el;
            for (const child of el.children) {
                const result = search(child);
                if (result) return result;
            }
            return null;
        }
        return search(view.contentEl);
    };
    return {
        view, record, find,
        emit: (change) => {
            for (const callback of listeners) {
                callback(change);
            }
        },
        setIgnorePatterns: (patterns) => { ignorePatterns = [...patterns]; },
        setRecords: (nextRecords) => { records = nextRecords; },
        setProjectName: (name) => { projectName = name; },
        getOverviewTitle: () => view.rootSetting?.name,
        get reads() { return reads; },
        get subscribed() { return subscribed; },
        get unsubscribed() { return unsubscribed; },
        get activeSubscriptions() { return listeners.size; },
    };
}

async function flush() {
    await new Promise((resolve) => setImmediate(resolve));
}

// Locate native-like controls in the fake DOM without relying on Setting internals.
function findTag(element, tag) {
    if (!element) return null;
    if (element.tag === tag) return element;
    for (const child of element.children) {
        const match = findTag(child, tag);
        if (match) return match;
    }
    return null;
}

function searchInput(ui) {
    const input = findTag(ui.find('file-pilot-search-section'), 'input');
    assert.ok(input, 'Search input should exist');
    return input;
}

function statusSelect(ui) {
    const select = findTag(ui.find('file-pilot-filter-section'), 'select');
    assert.ok(select, 'Status selector should exist');
    return select;
}

function changeSearch(ui, value) {
    const input = searchInput(ui);
    input.value = value;
    input.dispatch('input');
}

function changeStatus(ui, value) {
    const select = statusSelect(ui);
    assert.ok(select.options.has(value), `Unknown status option: ${value}`);
    select.value = value;
    select.dispatch('change');
}

function visibleNames(ui) {
    return ui.find('file-pilot-files-section').children
        .filter(item => item.classes.has('file-pilot-file-item'))
        .map(item => item.children[0].children[0].text);
}

function makeQueryRecords() {
    return [
        makeFileRecord('available-report', {
            path: 'Docs/report.pdf',
            shadowNotePath: 'ShadowNotes/Docs_report.md',
        }),
        makeFileRecord('missing-report', {
            path: 'Archive/report.pdf',
            status: 'missing',
            shadowNotePath: 'ShadowNotes/Archive_report.md',
        }),
        makeFileRecord('ignored-report', {
            path: 'Private/report.pdf',
            shadowNotePath: 'ShadowNotes/Private_report.md',
        }),
        makeFileRecord('missing-private', {
            path: 'Private/missing-report.pdf',
            status: 'missing',
            shadowNotePath: 'ShadowNotes/Private_missing-report.md',
        }),
        makeFileRecord('notes', {
            path: 'Docs/notes.txt',
            shadowNotePath: 'ShadowNotes/Docs_notes.md',
        }),
    ];
}

test('initial loading reads Summary, while change events render without rereading', async () => {
    const ui = setup(async () => 'Initial summary');
    await ui.view.onOpen();
    await flush();

    const secondary = ui.find('file-pilot-file-secondary');
    assert.equal(secondary.text, 'Initial summary');
    assert.ok(secondary.classes.has('file-pilot-file-summary'));
    assert.equal(ui.reads, 1);

    ui.emit({ fileId: 'unrelated-record', summary: 'Unrelated summary' });
    assert.equal(secondary.text, 'Initial summary');

    ui.emit({ fileId: ui.record.id, summary: 'Updated summary' });
    assert.equal(secondary.text, 'Updated summary');
    assert.equal(ui.reads, 1);
    assert.ok(secondary.classes.has('file-pilot-file-summary'));
    await ui.view.onClose();
});

test('removing a summary restores the absolute path and its CSS class', async () => {
    let summary = 'Present';
    const ui = setup(async () => summary);
    await ui.view.onOpen();
    await flush();
    const secondary = ui.find('file-pilot-file-secondary');
    summary = null;
    ui.emit({ fileId: ui.record.id, summary: null });
    assert.equal(ui.reads, 1);
    assert.equal(secondary.text.replaceAll('\\', '/'), 'C:/files/docs/report.pdf');
    assert.ok(secondary.classes.has('file-pilot-file-path'));
    assert.ok(!secondary.classes.has('file-pilot-file-summary'));
    await ui.view.onClose();
});

test('a pending initial Summary read cannot overwrite a newer change event', async () => {
    const pending = deferred();
    const ui = setup(() => pending.promise);

    await ui.view.onOpen();
    ui.emit({ fileId: ui.record.id, summary: 'Newest' });
    assert.equal(ui.find('file-pilot-file-secondary').text, 'Newest');

    pending.resolve('Stale');
    await flush();
    assert.equal(ui.find('file-pilot-file-secondary').text, 'Newest');
    assert.equal(ui.reads, 1);
    await ui.view.onClose();
});

test('closes and reopens without accumulating watcher subscriptions', async () => {
    const ui = setup();
    await ui.view.onOpen();
    assert.equal(ui.subscribed, 1);
    assert.equal(ui.activeSubscriptions, 1);
    await ui.view.onClose();
    assert.equal(ui.unsubscribed, 1);
    assert.equal(ui.activeSubscriptions, 0);
    const before = ui.reads;
    ui.emit({ fileId: ui.record.id, summary: 'After closing' });
    await flush();
    assert.equal(ui.reads, before);
    await ui.view.onOpen();
    assert.equal(ui.subscribed, 2);
    assert.equal(ui.activeSubscriptions, 1);
    await ui.view.onClose();
    assert.equal(ui.unsubscribed, 2);
    assert.equal(ui.activeSubscriptions, 0);
});


test('opening the view immediately shows ignored status from saved rules', async () => {
    const ui = setup();
    ui.setIgnorePatterns(['/docs/report.pdf']);
    await ui.view.onOpen();
    const status = ui.find('file-pilot-file-status');
    assert.equal(status.text, 'Ignored');
    assert.ok(status.classes.has('file-pilot-status-ignored'));
    assert.equal(ui.record.status, 'available');
    await ui.view.onClose();
});

test('refreshing the view switches ignored status back without changing FileRecord', async () => {
    const ui = setup();
    await ui.view.onOpen();
    const initial = ui.find('file-pilot-file-status');
    assert.equal(initial.text, 'Normal');

    ui.setIgnorePatterns(['*.pdf']);
    ui.view.refreshFileList();
    const ignored = ui.find('file-pilot-file-status');
    assert.equal(ignored.text, 'Ignored');
    assert.ok(ignored.classes.has('file-pilot-status-ignored'));

    ui.setIgnorePatterns([]);
    ui.view.refreshFileList();
    const restored = ui.find('file-pilot-file-status');
    assert.equal(restored.text, 'Normal');
    assert.ok(restored.classes.has('file-pilot-status-available'));
    assert.equal(ui.record.status, 'available');
    await ui.view.onClose();
});

test('refresh keeps missing status above ignored when ignore rules change', async () => {
    const ui = setup();
    ui.record.status = 'missing';
    ui.setIgnorePatterns(['/docs/']);
    await ui.view.onOpen();
    const initialStatus = ui.find('file-pilot-file-status');
    assert.equal(initialStatus.text, 'Missing');
    assert.ok(initialStatus.classes.has('file-pilot-status-missing'));

    ui.setIgnorePatterns([]);
    ui.view.refreshFileList();
    const status = ui.find('file-pilot-file-status');
    assert.equal(status.text, 'Missing');
    assert.ok(status.classes.has('file-pilot-status-missing'));
    assert.equal(ui.record.status, 'missing');
    await ui.view.onClose();
});

test('overview uses the configured project name and refreshes without rebuilding the list', async () => {
    const ui = setup();
    ui.setProjectName('Client Documents');
    await ui.view.onOpen();
    assert.equal(ui.getOverviewTitle(), 'Client Documents');
    const secondary = ui.find('file-pilot-file-secondary');
    ui.setProjectName('Archive');
    ui.view.refreshProjectName();
    assert.equal(ui.getOverviewTitle(), 'Archive');
    assert.equal(ui.find('file-pilot-file-secondary'), secondary);

    ui.setProjectName('');
    ui.view.refreshProjectName();
    assert.equal(ui.getOverviewTitle(), 'project directory');
    await ui.view.onClose();
});

test('overview counts files and folders separately and renders folder labels and sizes', async () => {
    const ui = setup();
    const folder = {
        ...makeScannedFolder('Projects/Empty.v2'),
        id: 'folder-1',
        status: 'available',
        shadowNotePath: 'ShadowNotes/Empty.v2.md',
    };
    ui.setRecords([ui.record, folder]);
    await ui.view.onOpen();
    await flush();

    assert.equal(ui.find('file-pilot-managed-count').text, 'Managed: 1 files, 1 folders');
    const folderName = ui.find('file-pilot-folder-name');
    assert.ok(folderName);
    assert.equal(folderName.text, 'Empty.v2');

    const items = ui.find('file-pilot-files-section').children;
    assert.equal(items.length, 2);
    assert.equal(items[1].children[1].children[0].text, '—');
    assert.equal(items[0].children[1].children[0].text, '123 B');
    await ui.view.onClose();
});

test('overview updates counts after refresh and keeps totals independent of search filters', async () => {
    const ui = setup();
    const folder = {
        ...makeScannedFolder('Projects/Empty'),
        id: 'folder-1',
        status: 'available',
        shadowNotePath: 'ShadowNotes/Empty.md',
    };
    ui.setRecords([folder]);
    await ui.view.onOpen();

    assert.equal(ui.find('file-pilot-managed-count').text, 'Managed: 0 files, 1 folders');
    changeSearch(ui, 'missing-name');
    assert.deepEqual(visibleNames(ui), []);
    assert.equal(ui.find('file-pilot-managed-count').text, 'Managed: 0 files, 1 folders');

    ui.setRecords([folder, ui.record]);
    ui.view.refreshFileList();
    assert.equal(ui.find('file-pilot-managed-count').text, 'Managed: 1 files, 1 folders');
    ui.setRecords([]);
    ui.view.refreshFileList();
    assert.equal(ui.find('file-pilot-managed-count').text, 'Managed: 0 files, 0 folders');
    await ui.view.onClose();
});

test('folder summary and ignored status update without mutating its record', async () => {
    const ui = setup(async (record) =>
        record.kind === 'folder' ? 'Folder summary' : null);
    const folder = {
        ...makeScannedFolder('Projects/Empty.v2'),
        id: 'folder-1',
        status: 'available',
        shadowNotePath: 'ShadowNotes/Empty.v2.md',
    };
    ui.setRecords([folder]);
    ui.setIgnorePatterns(['/Projects/']);
    await ui.view.onOpen();
    await flush();

    assert.equal(ui.find('file-pilot-file-status').text, 'Ignored');
    assert.equal(ui.find('file-pilot-file-secondary').text, 'Folder summary');
    assert.equal(folder.status, 'available');
    ui.setIgnorePatterns([]);
    ui.view.refreshFileList();
    assert.equal(ui.find('file-pilot-file-status').text, 'Normal');
    await ui.view.onClose();
});

test('scan, Portal Note and graph feedback are shown in order', async () => {
    const ui = setup();
    let result = {
        importedCount: 3,
        importedFileCount: 1,
        importedFolderCount: 2,
    };
    ui.view.filePilot.syncFiles = async () => ({
        status: 'completed',
        scan: result,
        portal: { status: 'success', changed: true },
        graph: { status: 'unchanged' },
    });
    await ui.view.onOpen();
    const scanButton = ui.view.rootSetting.controlEl.children[0];
    Notice.messages.length = 0;

    scanButton.click();
    await flush();
    assert.deepEqual(Notice.messages, [
        'Imported 1 files and 2 folders',
        'Directory tree updated',
        'File Location graph is already up to date.',
    ]);

    result = { importedCount: 1, importedFileCount: 0, importedFolderCount: 1 };
    scanButton.click();
    await flush();
    assert.deepEqual(Notice.messages.slice(3), [
        'Imported 0 files and 1 folders',
        'Directory tree updated',
        'File Location graph is already up to date.',
    ]);

    result = { importedCount: 0, importedFileCount: 0, importedFolderCount: 0 };
    scanButton.click();
    await flush();
    assert.deepEqual(Notice.messages.slice(6), [
        'No new files or folders imported',
        'Directory tree updated',
        'File Location graph is already up to date.',
    ]);
    assert.equal(Notice.messages.length, 9);
    await ui.view.onClose();
});

test('scan feedback reports when the Portal Note tree is unchanged', async () => {
    const ui = setup();

    ui.view.filePilot.syncFiles = async () => ({
        status: 'completed',
        scan: { importedCount: 0, importedFileCount: 0, importedFolderCount: 0 },
        portal: { status: 'success', changed: false },
        graph: { status: 'unchanged' },
    });

    await ui.view.onOpen();

    const scanButton = ui.view.rootSetting.controlEl.children[0];
    Notice.messages.length = 0;

    scanButton.click();
    await flush();

    assert.deepEqual(Notice.messages, [
        'No new files or folders imported',
        'Directory tree is already up to date',
        'File Location graph is already up to date.',
    ]);

    await ui.view.onClose();
});
test('settings shortcut remains beside the title after a name refresh', async () => {
    const ui = setup();
    await ui.view.onOpen();
    const button = ui.find('file-pilot-overview-settings-button');
    const row = ui.find('file-pilot-overview-title-row');
    assert.ok(button.classes.has('clickable-icon'));
    assert.equal(button.icon, 'settings');
    assert.equal(button.attributes['aria-label'], 'Open file pilot settings');
    assert.equal(button.parent, row);
    ui.setProjectName('Renamed');
    ui.view.refreshProjectName();
    assert.equal(ui.find('file-pilot-overview-settings-button'), button);
    assert.equal(row.children[1].text, 'Renamed');
    await ui.view.onClose();
});

test('search and status controls apply their intersection and restore all records', async () => {
    const ui = setup();
    const records = makeQueryRecords();
    const before = structuredClone(records);
    ui.setRecords(records);
    ui.setIgnorePatterns(['/Private/']);
    await ui.view.onOpen();

    assert.equal(searchInput(ui).value, '');
    assert.equal(statusSelect(ui).value, 'all');
    assert.deepEqual([...statusSelect(ui).options.keys()], ['all', 'available', 'missing', 'ignored']);
    assert.equal(ui.find('file-pilot-managed-count').text, 'Managed: 5 files, 0 folders');
    assert.equal(visibleNames(ui).length, 5);

    changeSearch(ui, 'REPORT');
    assert.deepEqual(visibleNames(ui), ['report.pdf', 'report.pdf', 'report.pdf', 'missing-report.pdf']);
    changeStatus(ui, 'missing');
    assert.deepEqual(visibleNames(ui), ['report.pdf', 'missing-report.pdf']);
    changeStatus(ui, 'ignored');
    assert.deepEqual(visibleNames(ui), ['report.pdf']);
    changeSearch(ui, 'notes');
    assert.deepEqual(visibleNames(ui), []);
    assert.equal(ui.find('file-pilot-file-empty').text, 'No matching files or folders');

    changeSearch(ui, '');
    assert.deepEqual(visibleNames(ui), ['report.pdf']);
    changeStatus(ui, 'all');
    assert.equal(visibleNames(ui).length, 5);
    assert.equal(ui.find('file-pilot-managed-count').text, 'Managed: 5 files, 0 folders');
    assert.deepEqual(records, before);
    await ui.view.onClose();
});

test('search and filter preserve each other on refresh and respond to ignore changes', async () => {
    const ui = setup();
    ui.setRecords(makeQueryRecords());
    ui.setIgnorePatterns(['/Private/']);
    await ui.view.onOpen();

    changeSearch(ui, 'Private');
    changeStatus(ui, 'ignored');
    assert.deepEqual(visibleNames(ui), ['report.pdf']);
    ui.setIgnorePatterns([]);
    ui.view.refreshFileList();
    assert.deepEqual(visibleNames(ui), []);
    assert.equal(searchInput(ui).value, 'Private');
    assert.equal(statusSelect(ui).value, 'ignored');

    ui.setIgnorePatterns(['/Private/']);
    ui.view.refreshFileList();
    assert.deepEqual(visibleNames(ui), ['report.pdf']);
    ui.setRecords([...makeQueryRecords(), makeFileRecord('new', {
        path: 'Private/new.pdf',
        shadowNotePath: 'ShadowNotes/new.md',
    })]);
    ui.view.refreshFileList();
    assert.deepEqual(visibleNames(ui), ['report.pdf', 'new.pdf']);
    assert.equal(ui.find('file-pilot-managed-count').text, 'Managed: 6 files, 0 folders');
    await ui.view.onClose();
});

test('query changes reset scroll but background list refresh preserves it', async () => {
    const ui = setup();
    ui.setRecords(makeQueryRecords());
    await ui.view.onOpen();
    const list = ui.find('file-pilot-files-section');
    list.scrollTop = 125;
    changeSearch(ui, 'report');
    assert.equal(list.scrollTop, 0);
    list.scrollTop = 76;
    ui.view.refreshFileList();
    assert.equal(list.scrollTop, 76);
    changeStatus(ui, 'missing');
    assert.equal(list.scrollTop, 0);
    await ui.view.onClose();
});

test('empty database and unmatched query use different empty messages', async () => {
    const ui = setup();
    ui.setRecords([]);
    await ui.view.onOpen();
    assert.equal(ui.find('file-pilot-file-empty').text, 'No managed files or folders yet in project directory');
    changeSearch(ui, 'nonexistent');
    assert.equal(ui.find('file-pilot-file-empty').text, 'No managed files or folders yet in project directory');
    ui.setRecords(makeQueryRecords());
    ui.view.refreshFileList();
    assert.equal(ui.find('file-pilot-file-empty').text, 'No matching files or folders');
    await ui.view.onClose();
});

test('reopening the view restores search and status controls from criteria', async () => {
    const ui = setup();
    ui.setRecords(makeQueryRecords());
    await ui.view.onOpen();
    changeSearch(ui, 'Archive');
    changeStatus(ui, 'missing');
    assert.deepEqual(visibleNames(ui), ['report.pdf']);
    await ui.view.onClose();
    await ui.view.onOpen();
    assert.equal(searchInput(ui).value, 'Archive');
    assert.equal(statusSelect(ui).value, 'missing');
    assert.deepEqual(visibleNames(ui), ['report.pdf']);
    await ui.view.onClose();
});

test('search matches managed folders and does not change their metadata', async () => {
    const ui = setup();
    const folder = {
        ...makeScannedFolder('Projects/合同资料'),
        id: 'folder-cn',
        status: 'available',
        shadowNotePath: 'ShadowNotes/folder-cn.md',
    };
    ui.setRecords([folder, ...makeQueryRecords()]);
    await ui.view.onOpen();
    changeSearch(ui, '合同');
    assert.deepEqual(visibleNames(ui), ['合同资料']);
    assert.equal(ui.find('file-pilot-managed-count').text, 'Managed: 5 files, 1 folders');
    changeStatus(ui, 'missing');
    assert.deepEqual(visibleNames(ui), []);
    await ui.view.onClose();
});


test('inline summary editor creates a summary with Enter and saves only once on blur', async () => {
    let savedSummary = null;
    const writes = [];
    const ui = setup(async () => savedSummary);
    ui.view.filePilot.shadowNoteService.updateFileSummary = async (_record, summary) => {
        writes.push(summary);
        savedSummary = summary;
    };

    await ui.view.onOpen();
    await flush();

    const item = ui.view.mapFileIdItemState.get(ui.record.id);
    await ui.view.startSummaryEdit(item);

    const input = item.inputEl;
    assert.ok(input);
    assert.equal(input.value, '');
    assert.equal(input.focused, true);

    input.value = 'Created summary';
    input.dispatch('input');
    input.dispatch('keydown', { key: 'Enter', isComposing: false });
    input.dispatch('blur');
    await flush();

    assert.deepEqual(writes, ['Created summary']);
    assert.equal(item.isEditing, false);
    assert.equal(ui.find('file-pilot-file-secondary').text, 'Created summary');
    await ui.view.onClose();
});

test('inline summary editor saves on blur and skips writes when unchanged', async () => {
    let savedSummary = 'Existing summary';
    const writes = [];
    const ui = setup(async () => savedSummary);
    ui.view.filePilot.shadowNoteService.updateFileSummary = async (_record, summary) => {
        writes.push(summary);
        savedSummary = summary;
    };

    await ui.view.onOpen();
    await flush();
    const item = ui.view.mapFileIdItemState.get(ui.record.id);

    await ui.view.startSummaryEdit(item);
    assert.equal(item.inputEl.value, 'Existing summary');
    item.inputEl.dispatch('blur');
    await flush();
    assert.deepEqual(writes, []);

    await ui.view.startSummaryEdit(item);
    item.inputEl.value = 'Updated summary';
    item.inputEl.dispatch('input');
    item.inputEl.dispatch('blur');
    await flush();
    assert.deepEqual(writes, ['Updated summary']);
    assert.equal(ui.find('file-pilot-file-secondary').text, 'Updated summary');
    await ui.view.onClose();
});

test('outside pointerdown commits Summary even when the graph consumes the event', async () => {
    let savedSummary = 'Original';
    const writes = [];
    const ui = setup(async () => savedSummary);
    const pending = deferred();
    ui.view.filePilot.shadowNoteService.updateFileSummary = async (_record, summary) => {
        writes.push(summary);
        await pending.promise;
        savedSummary = summary;
    };

    await ui.view.onOpen();
    await flush();
    const item = ui.view.mapFileIdItemState.get(ui.record.id);
    await ui.view.startSummaryEdit(item);
    const input = item.inputEl;
    const doc = ui.view.contentEl.ownerDocument;
    const graph = new FakeElement(null, doc);
    let graphHandled = false;
    graph.addEventListener('pointerdown', event => {
        graphHandled = true;
        event.preventDefault();
        event.stopPropagation();
    });

    input.value = 'Updated in graph view';
    input.dispatch('input');
    doc.dispatchPointerDown(graph);

    assert.equal(graphHandled, true);
    assert.equal(doc.activeElement, null);
    assert.equal(item.isSaving, true);
    assert.deepEqual(writes, ['Updated in graph view']);

    // A second blur while the write is pending must not save twice.
    input.dispatch('blur');
    doc.dispatchPointerDown(graph);
    assert.deepEqual(writes, ['Updated in graph view']);
    pending.resolve();
    await flush();

    assert.equal(item.isEditing, false);
    assert.equal(item.secondaryEl.text, 'Updated in graph view');
    assert.deepEqual(writes, ['Updated in graph view']);
    await ui.view.onClose();
});

test('pointerdown inside the focused Summary editor does not commit', async () => {
    const writes = [];
    const ui = setup(async () => 'Original');
    ui.view.filePilot.shadowNoteService.updateFileSummary = async (_record, summary) => {
        writes.push(summary);
    };

    await ui.view.onOpen();
    await flush();
    const item = ui.view.mapFileIdItemState.get(ui.record.id);
    await ui.view.startSummaryEdit(item);
    const input = item.inputEl;
    const doc = ui.view.contentEl.ownerDocument;
    input.value = 'Draft';
    input.dispatch('input');
    doc.dispatchPointerDown(input);
    await flush();

    assert.equal(doc.activeElement, input);
    assert.equal(item.isEditing, true);
    assert.equal(input.value, 'Draft');
    assert.deepEqual(writes, []);
    input.dispatch('keydown', { key: 'Escape', isComposing: false });
    await ui.view.onClose();
});

test('outside pointerdown without a focused Summary editor has no effect', async () => {
    const writes = [];
    const ui = setup(async () => 'Original');
    ui.view.filePilot.shadowNoteService.updateFileSummary = async (_record, summary) => {
        writes.push(summary);
    };
    await ui.view.onOpen();
    await flush();
    const doc = ui.view.contentEl.ownerDocument;
    const search = searchInput(ui);
    search.focus();
    const graph = new FakeElement(null, doc);
    doc.dispatchPointerDown(graph);
    await flush();

    assert.equal(doc.activeElement, search);
    assert.equal(ui.find('file-pilot-file-secondary').text, 'Original');
    assert.deepEqual(writes, []);
    await ui.view.onClose();
});

test('outside pointerdown listener is removed on close and registered once on reopen', async () => {
    const ui = setup();
    const doc = ui.view.contentEl.ownerDocument;
    assert.equal(doc.listenerCount('pointerdown', true), 0);
    await ui.view.onOpen();
    assert.equal(doc.listenerCount('pointerdown', true), 1);
    await ui.view.onClose();
    assert.equal(doc.listenerCount('pointerdown', true), 0);
    await ui.view.onOpen();
    assert.equal(doc.listenerCount('pointerdown', true), 1);
    await ui.view.onClose();
    assert.equal(doc.listenerCount('pointerdown', true), 0);
});

test('Escape cancels summary changes without saving on subsequent blur', async () => {
    const writes = [];
    const ui = setup(async () => 'Original summary');
    ui.view.filePilot.shadowNoteService.updateFileSummary = async (_record, summary) => {
        writes.push(summary);
    };

    await ui.view.onOpen();
    await flush();
    const item = ui.view.mapFileIdItemState.get(ui.record.id);
    await ui.view.startSummaryEdit(item);
    const input = item.inputEl;

    input.value = 'Discarded draft';
    input.dispatch('input');
    input.dispatch('keydown', { key: 'Escape', isComposing: false });
    input.dispatch('blur');
    await flush();

    assert.deepEqual(writes, []);
    assert.equal(item.isEditing, false);
    assert.equal(ui.find('file-pilot-file-secondary').text, 'Original summary');
    await ui.view.onClose();
});

test('Summary change events do not overwrite an active inline editor', async () => {
    let storedSummary = 'Before editing';
    const ui = setup(async () => storedSummary);
    await ui.view.onOpen();
    await flush();

    const item = ui.view.mapFileIdItemState.get(ui.record.id);
    await ui.view.startSummaryEdit(item);
    item.inputEl.value = 'Uncommitted draft';
    item.inputEl.dispatch('input');

    storedSummary = 'Changed externally';
    ui.emit({ fileId: ui.record.id, summary: storedSummary });
    assert.equal(item.inputEl.value, 'Uncommitted draft');
    assert.equal(item.isEditing, true);

    // Cancelling reloads the latest stored content rather than keeping a stale draft.
    ui.view.cancelSummaryEdit(item);
    await flush();
    assert.equal(item.isEditing, false);
    assert.equal(item.secondaryEl.text, 'Changed externally');
    await ui.view.onClose();
});

test('Summary events target the current FileRecord ID after a list rerender', async () => {
    const ui = setup(async () => null);
    await ui.view.onOpen();
    await flush();

    const oldItem = ui.view.mapFileIdItemState.get(ui.record.id);
    ui.view.refreshFileList();
    await flush();
    const newItem = ui.view.mapFileIdItemState.get(ui.record.id);
    assert.notEqual(newItem, oldItem);

    const reads = ui.reads;
    ui.emit({ fileId: ui.record.id, summary: 'Latest after rerender' });
    assert.equal(ui.find('file-pilot-file-secondary').text, 'Latest after rerender');
    assert.equal(ui.reads, reads);
    await ui.view.onClose();
});

test('reports graph changes and skips graph feedback after a Portal Note failure', async () => {
    const ui = setup();
    let result = {
        status: 'completed',
        scan: { importedCount: 0, importedFileCount: 0, importedFolderCount: 0 },
        portal: { status: 'success', changed: true },
        graph: { status: 'updated' },
    };
    ui.view.filePilot.syncFiles = async () => result;
    await ui.view.onOpen();
    Notice.messages.length = 0;
    const button = ui.view.rootSetting.controlEl.children[0];
    button.click();
    await flush();
    assert.deepEqual(Notice.messages, [
        'No new files or folders imported',
        'Directory tree updated',
        'File Location graph has been updated.',
    ]);

    result = {
        ...result,
        portal: { status: 'failure', error: new Error('portal failure') },
        graph: { status: 'skipped' },
    };
    button.click();
    await flush();
    assert.deepEqual(Notice.messages.slice(3), [
        'No new files or folders imported',
        'Failed to update directory tree',
    ]);
    await ui.view.onClose();
});

test('cancelled sync restores the button without reporting completed work', async () => {
    const ui = setup();
    ui.view.filePilot.syncFiles = async () => ({ status: 'cancelled' });
    await ui.view.onOpen();
    Notice.messages.length = 0;
    const button = ui.view.rootSetting.controlEl.children[0];
    const originalText = button.text;
    button.click();
    await flush();
    assert.deepEqual(Notice.messages, ['Synchronization cancelled']);
    assert.equal(button.disabled, false);
    assert.equal(button.text, originalText);
    await ui.view.onClose();
});

test('default snapshot updates report File Location without claiming working graph changes', async () => {
    const ui = setup();
    ui.view.filePilot.syncFiles = async () => ({
        status: 'completed',
        scan: { importedCount: 0, importedFileCount: 0, importedFolderCount: 0 },
        portal: { status: 'success', changed: false },
        graph: { status: 'updated' },
    });
    await ui.view.onOpen();
    Notice.messages.length = 0;
    ui.view.rootSetting.controlEl.children[0].click();
    await flush();
    assert.deepEqual(Notice.messages, [
        'No new files or folders imported',
        'Directory tree is already up to date',
        'File Location graph has been updated.',
    ]);
    await ui.view.onClose();
});

test('sync resolver opens a decision dialog and view closure cancels it', async () => {
    const ui = setup();
    let received;
    ui.view.filePilot.syncFiles = async resolver => {
        received = await resolver('File Location');
        return { status: 'cancelled' };
    };
    await ui.view.onOpen();
    Notice.messages.length = 0;
    const button = ui.view.rootSetting.controlEl.children[0];
    button.click();
    await flush();
    const modal = ui.view.syncDecisionModal;
    assert.ok(modal?.isOpen);
    assert.equal(button.disabled, true);
    await ui.view.onClose();
    await flush();
    assert.deepEqual(received, { action: 'cancel' });
    assert.equal(modal.isOpen, false);
    assert.equal(ui.view.syncDecisionModal, null);
    assert.equal(ui.view.scanning, false);
    assert.deepEqual(Notice.messages, []);
});

test('a decision requested after view closure resolves without opening a modal', async () => {
    const ui = setup();
    const gate = deferred();
    let decision;
    ui.view.filePilot.syncFiles = async resolver => {
        await gate.promise;
        decision = await resolver('File Location');
        return { status: 'cancelled' };
    };
    await ui.view.onOpen();
    ui.view.rootSetting.controlEl.children[0].click();
    await ui.view.onClose();
    gate.resolve();
    await flush();
    assert.deepEqual(decision, { action: 'cancel' });
    assert.equal(ui.view.syncDecisionModal, null);
    assert.equal(ui.view.scanning, false);
});

test('sync resolver forwards a validated save-as decision and restores the sync button', async () => {
    const ui = setup();
    const validated = [];
    let received;
    ui.view.filePilot.fileGraphStorage = {
        assertGraphNameAvailable: async name => { validated.push(name); },
    };
    ui.view.filePilot.syncFiles = async resolver => {
        received = await resolver('File Location');
        return {
            status: 'completed',
            scan: { importedCount: 0, importedFileCount: 0, importedFolderCount: 0 },
            portal: { status: 'success', changed: false },
            graph: { status: 'updated' },
        };
    };
    await ui.view.onOpen();
    Notice.messages.length = 0;
    const button = ui.view.rootSetting.controlEl.children[0];
    button.click();
    await flush();
    const modal = ui.view.syncDecisionModal;
    assert.ok(modal?.isOpen);
    const input = findTag(modal.contentEl, 'input');
    input.value = '  Backup  ';
    input.dispatch('input');
    function findButton(element) {
        if (element.tag === 'button' && element.text === 'Continue synchronization') return element;
        for (const child of element.children) {
            const found = findButton(child);
            if (found) return found;
        }
        return null;
    }
    const confirm = findButton(modal.contentEl);
    assert.ok(confirm);
    confirm.click();
    await flush();
    assert.deepEqual(validated, ['Backup']);
    assert.deepEqual(received, { action: 'save-as', name: 'Backup' });
    assert.equal(ui.view.syncDecisionModal, null);
    assert.equal(button.disabled, false);
    assert.equal(Notice.messages.at(-1), 'File Location graph has been updated.');
    await ui.view.onClose();
});
