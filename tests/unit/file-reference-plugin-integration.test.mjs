import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
// eslint-disable-next-line import/no-extraneous-dependencies -- Test-only syntax tree fixture.
import { NodeType, Tree } from '@lezer/common';
import { makeFileRecord } from '../factories/file-record.mjs';
import { makePluginData } from '../factories/plugin-data.mjs';
import { TFile } from '../fakes/obsidian-watcher.mjs';
import { getFrontMatterInfo, parseYaml, stringifyYaml } from '../fakes/file-graph-obsidian.mjs';
import { FileSystemAdapter } from '../fakes/obsidian-plugin.mjs';
import { FakeElement, Notice } from '../fakes/obsidian-view.mjs';

const jiti = createJiti(import.meta.url, {
    alias: {
        obsidian: fileURLToPath(new URL('../fakes/obsidian-plugin.mjs', import.meta.url)),
        electron: fileURLToPath(new URL('../fakes/electron-plugin.mjs', import.meta.url)),
    },
});
const { default: FilePilotPlugin } = await jiti.import('../../src/main.ts');

const ID_A = 'Ab7Xc9Km2LdQ';
const ID_B = 'Zk3Mr6Tn8PwV';

function makeEmitter() {
    const listeners = new Map();
    return {
        on(event, callback) {
            const callbacks = listeners.get(event) ?? new Set();
            callbacks.add(callback);
            listeners.set(event, callbacks);
            return { off: () => callbacks.delete(callback) };
        },
        emit(event, value) {
            for (const callback of listeners.get(event) ?? []) {
                callback(value);
            }
        },
    };
}

function makeApp() {
    const notes = new Map();
    const contents = new Map();
    const vault = makeEmitter();
    let folder = null;

    Object.assign(vault, {
        getAbstractFileByPath: (notePath) => notes.get(notePath)
            ?? (folder?.path === notePath ? folder : null),
        getFileByPath: (notePath) => notes.get(notePath) ?? null,
        getFolderByPath: (notePath) => folder?.path === notePath ? folder : null,
        getMarkdownFiles: () => [...notes.values()],
        async createFolder(folderPath) {
            folder = { path: folderPath, children: [] };
        },
        async cachedRead(note) {
            return contents.get(note.path) ?? '';
        },
        async read(note) {
            return contents.get(note.path) ?? '';
        },
        async process(note, updater) {
            const updated = updater(contents.get(note.path) ?? '');
            contents.set(note.path, updated);
            return updated;
        },
        async create(notePath, content = '') {
            const note = new TFile(notePath);
            notes.set(notePath, note);
            contents.set(notePath, content);
            if (notePath.startsWith('ShadowNotes/')) folder?.children.push(note);
            return note;
        },
    });

    const app = {
        vault,
        metadataCache: Object.assign(makeEmitter(), {
            getFirstLinkpathDest: link => notes.get(link) ?? notes.get(link + '.md') ?? null,
            fileToLinktext: note => note.path.replace(/\.md$/, ''),
        }),
        workspace: Object.assign(makeEmitter(), {
            getLeavesOfType: () => [],
            iterateAllLeaves() {},
            onLayoutReady(callback) { callback(); },
        }),
        fileManager: {
            async processFrontMatter(note, callback) {
                const previous = contents.get(note.path) ?? '';
                const info = getFrontMatterInfo(previous);
                const properties = info.exists ? parseYaml(info.frontmatter) ?? {} : {};
                callback(properties);
                const body = info.exists
                    ? previous.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
                    : previous;
                contents.set(note.path, '---\n' + stringifyYaml(properties) + '---\n' + body);
            },
            async trashFile(file) {
                if (file === folder) {
                    folder = null;
                    return;
                }
                notes.delete(file.path);
                contents.delete(file.path);
                if (folder) {
                    folder.children = folder.children.filter(note => note !== file);
                }
                vault.emit('delete', file);
            },
        },
    };
    return { app, notes, contents };
}

async function setup(t, { records = [], scannedFileNames = [] } = {}) {
    const root = await mkdtemp(path.join(tmpdir(), 'file-pilot-reference-integration-'));
    const originalDocument = globalThis.document;
    globalThis.document = {
        body: { classList: { toggle() {} } },
    };

    t.after(async () => {
        globalThis.document = originalDocument;
        await rm(root, { recursive: true, force: true });
    });

    for (const name of scannedFileNames) {
        await writeFile(path.join(root, name), 'test');
    }

    const { app, notes, contents } = makeApp();
    app.vault.adapter = new FileSystemAdapter(root);
    app.vault.configDir = '.test-config';
    const plugin = new FilePilotPlugin(app);
    plugin.manifest = {
        id: 'file-pilot',
        dir: `${app.vault.configDir}/plugins/file-pilot`,
    };
    plugin.testStoredData = makePluginData({
        rootPath: root,
        ignorePatterns: ['/.test-config/'],
        hideShadowNotesFlag: false,
        fileRecords: records,
    });

    if (records.length > 0) {
        await app.vault.createFolder('ShadowNotes');
        for (const record of records) {
            await app.vault.create(record.shadowNotePath);
        }
    }

    await plugin.onload();
    t.after(() => {
        for (const child of [...plugin.children].reverse()) child.unload();
    });

    return { plugin, app, notes, root, contents };
}

function lookup(plugin, id) {
    return plugin.fileReferenceService.resolveFileReference(
        `|||@${id}|||`,
    );
}

test('onload indexes persisted FileRecords before any scan', async (t) => {
    const first = makeFileRecord(ID_A);
    const second = makeFileRecord(ID_B, {
        path: 'docs/other.pdf',
        status: 'missing',
        shadowNotePath: 'ShadowNotes/other.md',
    });
    const { plugin } = await setup(t, { records: [first, second] });

    assert.equal(typeof plugin.markdownPostProcessor, 'function');
    assert.ok(plugin.editorExtension, 'Live Preview extension is registered');
    assert.equal(lookup(plugin, ID_A).kind, 'found');
    assert.equal(lookup(plugin, ID_A).record.path, first.path);
    assert.equal(lookup(plugin, ID_B).record.status, 'missing');
    assert.equal(
        plugin.fileReferenceService.resolveFileId(ID_A)?.id,
        ID_A,
    );
});

test('successful scan makes imported records searchable and no-op scans skip rebuilding', async (t) => {
    const { plugin } = await setup(t, { scannedFileNames: ['report.pdf'] });
    const rebuildCalls = [];
    const referenceService = plugin.fileReferenceService;
    const originalRebuild = referenceService.rebuildReferenceIndex.bind(referenceService);
    referenceService.rebuildReferenceIndex = (records) => {
        rebuildCalls.push(records.length);
        return originalRebuild(records);
    };

    const first = await plugin.syncFiles();
    const records = plugin.stateService.getFileRecords();

    assert.equal(first.scan.importedCount, 1);
    assert.deepEqual(first.portal, { status: 'created' });
    assert.deepEqual(first.graph, { status: 'updated' });
    assert.equal(records.length, 1);
    assert.equal(lookup(plugin, records[0].id).kind, 'found');
    assert.equal(referenceService.resolveFileId(records[0].id)?.path, 'report.pdf');
    assert.deepEqual(rebuildCalls, [1]);

    plugin.fileGraphService.captureGraph = async () => plugin.fileGraphStorage.loadGraph('File Location');
    const second = await plugin.syncFiles();
    assert.equal(second.scan.importedCount, 0);
    assert.deepEqual(second.portal, { status: 'success', changed: false });
    assert.deepEqual(rebuildCalls, [1]);
});

test('failed scan persistence does not publish an uncommitted reference', async (t) => {
    const { plugin } = await setup(t, { scannedFileNames: ['failure.pdf'] });
    plugin.saveData = async () => {
        throw new Error('simulated persistence failure');
    };

    let portalCalls = 0;
    plugin.portalNoteService.createPortalNote = async () => { portalCalls++; return true; };
    await assert.rejects(plugin.syncFiles(), /simulated persistence failure/);
    assert.equal(portalCalls, 0);
    assert.equal(plugin.stateService.activeOperation, null);
    assert.deepEqual(plugin.stateService.getFileRecords(), []);
    assert.equal(plugin.fileReferenceService.resolveFileId(ID_A), undefined);
});

function operationGate() {
    let release;
    let markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });
    const pending = new Promise(resolve => { release = resolve; });
    return { started, markStarted, pending, release };
}

function portalCommand(plugin) {
    const command = plugin.registeredCommands.find(item => item.id === 'update-portal-note-tree');
    assert.ok(command);
    return command.callback;
}

test('full sync holds the same lock and tree through Portal Note and graph updates', async t => {
    const { plugin } = await setup(t, { scannedFileNames: ['report.pdf'] });
    const portalGate = operationGate();
    const graphGate = operationGate();
    const calls = [];
    const tree = { children: [] };
    plugin.portalNoteService.buildCurrentPortalTree = () => {
        calls.push('build');
        assert.equal(plugin.stateService.activeOperation, 'sync');
        return tree;
    };
    plugin.portalNoteService.createPortalNote = async value => {
        assert.strictEqual(value, tree);
        calls.push('create');
        return false;
    };
    plugin.portalNoteService.syncPortalNote = async value => {
        assert.strictEqual(value, tree);
        calls.push('portal');
        portalGate.markStarted();
        await portalGate.pending;
        return true;
    };
    const snapshot = { version: 1, nodes: [], relations: {} };
    plugin.fileGraphService.buildLocationGraph = value => {
        assert.strictEqual(value, tree);
        assert.equal(plugin.stateService.activeOperation, 'sync');
        calls.push('graph-build');
        return snapshot;
    };
    const apply = plugin.fileGraphWorkflowService.applyGraphSnapshot.bind(plugin.fileGraphWorkflowService);
    plugin.fileGraphWorkflowService.applyGraphSnapshot = async (value, resolutionScope, coverageScope, name) => {
        assert.strictEqual(value, snapshot);
        assert.deepEqual([resolutionScope, coverageScope, name], ['location', 'location', 'File Location']);
        assert.equal(plugin.stateService.activeOperation, 'sync');
        calls.push('graph-apply');
        graphGate.markStarted();
        await graphGate.pending;
        return apply(value, resolutionScope, coverageScope, name);
    };
    const running = plugin.syncFiles();
    try {
        await portalGate.started;
        for (const gate of [portalGate, graphGate]) {
            await gate.started;
            assert.equal(plugin.stateService.activeOperation, 'sync');
            assert.equal(plugin.stateService.getFileRecordCount(), 1);
            await assert.rejects(plugin.syncFiles(), { code: 'PLUGIN_OPERATION_IN_PROGRESS' });
            await assert.rejects(plugin.clearUserData(), { code: 'PLUGIN_OPERATION_IN_PROGRESS' });
            Notice.messages.length = 0;
            portalCommand(plugin)();
            await new Promise(resolve => setImmediate(resolve));
            assert.match(Notice.messages.at(-1), /another operation/);
            gate.release();
        }
        assert.deepEqual(await running, {
            status: 'completed',
            scan: { importedCount: 1, importedFileCount: 1, importedFolderCount: 0 },
            portal: { status: 'success', changed: true },
            graph: { status: 'updated' },
        });
        assert.deepEqual(calls, ['build', 'create', 'portal', 'graph-build', 'graph-apply']);
        assert.equal(plugin.stateService.activeOperation, null);
    } finally {
        portalGate.release();
        graphGate.release();
        await running;
    }
});

test('Portal Note failure skips graph updates while graph failure preserves completed stages', async t => {
    const { plugin } = await setup(t, { scannedFileNames: ['report.pdf'] });
    const portalError = new Error('portal failure');
    const graphError = new Error('graph failure');
    let buildCalls = 0;
    let graphCalls = 0;
    const build = plugin.fileGraphService.buildLocationGraph.bind(plugin.fileGraphService);
    plugin.portalNoteService.createPortalNote = async () => { throw portalError; };
    plugin.fileGraphService.buildLocationGraph = tree => {
        buildCalls++;
        return build(tree);
    };
    plugin.fileGraphService.resolveGraphSnapshot = () => {
        graphCalls++;
        throw graphError;
    };
    const first = await plugin.syncFiles();
    assert.equal(first.scan.importedCount, 1);
    assert.deepEqual(first.portal, { status: 'failure', error: portalError });
    assert.deepEqual(first.graph, { status: 'skipped' });
    assert.equal(graphCalls, 0);
    assert.equal(buildCalls, 0);
    assert.equal(plugin.stateService.getFileRecordCount(), 1);
    assert.equal(plugin.stateService.activeOperation, null);

    plugin.portalNoteService.createPortalNote = async () => true;
    const second = await plugin.syncFiles();
    assert.equal(second.scan.importedCount, 0);
    assert.deepEqual(second.portal, { status: 'created' });
    assert.deepEqual(second.graph, {
        status: 'failure', error: graphError,
        application: { status: 'failure', stage: 'prepare', error: graphError, rollbackFailures: [] },
    });
    assert.equal(graphCalls, 1);
    assert.equal(buildCalls, 1);
    assert.equal(plugin.stateService.activeOperation, null);
});

test('independent Portal Note command holds its lock until completion and rejects competing commands', async t => {
    const { plugin } = await setup(t);
    const gate = operationGate();
    let builds = 0;
    const tree = { children: [] };
    plugin.portalNoteService.buildCurrentPortalTree = () => {
        builds++;
        assert.equal(plugin.stateService.activeOperation, 'portal');
        return tree;
    };
    plugin.portalNoteService.syncPortalNote = async value => {
        assert.strictEqual(value, tree);
        gate.markStarted();
        await gate.pending;
        throw new Error('portal failure');
    };
    const command = portalCommand(plugin);
    Notice.messages.length = 0;
    command();
    try {
        await gate.started;
        assert.equal(plugin.stateService.activeOperation, 'portal');
        await assert.rejects(plugin.syncFiles(), { code: 'PLUGIN_OPERATION_IN_PROGRESS' });
        await assert.rejects(plugin.clearUserData(), { code: 'PLUGIN_OPERATION_IN_PROGRESS' });
        command();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(builds, 1);
        assert.match(Notice.messages.at(-1), /another operation/);
    } finally {
        gate.release();
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(plugin.stateService.activeOperation, null);
    assert.equal(Notice.messages.at(-1), 'Failed to update directory tree');

    await plugin.stateService.runExclusive('clear', async () => {
        command();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(builds, 1);
        assert.equal(Notice.messages.at(-1), 'Data clearing in progress');
    });
});

test('deleting a managed Shadow Note removes its reference from the index', async (t) => {
    const first = makeFileRecord(ID_A, {
        shadowNotePath: 'ShadowNotes/report.md',
    });
    const second = makeFileRecord(ID_B, {
        path: 'docs/other.pdf',
        shadowNotePath: 'ShadowNotes/other.md',
    });
    const { plugin, app, notes } = await setup(t, {
        records: [first, second],
    });

    app.vault.emit('delete', notes.get(first.shadowNotePath));
    await plugin.shadowNoteWatcher.waitForPendingDeletions();

    assert.deepEqual(lookup(plugin, ID_A), { kind: 'missing' });
    assert.equal(plugin.fileReferenceService.resolveFileId(ID_A), undefined);
    assert.equal(lookup(plugin, ID_B).kind, 'found');
    assert.equal(plugin.stateService.getFileRecords().length, 1);
});

test('unrelated note deletions leave the reference index unchanged', async (t) => {
    const record = makeFileRecord(ID_A);
    const { plugin, app } = await setup(t, { records: [record] });
    const referenceService = plugin.fileReferenceService;
    let rebuildCount = 0;
    const originalRebuild = referenceService.rebuildReferenceIndex.bind(referenceService);
    referenceService.rebuildReferenceIndex = (records) => {
        rebuildCount++;
        return originalRebuild(records);
    };

    app.vault.emit('delete', new TFile('Notes/unrelated.md'));
    await plugin.shadowNoteWatcher.waitForPendingDeletions();

    assert.equal(rebuildCount, 0);
    assert.equal(lookup(plugin, ID_A).kind, 'found');
});

test('clearUserData resets the reference index after persisted reset', async (t) => {
    const record = makeFileRecord(ID_A);
    const { plugin } = await setup(t, { records: [record] });
    assert.equal(lookup(plugin, ID_A).kind, 'found');

    await plugin.clearUserData();

    assert.deepEqual(plugin.stateService.getFileRecords(), []);
    assert.deepEqual(lookup(plugin, ID_A), { kind: 'missing' });
    assert.equal(plugin.fileReferenceService.resolveFileId(ID_A), undefined);
    assert.equal(plugin.stateService.isClearingData, false);
});

test('failed data reset leaves previously indexed records available', async (t) => {
    const record = makeFileRecord(ID_A);
    const { plugin } = await setup(t, { records: [record] });
    plugin.saveData = async () => {
        throw new Error('simulated reset failure');
    };

    await assert.rejects(plugin.clearUserData(), /simulated reset failure/);

    assert.equal(lookup(plugin, ID_A).kind, 'found');
    assert.equal(plugin.stateService.isClearingData, false);
});



const CODE_ROOT = NodeType.define({ id: 0, name: 'Document', top: true });
const CODE_NODE = NodeType.define({ id: 1, name: 'FencedCode' });

function makeCommandEditor(initial = '', { insideCode = false } = {}) {
    let value = initial;
    let focused = false;
    const editor = {
        getCursor() { return { line: 0, ch: value.length }; },
        getLine() { return value; },
        posToOffset(cursor) { return cursor.ch; },
        replaceSelection(insert) { value += insert; },
        focus() { focused = true; },
        get text() { return value; },
        get focused() { return focused; },
        setText(text) { value = text; },
    };
    if (insideCode) {
        const tree = new Tree(CODE_ROOT, [
            new Tree(CODE_NODE, [], [], value.length),
        ], [0], value.length);
        editor.cm = { state: { field: () => ({ tree }) } };
    }
    return editor;
}

function installAnimationFrame(t) {
    const frames = [];
    const originalWindow = globalThis.window;
    globalThis.window = {
        requestAnimationFrame(callback) {
            frames.push(callback);
            return frames.length;
        },
        // Keep the command timeout inert in integration tests.
        setTimeout: () => 1,
        clearTimeout() {},
    };
    t.after(() => {
        if (originalWindow === undefined) delete globalThis.window;
        else globalThis.window = originalWindow;
    });
    return frames;
}

test('registers FileReferenceSuggest and a conditional editor command', async (t) => {
    const { plugin } = await setup(t);
    assert.ok(plugin.editorSuggest);
    const command = plugin.registeredCommands?.find(item => item.id === 'insert-file-reference');
    assert.ok(command);
    assert.equal(typeof command.editorCheckCallback, 'function');
    assert.equal(command.editorCallback, undefined);
    assert.equal(command.name, 'File reference');
});

test('command availability checks do not modify text or open suggestions', async (t) => {
    const { plugin } = await setup(t);
    const command = plugin.registeredCommands.find(item => item.id === 'insert-file-reference');
    const frames = installAnimationFrame(t);
    const editor = makeCommandEditor('Before ');
    const ctx = { file: new TFile('Notes/test.md') };

    assert.equal(command.editorCheckCallback(true, editor, ctx), true);
    assert.equal(editor.text, 'Before ');
    assert.equal(frames.length, 0);
    assert.equal(plugin.editorSuggest.triggerCalls.length, 0);
});

test('command is unavailable inside code and does not insert on execution', async (t) => {
    const { plugin } = await setup(t);
    const command = plugin.registeredCommands.find(item => item.id === 'insert-file-reference');
    const frames = installAnimationFrame(t);
    const editor = makeCommandEditor('code', { insideCode: true });
    const ctx = { file: new TFile('Notes/test.md') };

    assert.equal(command.editorCheckCallback(true, editor, ctx), false);
    assert.equal(command.editorCheckCallback(false, editor, ctx), false);
    assert.equal(editor.text, 'code');
    assert.equal(frames.length, 0);
    assert.equal(plugin.editorSuggest.triggerCalls.length, 0);
});

test('command inserts triple pipes and explicitly opens suggestions', async (t) => {
    const record = makeFileRecord(ID_A);
    const { plugin } = await setup(t, { records: [record] });
    const command = plugin.registeredCommands.find(item => item.id === 'insert-file-reference');
    const frames = installAnimationFrame(t);
    const editor = makeCommandEditor('Before ');
    const ctx = { file: new TFile('Notes/test.md') };

    assert.equal(command.editorCheckCallback(false, editor, ctx), true);
    assert.equal(editor.text, 'Before |||');
    assert.equal(frames.length, 1);
    assert.equal(plugin.editorSuggest.isOpen, false);
    frames[0]();
    assert.equal(editor.focused, true);
    assert.equal(plugin.editorSuggest.isOpen, true);
    assert.equal(plugin.editorSuggest.triggerCalls[0].explicit, true);
    assert.deepEqual(plugin.editorSuggest.lastSuggestions.map(item => item.id), [ID_A]);
});

test('invalid trigger at the next frame cannot open search results', async (t) => {
    const { plugin } = await setup(t);
    const command = plugin.registeredCommands.find(item => item.id === 'insert-file-reference');
    const frames = installAnimationFrame(t);
    const editor = makeCommandEditor('');
    const ctx = { file: new TFile('Notes/test.md') };

    assert.equal(command.editorCheckCallback(false, editor, ctx), true);
    assert.equal(frames.length, 1);

    // Simulate another editor update between command execution and its frame.
    editor.setText('||');
    frames[0]();
    assert.equal(editor.focused, true);
    assert.equal(plugin.editorSuggest.triggerCalls.length, 1);
    assert.equal(plugin.editorSuggest.isOpen, false);
});

function makeMultilineCommandEditor(initial) {
    let value = initial;
    let line = value.split('\n').length - 1;
    let ch = value.split('\n').at(-1).length;
    let focused = false;

    return {
        getCursor: () => ({ line, ch }),
        getLine: (index) => value.split('\n')[index],
        lineCount: () => value.split('\n').length,
        replaceSelection(insert) {
            const lines = value.split('\n');
            const prefix = lines.slice(0, line).join('\n');
            const offset = (line === 0 ? 0 : prefix.length + 1) + ch;
            const afterInsertion = value.slice(0, offset) + insert;
            value = afterInsertion + value.slice(offset);
            line = afterInsertion.split('\n').length - 1;
            ch = afterInsertion.split('\n').at(-1).length;
        },
        focus() { focused = true; },
        get text() { return value; },
        get focused() { return focused; },
    };
}

test('command inserts a separating blank line directly below a Markdown table', async (t) => {
    const record = makeFileRecord(ID_A);
    const { plugin } = await setup(t, { records: [record] });
    const command = plugin.registeredCommands.find(item => item.id === 'insert-file-reference');
    const frames = installAnimationFrame(t);
    const editor = makeMultilineCommandEditor('| A | B |\n|---|---|\n| X | Y |\n');
    const ctx = { file: new TFile('Notes/test.md') };

    assert.equal(command.editorCheckCallback(false, editor, ctx), true);
    assert.equal(editor.text, '| A | B |\n|---|---|\n| X | Y |\n\n|||');
    assert.equal(frames.length, 1);
    frames.shift()();
    assert.equal(plugin.editorSuggest.isOpen, true);
    assert.deepEqual(plugin.editorSuggest.lastSuggestions.map(item => item.id), [ID_A]);
});

test('command does not add another blank line when already separated from a table', async (t) => {
    const { plugin } = await setup(t);
    const command = plugin.registeredCommands.find(item => item.id === 'insert-file-reference');
    installAnimationFrame(t);
    const editor = makeMultilineCommandEditor('| A | B |\n|---|---|\n| X | Y |\n\n');

    assert.equal(command.editorCheckCallback(false, editor, { file: null }), true);
    assert.equal(editor.text, '| A | B |\n|---|---|\n| X | Y |\n\n|||');
});

test('command inside a table cell does not insert a separating blank line', async (t) => {
    const { plugin } = await setup(t);
    const command = plugin.registeredCommands.find(item => item.id === 'insert-file-reference');
    installAnimationFrame(t);
    const editor = makeMultilineCommandEditor('| A | B |\n|---|---|\n| X | Y |');

    assert.equal(command.editorCheckCallback(false, editor, { file: null }), true);
    assert.equal(editor.text, '| A | B |\n|---|---|\n| X | Y ||||');
});


function attachCodeContext(editor) {
    editor.posToOffset = position =>
        editor.text.split('\n').slice(0, position.line)
            .reduce((sum, line) => sum + line.length + 1, 0) + position.ch;
    editor.cm = {
        state: {
            field: () => {
                const length = editor.text.length;
                return {
                    tree: new Tree(CODE_ROOT, [
                        new Tree(CODE_NODE, [], [], length),
                    ], [0], length),
                };
            },
        },
    };
    return editor;
}

test('file reference command opens suggestions inside a File Pilot tree fence', async t => {
    const record = makeFileRecord(ID_A, { path: 'docs/report.pdf' });
    const { plugin } = await setup(t, { records: [record] });
    const command = plugin.registeredCommands.find(
        item => item.id === 'insert-file-reference',
    );
    const frames = installAnimationFrame(t);
    const editor = attachCodeContext(makeMultilineCommandEditor([
        '```file-pilot-tree',
        '├── ',
    ].join('\n')));
    const ctx = { file: new TFile('Notes/test.md') };

    assert.equal(command.editorCheckCallback(true, editor, ctx), true);
    assert.equal(editor.text, '```file-pilot-tree\n├── ');
    assert.equal(command.editorCheckCallback(false, editor, ctx), true);
    assert.equal(editor.text, '```file-pilot-tree\n├── |||');
    assert.equal(frames.length, 1);

    frames[0]();
    assert.equal(plugin.editorSuggest.isOpen, true);
    assert.deepEqual(plugin.editorSuggest.lastSuggestions.map(item => item.id), [ID_A]);
});

test('file reference command remains disabled inside ordinary code fences', async t => {
    const { plugin } = await setup(t);
    const command = plugin.registeredCommands.find(
        item => item.id === 'insert-file-reference',
    );
    const frames = installAnimationFrame(t);
    const editor = attachCodeContext(makeMultilineCommandEditor([
        '```typescript',
        '├── ',
    ].join('\n')));
    const ctx = { file: new TFile('Notes/test.md') };

    assert.equal(command.editorCheckCallback(true, editor, ctx), false);
    assert.equal(command.editorCheckCallback(false, editor, ctx), false);
    assert.equal(editor.text, '```typescript\n├── ');
    assert.equal(frames.length, 0);
    assert.equal(plugin.editorSuggest.triggerCalls.length, 0);
});


test('updates Portal Tree annotations from Shadow Note metadata events', async t => {
    const first = makeFileRecord(ID_A, { shadowNotePath: 'ShadowNotes/first.md' });
    const second = makeFileRecord(ID_B, { path: 'other.pdf', shadowNotePath: 'ShadowNotes/second.md' });
    const { plugin, app, notes, contents } = await setup(t, { records: [first, second] });
    const notePath = (plugin.stateService.getProjectName() || 'PORTAL NOTE') + '.md';
    contents.set(first.shadowNotePath, '## File Summary\n\nInitial');
    contents.set(second.shadowNotePath, '## File Summary\n\nKeep this');
    assert.equal(await plugin.portalNoteService.createPortalNote(plugin.portalNoteService.buildCurrentPortalTree()), true);
    const original = contents.get(notePath);
    assert.ok(original.includes('|||@' + ID_A + '|||  # Initial'));
    assert.ok(original.includes('|||@' + ID_B + '|||  # Keep this'));
    let updates = 0;
    const originalUpdate = plugin.portalNoteService.updateFileSummaryAnnotation.bind(plugin.portalNoteService);
    plugin.portalNoteService.updateFileSummaryAnnotation = (...args) => {
        updates++;
        return originalUpdate(...args);
    };
    contents.set(first.shadowNotePath, '## File Summary\n\nRevised');
    app.metadataCache.emit('changed', notes.get(first.shadowNotePath));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(contents.get(notePath), original.replace('  # Initial', '  # Revised'));
    assert.equal(updates, 1);
    app.metadataCache.emit('changed', notes.get(first.shadowNotePath));
    app.metadataCache.emit('changed', notes.get(notePath));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(updates, 1);
    contents.set(first.shadowNotePath, '## File Summary\n');
    app.metadataCache.emit('changed', notes.get(first.shadowNotePath));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(contents.get(notePath), original.replace('  # Initial', ''));
    assert.equal(updates, 2);
});

test('initializes graph storage in the plugin directory without changing plugin data', async t => {
    const { plugin, root } = await setup(t);
    const before = structuredClone(plugin.testStoredData);
    const snapshot = { version: 1, nodes: [], relations: {} };

    await plugin.fileGraphStorage.saveGraph('Empty', snapshot);

    assert.deepEqual(await plugin.fileGraphStorage.loadGraph('Empty'), snapshot);
    assert.deepEqual(plugin.testStoredData, before);

    const graphPath = path.join(root, plugin.manifest.dir, 'graphs', 'Empty.json');
    assert.deepEqual(JSON.parse(await readFile(graphPath, 'utf8')), snapshot);
});

test('clearUserData permits an idle graph action dialog but rejects running graph operations', async t => {
    const record = makeFileRecord(ID_A);
    const { plugin, app } = await setup(t, { records: [record] });
    const container = new FakeElement();
    const leaf = {
        view: { containerEl: container },
        getViewState: () => ({ type: 'graph' }),
    };
    app.workspace.iterateAllLeaves = callback => callback(leaf);
    app.workspace.emit('layout-change');
    await new Promise(resolve => setImmediate(resolve));

    const toolbar = container.querySelector('.file-pilot-graph-status');
    assert.ok(toolbar);
    const save = toolbar.children.find(child =>
        child.children.some(span => span.icon === 'save'),
    );
    assert.ok(save);
    save.click();
    assert.equal(app.openModals.size, 1);

    assert.equal(plugin.stateService.activeOperation, null);
    for (const operation of ['save', 'rename', 'delete', 'edit']) {
        await plugin.stateService.runExclusive(operation, async () => {
            await assert.rejects(plugin.clearUserData(), {
                code: 'PLUGIN_OPERATION_IN_PROGRESS',
            });
            assert.equal(plugin.stateService.activeOperation, operation);
            assert.deepEqual(plugin.stateService.getFileRecords(), [record]);
        });
    }
    await plugin.clearUserData();
    assert.deepEqual(plugin.stateService.getFileRecords(), []);
    assert.equal(plugin.stateService.activeOperation, null);
    assert.equal(app.openModals.size, 1);
    [...app.openModals][0].close();
});

test('location graph build failure skips application and preserves completed synchronization stages', async t => {
    const { plugin } = await setup(t, { scannedFileNames: ['report.pdf'] });
    const failure = new Error('location build failed');
    plugin.fileGraphService.buildLocationGraph = () => {
        assert.equal(plugin.stateService.activeOperation, 'sync');
        throw failure;
    };
    plugin.fileGraphWorkflowService.applyGraphSnapshot = async () => assert.fail('Application must not run after build failure');
    const result = await plugin.syncFiles();
    assert.equal(result.scan.importedCount, 1);
    assert.deepEqual(result.portal, { status: 'created' });
    assert.deepEqual(result.graph, { status: 'failure', error: failure });
    assert.equal(plugin.stateService.getFileRecordCount(), 1);
    assert.equal(plugin.stateService.activeOperation, null);
});

test('dirty graph checks skip storage and capture even for unbound graphs', async t => {
    const { plugin } = await setup(t);
    plugin.fileGraphStorage.loadGraph = async () => assert.fail('Dirty check must not read storage');
    plugin.fileGraphService.captureGraph = async () => assert.fail('Dirty check must not capture notes');
    for (const name of ['File Location', 'Custom', null]) {
        await plugin.stateService.setGraphState(name, true);
        const before = structuredClone(plugin.testStoredData);
        assert.deepEqual(await plugin.fileGraphWorkflowService.checkActiveGraphChanges(), { status: 'changed', name });
        assert.deepEqual(plugin.testStoredData, before);
        assert.deepEqual(plugin.stateService.getGraphState(), { activeGraphName: name, graphDirty: true });
    }
});

test('clean unbound graph checks skip storage and capture', async t => {
    const { plugin } = await setup(t);
    await plugin.stateService.setGraphState(null, false);
    plugin.fileGraphStorage.loadGraph = async () => assert.fail('Unbound check must not read storage');
    plugin.fileGraphService.captureGraph = async () => assert.fail('Unbound check must not capture notes');
    const before = structuredClone(plugin.testStoredData);
    assert.deepEqual(await plugin.fileGraphWorkflowService.checkActiveGraphChanges(), { status: 'unbound' });
    assert.deepEqual(plugin.testStoredData, before);
});

test('clean bound graph checks load the saved snapshot and capture the correct scope', async t => {
    const { plugin, root, contents } = await setup(t);
    const saved = {
        version: 1,
        nodes: [{ path: 'Project.md' }, { path: 'ShadowNotes/A.md', fileId: ID_A }],
        relations: { 0: [1] },
    };
    await plugin.fileGraphStorage.saveDefaultGraph(saved);
    await plugin.fileGraphStorage.saveGraph('Custom', saved);
    const load = plugin.fileGraphStorage.loadGraph.bind(plugin.fileGraphStorage);
    const calls = [];
    plugin.fileGraphStorage.loadGraph = async name => {
        calls.push(['load', name]);
        assert.equal(plugin.stateService.activeOperation, 'sync');
        return load(name);
    };
    let current = saved;
    plugin.fileGraphService.captureGraph = async scope => {
        calls.push(['capture', scope]);
        assert.equal(plugin.stateService.activeOperation, 'sync');
        return current;
    };
    for (const [name, storageName, scope] of [
        ['File Location', 'File Location', 'location'],
        ['FILE LOCATION', 'File Location', 'location'],
        ['Custom', 'Custom', 'all'],
    ]) {
        await plugin.stateService.setGraphState(name, false);
        const before = structuredClone(plugin.testStoredData);
        const notesBefore = new Map(contents);
        const graphPath = path.join(root, plugin.manifest.dir, 'graphs', storageName + '.json');
        const bytes = await readFile(graphPath, 'utf8');
        for (const [snapshot, status] of [
            [saved, 'unchanged'],
            [{ ...saved, relations: { 1: [0] } }, 'changed'],
        ]) {
            current = snapshot;
            calls.length = 0;
            assert.deepEqual(
                await plugin.stateService.runExclusive('sync', () => plugin.fileGraphWorkflowService.checkActiveGraphChanges()),
                { status, name },
            );
            assert.deepEqual(calls, [['load', storageName], ['capture', scope]]);
            assert.equal(plugin.stateService.activeOperation, null);
            assert.deepEqual(plugin.stateService.getGraphState(), { activeGraphName: name, graphDirty: false });
            assert.deepEqual(plugin.testStoredData, before);
            assert.deepEqual(contents, notesBefore);
            assert.equal(await readFile(graphPath, 'utf8'), bytes);
        }
    }
});

test('clean graph check reports missing and corrupt snapshots without attempting capture', async t => {
    const { plugin, root } = await setup(t);
    const name = 'Custom';
    await plugin.stateService.setGraphState(name, false);
    const before = structuredClone(plugin.testStoredData);
    plugin.fileGraphService.captureGraph = async () => assert.fail('Failed load must not capture notes');
    const missing = await plugin.fileGraphWorkflowService.checkActiveGraphChanges();
    assert.equal(missing.status, 'failure');
    assert.equal(missing.name, name);
    assert.equal(missing.error.code, 'ENOENT');
    await plugin.fileGraphStorage.saveGraph(name, { version: 1, nodes: [], relations: {} });
    const graphPath = path.join(root, plugin.manifest.dir, 'graphs', name + '.json');
    for (const content of ['{bad json', '{"version":2,"nodes":[],"relations":{}}']) {
        await writeFile(graphPath, content, 'utf8');
        const result = await plugin.fileGraphWorkflowService.checkActiveGraphChanges();
        assert.equal(result.status, 'failure');
        assert.equal(result.name, name);
        assert.equal(result.error.code, 'FILE_GRAPH_SNAPSHOT_INVALID');
        assert.equal(await readFile(graphPath, 'utf8'), content);
    }
    assert.deepEqual(plugin.testStoredData, before);
});

test('graph check preserves capture and semantic comparison failures and leaves state unchanged', async t => {
    const { plugin } = await setup(t);
    const name = 'Custom';
    const saved = { version: 1, nodes: [], relations: {} };
    await plugin.fileGraphStorage.saveGraph(name, saved);
    await plugin.stateService.setGraphState(name, false);
    const before = structuredClone(plugin.testStoredData);
    const failure = new Error('capture failed');
    plugin.fileGraphService.captureGraph = async () => { throw failure; };
    assert.deepEqual(await plugin.fileGraphWorkflowService.checkActiveGraphChanges(), { status: 'failure', name, error: failure });
    plugin.fileGraphService.captureGraph = async () => ({
        version: 1,
        nodes: [{ path: 'A.md', fileId: ID_A }, { path: 'B.md', fileId: ID_A }],
        relations: { 0: [1] },
    });
    const ambiguous = await plugin.fileGraphWorkflowService.checkActiveGraphChanges();
    assert.equal(ambiguous.status, 'failure');
    assert.equal(ambiguous.name, name);
    assert.equal(ambiguous.error.code, 'FILE_GRAPH_SNAPSHOT_INVALID');
    assert.deepEqual(plugin.testStoredData, before);
    assert.deepEqual(plugin.stateService.getGraphState(), { activeGraphName: name, graphDirty: false });
    assert.deepEqual(await plugin.fileGraphStorage.loadGraph(name), saved);
});

test('sync holds its lock while waiting for a dirty default decision and cancels without writes', async t => {
    const { plugin, contents } = await setup(t, { scannedFileNames: ['report.pdf'] });
    await plugin.stateService.setGraphState('File Location', true);
    const before = structuredClone(plugin.testStoredData);
    const notes = new Map(contents);
    const gate = operationGate();
    plugin.fileGraphService.captureGraph = async () => assert.fail('Dirty flag bypasses capture');
    plugin.fileGraphStorage.loadGraph = async () => assert.fail('Dirty flag bypasses load');
    const running = plugin.syncFiles(async name => {
        assert.equal(name, 'File Location');
        assert.equal(plugin.stateService.activeOperation, 'sync');
        gate.markStarted();
        await gate.pending;
        return { action: 'cancel' };
    });
    try {
        await gate.started;
        assert.equal(plugin.stateService.activeOperation, 'sync');
        for (const operation of ['sync', 'clear', 'settings', 'portal', 'save', 'switch', 'rename', 'delete', 'create', 'edit']) {
            await assert.rejects(plugin.stateService.runExclusive(operation, async () => assert.fail('Competing operation ran')),
                { code: 'PLUGIN_OPERATION_IN_PROGRESS' });
        }
        assert.deepEqual(plugin.testStoredData, before);
        assert.deepEqual(contents, notes);
        gate.release();
        assert.deepEqual(await running, { status: 'cancelled' });
        assert.deepEqual(plugin.testStoredData, before);
        assert.deepEqual(contents, notes);
        assert.deepEqual(await plugin.fileGraphStorage.listGraphs(), []);
        assert.equal(plugin.stateService.activeOperation, null);
        assert.deepEqual(await plugin.syncFiles(), { status: 'cancelled' });
    } finally {
        gate.release();
        await running;
    }
});

test('sync saves a dirty default working graph as custom before scanning and preserves its relations', async t => {
    const { plugin } = await setup(t, { scannedFileNames: ['report.pdf'] });
    await plugin.stateService.setGraphState('File Location', true);
    const snapshot = { version: 1, nodes: [{ path: 'A.md' }, { path: 'B.md' }], relations: { 0: [1] } };
    const calls = [];
    plugin.fileGraphService.captureGraph = async scope => {
        assert.equal(scope, 'all');
        assert.equal(plugin.stateService.activeOperation, 'sync');
        assert.equal(plugin.stateService.getFileRecordCount(), 0);
        calls.push('capture');
        return snapshot;
    };
    const create = plugin.portalNoteService.createPortalNote.bind(plugin.portalNoteService);
    plugin.portalNoteService.createPortalNote = async tree => {
        assert.deepEqual(plugin.stateService.getGraphState(), { activeGraphName: 'Backup', graphDirty: false });
        assert.deepEqual(await plugin.fileGraphStorage.loadGraph('Backup'), snapshot);
        calls.push('portal');
        return create(tree);
    };
    plugin.fileGraphWorkflowService.applyGraphSnapshot = async () => assert.fail('Custom working graph must be preserved');
    const result = await plugin.syncFiles(async () => ({ action: 'save-as', name: 'Backup' }));
    assert.equal(result.status, 'completed');
    assert.equal(result.scan.importedCount, 1);
    assert.deepEqual(result.graph, { status: 'updated' });
    assert.deepEqual(calls, ['capture', 'portal']);
    assert.deepEqual(await plugin.fileGraphStorage.loadGraph('Backup'), snapshot);
    assert.equal(Object.keys((await plugin.fileGraphStorage.loadGraph('File Location')).relations).length, 1);
    assert.equal(plugin.stateService.activeOperation, null);
});

test('discard decision applies new default and clears dirty while preserving the operation lock', async t => {
    const { plugin } = await setup(t, { scannedFileNames: ['report.pdf'] });
    await plugin.stateService.setGraphState('File Location', true);
    plugin.fileGraphService.captureGraph = async () => assert.fail('Dirty discard must not capture');
    const apply = plugin.fileGraphWorkflowService.applyGraphSnapshot.bind(plugin.fileGraphWorkflowService);
    plugin.fileGraphWorkflowService.applyGraphSnapshot = async (snapshot, resolutionScope, coverageScope, name) => {
        assert.equal(plugin.stateService.activeOperation, 'sync');
        assert.equal(plugin.stateService.getGraphState().graphDirty, true);
        assert.deepEqual(await plugin.fileGraphStorage.loadGraph('File Location'), snapshot);
        assert.deepEqual([resolutionScope, coverageScope, name], ['location', 'location', 'File Location']);
        return apply(snapshot, resolutionScope, coverageScope, name);
    };
    const result = await plugin.syncFiles(async () => ({ action: 'discard' }));
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.graph, { status: 'updated' });
    assert.deepEqual(plugin.stateService.getGraphState(), { activeGraphName: 'File Location', graphDirty: false });
    assert.equal(plugin.stateService.activeOperation, null);
});

test('sync preflight failure aborts before scanning and releases lock', async t => {
    const { plugin, contents } = await setup(t, { scannedFileNames: ['report.pdf'] });
    await plugin.stateService.setGraphState('File Location', false);
    const before = structuredClone(plugin.testStoredData);
    const notes = new Map(contents);
    await assert.rejects(plugin.syncFiles(), { code: 'ENOENT' });
    assert.deepEqual(plugin.testStoredData, before);
    assert.deepEqual(contents, notes);
    assert.equal(plugin.stateService.activeOperation, null);
    await plugin.stateService.setGraphState('File Location', true);
    const failure = new Error('resolver failure');
    await assert.rejects(plugin.syncFiles(async () => { throw failure; }), error => error === failure);
    assert.equal(plugin.stateService.getFileRecordCount(), 0);
    assert.equal(plugin.stateService.activeOperation, null);
});
