import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createJiti } from 'jiti';
import { FakeElement } from '../fakes/obsidian-view.mjs';
import { Notice } from '../fakes/obsidian-plugin.mjs';
import { makePluginData } from '../factories/plugin-data.mjs';
import { createFakeDataAdapter } from '../fakes/index.mjs';

const jiti = createJiti(import.meta.url, {
    alias: {
        obsidian: fileURLToPath(new URL('../fakes/obsidian-plugin.mjs', import.meta.url)),
    },
});
const { FileGraphStatusBars } = await jiti.import('../../src/ui/file-graph-status-bar.ts');
const { FileGraphStorage } = await jiti.import('../../src/data/file-graph-storage.ts');
const { FileGraphWorkflowService } = await jiti.import('../../src/core/file-graph-workflow-service.ts');
const { PluginStateService } = await jiti.import('../../src/data/plugin-state-service.ts');
const { en } = await jiti.import('../../src/i18n/locales/en.ts');

const snapshot = {
    version: 1,
    nodes: [{ path: 'A.md' }, { path: 'B.md' }],
    relations: { 0: [1] },
};

function graphLeaf(type = 'graph') {
    return {
        view: { containerEl: new FakeElement() },
        getViewState: () => ({ type }),
    };
}

function descendants(element, predicate) {
    return element.children.flatMap(child => [
        ...(predicate(child) ? [child] : []),
        ...descendants(child, predicate),
    ]);
}

function byClass(element, cls) {
    const result = element.querySelector('.' + cls);
    assert.ok(result, 'Missing element: ' + cls);
    return result;
}

function button(element, text) {
    const result = descendants(element, child =>
        child.tag === 'button' && (child.text === text ||
            child.children.some(span => span.text === text)),
    )[0];
    assert.ok(result, 'Missing button: ' + text);
    return result;
}

function inputName(modal, name) {
    const input = descendants(modal.contentEl, child => child.tag === 'input')[0];
    assert.ok(input);
    input.value = name;
    input.dispatch('input');
}

function selector(leaf) {
    return byClass(leaf.view.containerEl, 'file-pilot-graph-selector');
}

function menu(leaf) {
    return byClass(leaf.view.containerEl, 'file-pilot-graph-menu');
}

async function until(predicate, message = 'Asynchronous operation did not complete') {
    const deadline = Date.now() + 3000;
    while (!predicate()) {
        assert.ok(Date.now() < deadline, message);
        await nextTurn();
    }
}

async function setup(t, { names = [], activeName = null, graphDirty = false } = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'file-pilot-graph-ui-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const storage = new FileGraphStorage(directory);
    for (const name of names) {
        if (name === 'File Location') {
            await storage.saveDefaultGraph(snapshot);
        } else {
            await storage.saveGraph(name, snapshot);
        }
    }

    const state = new PluginStateService(createFakeDataAdapter(
        makePluginData({ activeGraphName: activeName, graphDirty }),
    ));
    await state.load();

    const leaves = [graphLeaf(), graphLeaf(), graphLeaf('localgraph')];
    const listeners = new Map();
    const workspace = {
        on(event, callback) {
            const callbacks = listeners.get(event) ?? new Set();
            callbacks.add(callback);
            listeners.set(event, callbacks);
            return { off: () => callbacks.delete(callback) };
        },
        emit(event, ...args) {
            for (const callback of listeners.get(event) ?? []) callback(...args);
        },
        onLayoutReady(callback) { callback(); },
        iterateAllLeaves(callback) { leaves.forEach(callback); },
    };
    const app = { workspace, openModals: new Set() };
    const graphService = {
        captures: 0,
        async captureGraph(scope) {
            assert.equal(scope, 'all');
            this.captures++;
            return structuredClone(snapshot);
        },
    };
    const workflow = new FileGraphWorkflowService(graphService, storage, state);
    const bars = new FileGraphStatusBars(app, workflow, storage, state);
    bars.onload();
    t.after(() => bars.unload());
    Notice.messages.length = 0;
    await until(() => leaves.slice(0, 2).every(leaf =>
        leaf.view.containerEl.querySelector('.file-pilot-graph-selector'),
    ));
    if (activeName !== null) {
        await until(() => leaves.slice(0, 2).every(leaf =>
            selector(leaf).text === 'Current graph: ' + (activeName.toLowerCase() === 'file location' ? 'File Location' : activeName),
        ));
    }
    return { bars, storage, state, leaves, workspace, app, graphService };
}

async function openMenu(leaf) {
    selector(leaf).click();
    await until(() => menu(leaf).text !== en.graphLoading ||
        menu(leaf).children.length > 0);
    return menu(leaf);
}

async function menuAction(leaf, name, label) {
    const list = await openMenu(leaf);
    const row = descendants(list, element =>
        element.classes.has('file-pilot-graph-menu-row'),
    ).find(element => {
        const text = byClass(element, 'file-pilot-graph-menu-name').text;
        return text === name || text === '\u2713 ' + name;
    });
    assert.ok(row, 'Missing graph row: ' + name);
    const action = descendants(row, element => element.attributes['aria-label'] === label)[0];
    assert.ok(action);
    action.click();
}

function currentModal(app) {
    assert.equal(app.openModals.size, 1);
    return [...app.openModals][0];
}

test('mounts per-view toolbars, ignores local graphs, and removes closed views', async t => {
    const { bars, leaves, workspace } = await setup(t);
    const [first, second, local] = leaves;
    const firstRoot = first.view.containerEl;
    const secondRoot = second.view.containerEl;
    const firstDoc = firstRoot.ownerDocument;
    const firstOverlay = byClass(firstRoot, 'file-pilot-graph-overlay');

    assert.ok(byClass(secondRoot, 'file-pilot-graph-overlay'));
    assert.equal(local.view.containerEl.querySelector('.file-pilot-graph-overlay'), null);
    workspace.emit('layout-change');
    await nextTurn();
    assert.equal(byClass(firstRoot, 'file-pilot-graph-overlay'), firstOverlay);

    leaves.splice(0, 1);
    workspace.emit('layout-change');
    await nextTurn();
    assert.equal(firstRoot.querySelector('.file-pilot-graph-overlay'), null);
    assert.equal(firstRoot.classes.has('file-pilot-graph-host'), false);
    assert.equal(firstDoc.listenerCount('pointerdown'), 0);
    assert.equal(firstDoc.listenerCount('keydown'), 0);
    assert.ok(byClass(secondRoot, 'file-pilot-graph-overlay'));
    bars.unload();
    assert.equal(secondRoot.querySelector('.file-pilot-graph-overlay'), null);
});

test('recreates a moved toolbar in its new document and removes closed-window toolbars', async t => {
    const { leaves, workspace } = await setup(t);
    const [first, second] = leaves;
    const root = first.view.containerEl;
    const oldDoc = root.ownerDocument;
    const oldOverlay = byClass(root, 'file-pilot-graph-overlay');
    const newDoc = new FakeElement().ownerDocument;

    root.ownerDocument = newDoc;
    workspace.emit('window-open', {}, newDoc.defaultView);
    workspace.emit('layout-change');
    await nextTurn();

    const newOverlay = byClass(root, 'file-pilot-graph-overlay');
    assert.notEqual(newOverlay, oldOverlay);
    assert.equal(newOverlay.ownerDocument, newDoc);
    assert.equal(oldDoc.listenerCount('pointerdown'), 0);
    assert.equal(newDoc.listenerCount('pointerdown'), 1);

    workspace.emit('window-close', {}, newDoc.defaultView);
    await nextTurn();
    assert.equal(root.querySelector('.file-pilot-graph-overlay'), null);
    assert.equal(newDoc.listenerCount('pointerdown'), 0);
    assert.ok(byClass(second.view.containerEl, 'file-pilot-graph-overlay'));
});

test('shows only the empty message before any snapshots are saved', async t => {
    const { leaves } = await setup(t);
    const list = await openMenu(leaves[0]);
    assert.equal(byClass(list, 'file-pilot-graph-menu-empty').text, en.graphNoSavedGraphs);
    assert.equal(list.querySelector('.file-pilot-graph-menu-heading'), null);
    assert.equal(selector(leaves[0]).text, en.graphUnsaved);
});

test('saves, overwrites and saves as while refreshing both graph toolbars', async t => {
    const { leaves, app, storage, state, graphService } = await setup(t, { graphDirty: true });
    const [first, second] = leaves;
    button(first.view.containerEl, en.graphSave).click();
    let modal = currentModal(app);
    assert.equal(descendants(modal.contentEl, el => el.tag === 'select').length, 0);
    inputName(modal, 'Graph A');
    button(modal.contentEl, en.graphSave).click();
    await until(() => !state.isOperationInProgress && app.openModals.size === 0);
    await until(() => selector(second).text === 'Current graph: Graph A');
    assert.deepEqual(state.getGraphState(), { activeGraphName: 'Graph A', graphDirty: false });
    assert.deepEqual(await storage.loadGraph('Graph A'), snapshot);
    await state.markGraphDirty();

    button(second.view.containerEl, en.graphSave).click();
    modal = currentModal(app);
    assert.equal(descendants(modal.contentEl, el => el.tag === 'select')[0].value, 'overwrite');
    button(modal.contentEl, en.graphSave).click();
    await until(() => !state.isOperationInProgress && app.openModals.size === 0);
    assert.equal(graphService.captures, 2);
    assert.deepEqual(await storage.listGraphs(), ['Graph A']);
    assert.equal(state.getGraphState().graphDirty, false);
    await state.markGraphDirty();

    button(first.view.containerEl, en.graphSave).click();
    modal = currentModal(app);
    const select = descendants(modal.contentEl, el => el.tag === 'select')[0];
    select.value = 'new';
    select.dispatch('change');
    inputName(modal, 'Graph B');
    button(modal.contentEl, en.graphSave).click();
    await until(() => !state.isOperationInProgress && app.openModals.size === 0);
    await until(() => leaves.slice(0, 2).every(leaf => selector(leaf).text === 'Current graph: Graph B'));
    assert.deepEqual(await storage.listGraphs(), ['Graph A', 'Graph B']);
    assert.deepEqual(await storage.loadGraph('Graph A'), snapshot);
    assert.deepEqual(state.getGraphState(), { activeGraphName: 'Graph B', graphDirty: false });
    assert.equal(graphService.captures, 3);
});

test('renames current or inactive snapshots and deletes inactive snapshots without capturing relations', async t => {
    const { leaves, app, storage, state, graphService } = await setup(t, {
        names: ['Active', 'Other'], activeName: 'Active', graphDirty: true,
    });
    const [first, second] = leaves;
    await menuAction(first, 'Other', en.graphRename);
    let modal = currentModal(app);
    inputName(modal, 'Renamed other');
    button(modal.contentEl, en.graphRename).click();
    await until(() => !state.isOperationInProgress && app.openModals.size === 0);
    assert.deepEqual(state.getGraphState(), { activeGraphName: 'Active', graphDirty: true });

    await menuAction(second, 'Active', en.graphRename);
    modal = currentModal(app);
    inputName(modal, 'Current');
    button(modal.contentEl, en.graphRename).click();
    await until(() => !state.isOperationInProgress && app.openModals.size === 0);
    await until(() => selector(first).text === 'Current graph: Current');
    assert.deepEqual(await storage.loadGraph('Current'), snapshot);
    assert.deepEqual(state.getGraphState(), { activeGraphName: 'Current', graphDirty: true });

    await menuAction(first, 'Renamed other', en.graphDelete);
    modal = currentModal(app);
    button(modal.contentEl, en.graphDelete).click();
    await until(() => !state.isOperationInProgress && app.openModals.size === 0);
    assert.deepEqual(state.getGraphState(), { activeGraphName: 'Current', graphDirty: true });
    assert.deepEqual(await storage.listGraphs(), ['Current']);
    assert.equal(graphService.captures, 0);
});

test('delete refuses an active snapshot and rechecks the binding at confirmation time', async t => {
    const { leaves, app, storage, state, graphService } = await setup(t, {
        names: ['Active', 'Other'], activeName: 'Active', graphDirty: true,
    });
    const log = t.mock.method(console, 'error', () => {});
    const remove = storage.deleteGraph.bind(storage);
    let deletes = 0;
    storage.deleteGraph = async name => { deletes++; return remove(name); };
    for (const [target, activeName] of [['Other', 'Other']]) {
        await menuAction(leaves[0], target, en.graphDelete);
        const modal = currentModal(app);
        await state.setGraphState(activeName, false);
        const feedback = byClass(modal.contentEl, 'file-pilot-graph-action-feedback');
        button(modal.contentEl, en.graphDelete).click();
        await until(() => feedback.classes.has('is-error'));
        assert.equal(log.mock.calls.at(-1).arguments[1].code, 'FILE_GRAPH_ACTIVE_DELETE_PROTECTED');
        assert.equal(deletes, 0);
        assert.equal(state.activeOperation, null);
        assert.deepEqual(state.getGraphState(), { activeGraphName: activeName, graphDirty: false });
        assert.deepEqual(await storage.listGraphs(), ['Active', 'Other']);
        modal.close();
    }
    assert.equal(graphService.captures, 0);
});

test('delete rejects an active graph even when the requested name differs in case', async t => {
    const { bars, storage, state } = await setup(t, { names: ['Active'], activeName: 'Active' });
    const toolbar = [...bars.entries.values()][0].toolbar;
    await assert.rejects(
        state.runExclusive('delete', () => toolbar.executeAction({ kind: 'delete', name: 'ACTIVE' }, '', false)),
        { code: 'FILE_GRAPH_ACTIVE_DELETE_PROTECTED' },
    );
    assert.deepEqual(await storage.listGraphs(), ['Active']);
    assert.deepEqual(state.getGraphState(), { activeGraphName: 'Active', graphDirty: false });
    assert.equal(state.activeOperation, null);
});

test('inactive deletion holds the lock through storage removal without persisting graph state', async t => {
    const { leaves, app, storage, state, graphService } = await setup(t, {
        names: ['Active', 'Other'], activeName: 'Active', graphDirty: true,
    });
    const remove = storage.deleteGraph.bind(storage);
    let release;
    let entered = false;
    const pending = new Promise(resolve => { release = resolve; });
    storage.deleteGraph = async name => {
        assert.equal(name, 'Other');
        entered = true;
        await pending;
        return remove(name);
    };
    state.setGraphState = async () => assert.fail('Inactive deletion must not persist graph state');
    await menuAction(leaves[0], 'Other', en.graphDelete);
    const modal = currentModal(app);
    button(modal.contentEl, en.graphDelete).click();
    try {
        await until(() => entered);
        assert.equal(state.activeOperation, 'delete');
        assert.deepEqual(await storage.listGraphs(), ['Active', 'Other']);
        await assert.rejects(state.runExclusive('switch', async () => assert.fail('Concurrent switch must not run')),
            { code: 'PLUGIN_OPERATION_IN_PROGRESS' });
    } finally {
        release();
        await until(() => !state.isOperationInProgress && app.openModals.size === 0);
    }
    assert.deepEqual(await storage.listGraphs(), ['Active']);
    assert.deepEqual(state.getGraphState(), { activeGraphName: 'Active', graphDirty: true });
    assert.equal(graphService.captures, 0);
});

test('deletion of a missing inactive snapshot preserves the current graph state', async t => {
    const { leaves, app, storage, state } = await setup(t, {
        names: ['Active', 'Other'], activeName: 'Active',
    });
    t.mock.method(console, 'error', () => {});
    await menuAction(leaves[0], 'Other', en.graphDelete);
    const modal = currentModal(app);
    await storage.deleteGraph('Other');
    const feedback = byClass(modal.contentEl, 'file-pilot-graph-action-feedback');
    button(modal.contentEl, en.graphDelete).click();
    await until(() => feedback.classes.has('is-error'));
    assert.ok(feedback.text.includes(en.graphMissing.replace('{name}', 'Other')));
    assert.deepEqual(await storage.listGraphs(), ['Active']);
    assert.deepEqual(state.getGraphState(), { activeGraphName: 'Active', graphDirty: false });
    assert.equal(state.activeOperation, null);
    modal.close();
});

test('blocks simultaneous dialogs and duplicate submissions, including while a view closes', async t => {
    const { state, leaves, app, workspace, graphService } = await setup(t);
    const [first, second] = leaves;
    let finishCapture;
    graphService.captureGraph = () => {
        graphService.captures++;
        return new Promise(resolve => { finishCapture = resolve; });
    };
    button(first.view.containerEl, en.graphSave).click();
    const modal = currentModal(app);
    button(second.view.containerEl, en.graphSave).click();
    assert.equal(currentModal(app), modal);
    assert.equal(state.activeOperation, null);
    assert.equal(Notice.messages.at(-1), en.graphActionAlreadyOpen);
    inputName(modal, 'Pending');
    const save = button(modal.contentEl, en.graphSave);
    save.click();
    save.click();
    await until(() => typeof finishCapture === 'function');
    assert.equal(graphService.captures, 1);
    modal.close();
    assert.equal(modal.isOpen, true);

    leaves.shift();
    workspace.emit('layout-change');
    await nextTurn();
    assert.equal(modal.isOpen, false);
    assert.equal(state.activeOperation, 'save');
    await assert.rejects(state.runExclusive('clear', async () => assert.fail('Clearing must not run')), {
        code: 'PLUGIN_OPERATION_IN_PROGRESS',
    });
    button(second.view.containerEl, en.graphSave).click();
    assert.equal(app.openModals.size, 0);
    assert.equal(Notice.messages.at(-1), en.pluginOperationInProgress);
    finishCapture(snapshot);
    await until(() => !state.isOperationInProgress && app.openModals.size === 0);
    await until(() => selector(second).text === 'Current graph: Pending');
    button(second.view.containerEl, en.graphSave).click();
    assert.ok(currentModal(app));
    currentModal(app).close();
    assert.equal(state.activeOperation, null);
    assert.equal(app.openModals.size, 0);
});

test('rejects graph action dialogs during data clearing', async t => {
    const { leaves, app, state } = await setup(t, {
        names: ['Active'], activeName: 'Active',
    });
    await state.runExclusive('clear', async () => {
        button(leaves[0].view.containerEl, en.graphSave).click();
        assert.equal(app.openModals.size, 0);
        assert.equal(Notice.messages.at(-1), en.clearInProgress);
        await menuAction(leaves[1], 'Active', en.graphRename);
        assert.equal(app.openModals.size, 0);
        assert.equal(state.activeOperation, 'clear');
    });
    button(leaves[0].view.containerEl, en.graphSave).click();
    assert.ok(currentModal(app));
});

test('shows errors in the action row and permits retry after a rejected name', async t => {
    const { state, leaves, app, storage, graphService } = await setup(t, {
        names: ['Existing'],
    });
    button(leaves[0].view.containerEl, en.graphSave).click();
    const modal = currentModal(app);
    inputName(modal, 'existing');
    const save = button(modal.contentEl, en.graphSave);
    const feedback = byClass(modal.contentEl, 'file-pilot-graph-action-feedback');
    save.click();
    await until(() => feedback.classes.has('is-error'));
    assert.equal(feedback.text, en.graphNameExists);
    assert.equal(modal.isOpen, true);
    assert.equal(state.activeOperation, null);
    assert.equal(app.openModals.size, 1);
    assert.equal(graphService.captures, 0);
    inputName(modal, 'Different');
    save.click();
    await until(() => !state.isOperationInProgress && app.openModals.size === 0);
    assert.equal(feedback.classes.has('is-error'), false);
    assert.deepEqual(await storage.listGraphs(), ['Different', 'Existing']);
});

test('dialog submission rechecks the shared lock and refuses a stale overwrite target', async t => {
    const { leaves, app, state, storage, graphService } = await setup(t, {
        names: ['Active'], activeName: 'Active',
    });
    button(leaves[0].view.containerEl, en.graphSave).click();
    const modal = currentModal(app);
    const save = button(modal.contentEl, en.graphSave);
    const feedback = byClass(modal.contentEl, 'file-pilot-graph-action-feedback');
    assert.equal(state.activeOperation, null);
    for (const operation of ['sync', 'settings', 'portal', 'edit', 'clear']) {
        await state.runExclusive(operation, async () => {
            save.click();
            const expected = operation === 'clear' ? en.clearInProgress : en.pluginOperationInProgress;
            await until(() => feedback.text === expected);
            assert.equal(state.activeOperation, operation);
            assert.equal(graphService.captures, 0);
            assert.equal(modal.isOpen, true);
        });
    }
    await state.runExclusive('clear', () => state.resetAllData());
    save.click();
    await until(() => feedback.classes.has('is-error') && feedback.text.includes(en.graphActiveNameChanged));
    assert.equal(state.activeOperation, null);
    assert.deepEqual(await storage.loadGraph('Active'), snapshot);
    assert.equal(graphService.captures, 0);
    modal.close();
});

test('save and rename retain the lock through graph state persistence', async t => {
    const { leaves, app, state, storage, workspace } = await setup(t);
    const persist = state.setGraphState.bind(state);
    const cases = [
        { kind: 'save', label: en.graphSave, name: 'First', oldName: null },
        { kind: 'rename', label: en.graphRename, name: 'Renamed', oldName: 'First' },
    ];
    for (const { kind, label, name, oldName } of cases) {
        let release;
        let entered = false;
        const pending = new Promise(resolve => { release = resolve; });
        state.setGraphState = async (value, dirty) => {
            entered = true;
            assert.equal(value, name);
            assert.equal(dirty, false);
            await pending;
            return persist(value, dirty);
        };
        if (kind === 'save') {
            button(leaves[0].view.containerEl, label).click();
        } else {
            await menuAction(leaves[0], oldName, label);
        }
        const modal = currentModal(app);
        inputName(modal, name);
        button(modal.contentEl, label).click();
        try {
            await until(() => entered);
            assert.equal(state.activeOperation, kind);
            assert.equal(state.getActiveGraphName(), oldName);
            assert.deepEqual(await storage.listGraphs(), [name]);
            for (const operation of ['sync', 'clear', 'settings', 'portal', 'edit']) {
                await assert.rejects(
                    state.runExclusive(operation, async () => assert.fail('Conflicting action ran')),
                    { code: 'PLUGIN_OPERATION_IN_PROGRESS' },
                );
            }
        } finally {
            release();
            await until(() => !state.isOperationInProgress && app.openModals.size === 0);
        }
        const expected = 'Current graph: ' + name;
        await until(() => leaves.filter(leaf => leaf.getViewState().type === 'graph')
            .every(leaf => selector(leaf).text === expected));
        assert.deepEqual(state.getGraphState(), { activeGraphName: name, graphDirty: false });
        if (kind === 'rename') {
            const newLeaf = graphLeaf();
            leaves.push(newLeaf);
            workspace.emit('layout-change');
            await until(() => newLeaf.view.containerEl.querySelector('.file-pilot-graph-selector'));
            await until(() => selector(newLeaf).text === expected);
        }
    }
});

test('failed graph persistence releases the lock without changing any toolbar name', async t => {
    const { leaves, app, state, storage } = await setup(t, {
        names: ['Active'], activeName: 'Active', graphDirty: true,
    });
    const saveGraph = storage.saveGraph.bind(storage);
    storage.saveGraph = async () => { throw new Error('disk failure'); };
    button(leaves[0].view.containerEl, en.graphSave).click();
    const modal = currentModal(app);
    const mode = descendants(modal.contentEl, el => el.tag === 'select')[0];
    mode.value = 'new';
    mode.dispatch('change');
    inputName(modal, 'Failed');
    const save = button(modal.contentEl, en.graphSave);
    const feedback = byClass(modal.contentEl, 'file-pilot-graph-action-feedback');
    save.click();
    await until(() => feedback.classes.has('is-error'));
    assert.match(feedback.text, /disk failure/);
    assert.equal(state.activeOperation, null);
    assert.deepEqual(state.getGraphState(), { activeGraphName: 'Active', graphDirty: true });
    assert.deepEqual(await storage.listGraphs(), ['Active']);
    assert.ok(leaves.slice(0, 2).every(leaf => selector(leaf).text === 'Current graph: Active'));
    storage.saveGraph = saveGraph;
    save.click();
    await until(() => !state.isOperationInProgress && app.openModals.size === 0);
    await until(() => leaves.slice(0, 2).every(leaf => selector(leaf).text === 'Current graph: Failed'));
});

test('reports a saved snapshot with failed state persistence without clearing dirty flag', async t => {
    const { leaves, app, state, storage } = await setup(t, {
        names: ['Active'], activeName: 'Active', graphDirty: true,
    });
    const persist = state.setGraphState.bind(state);
    state.setGraphState = async () => { throw new Error('state write failed'); };
    button(leaves[0].view.containerEl, en.graphSave).click();
    const modal = currentModal(app);
    const mode = descendants(modal.contentEl, el => el.tag === 'select')[0];
    mode.value = 'new';
    mode.dispatch('change');
    inputName(modal, 'Saved copy');
    button(modal.contentEl, en.graphSave).click();
    await until(() => !state.isOperationInProgress && app.openModals.size === 0);
    assert.deepEqual(await storage.loadGraph('Saved copy'), snapshot);
    assert.deepEqual(state.getGraphState(), { activeGraphName: 'Active', graphDirty: true });
    assert.match(Notice.messages.at(-1), /failed to update the graph state/);
    assert.ok(leaves.slice(0, 2).every(leaf => selector(leaf).text === 'Current graph: Active'));
    state.setGraphState = persist;
});

test('saves a complete custom snapshot from the active default graph without overwriting it', async t => {
    const { leaves, app, storage, state, graphService } = await setup(t, {
        names: ['File Location'], activeName: 'File Location',
    });
    const full = {
        version: 1,
        nodes: [{ path: 'A.md' }, { path: 'B.md' }, { path: 'Ordinary.md' }],
        relations: { 0: [1, 2], 2: [1] },
    };
    graphService.captureGraph = async scope => {
        assert.equal(scope, 'all');
        assert.equal(state.activeOperation, 'save');
        graphService.captures++;
        return full;
    };
    button(leaves[0].view.containerEl, en.graphSave).click();
    const modal = currentModal(app);
    assert.equal(descendants(modal.contentEl, el => el.tag === 'select').length, 0);
    inputName(modal, 'Custom');
    button(modal.contentEl, en.graphSave).click();
    await until(() => !state.isOperationInProgress && app.openModals.size === 0);
    await until(() => selector(leaves[1]).text === 'Current graph: Custom');
    assert.equal(graphService.captures, 1);
    assert.deepEqual(await storage.loadGraph('Custom'), full);
    assert.deepEqual(await storage.loadGraph('File Location'), snapshot);
    assert.deepEqual(state.getGraphState(), { activeGraphName: 'Custom', graphDirty: false });
});

test('default graph warning and menu protection use the reserved name regardless of case', async t => {
    const { leaves, state, bars, app, graphService } = await setup(t, {
        names: ['File Location', 'Custom'], activeName: 'FILE LOCATION',
    });
    assert.equal(Notice.messages.filter(message => message === en.graphDefaultWarning).length, 2);
    const list = await openMenu(leaves[0]);
    const rows = descendants(list, el => el.classes.has('file-pilot-graph-menu-row'));
    const protectedRow = rows.find(row => byClass(row, 'file-pilot-graph-menu-name').text.endsWith('File Location'));
    assert.ok(protectedRow);
    assert.equal(byClass(protectedRow, 'file-pilot-graph-menu-protected').icon, 'lock');
    assert.equal(descendants(protectedRow, el => el.classes.has('file-pilot-graph-menu-action')).length, 0);
    assert.equal(byClass(list, 'file-pilot-graph-menu-warning').text, en.graphDefaultWarning);
    const customRow = rows.find(row => byClass(row, 'file-pilot-graph-menu-name').text === 'Custom');
    assert.equal(descendants(customRow, el => el.classes.has('file-pilot-graph-menu-action')).length, 2);
    button(leaves[0].view.containerEl, en.graphSave).click();
    const modal = currentModal(app);
    assert.equal(descendants(modal.contentEl, el => el.tag === 'select').length, 0);
    inputName(modal, 'file location');
    button(modal.contentEl, en.graphSave).click();
    await until(() => byClass(modal.contentEl, 'file-pilot-graph-action-feedback').text === en.graphDefaultProtected);
    assert.equal(graphService.captures, 0);
    modal.close();
    await state.setGraphState('Custom', false);
    bars.refresh();
    await until(() => selector(leaves[0]).text === 'Current graph: Custom');
    assert.equal(Notice.messages.filter(message => message === en.graphDefaultWarning).length, 2);
});

// Menu permissions are derived from the stored name, including case-insensitive bindings.
test('saved graph menu exposes only permitted actions and routes clicks to the owning window', async t => {
    const { bars, leaves, state } = await setup(t, {
        names: ['File Location', 'Active', 'Other'], activeName: 'Active',
    });
    const switchRequest = t.mock.method(bars, 'requestSwitch', async () => {});
    const createRequest = t.mock.method(bars, 'requestCreate', async () => {});
    const [first, second] = leaves;
    for (const binding of ['active', 'FILE LOCATION', null]) {
        await state.setGraphState(binding, true);
        bars.refresh();
        const expectedName = binding === 'active' ? 'Active' : binding === 'FILE LOCATION' ? 'File Location' : null;
        await until(() => leaves.slice(0, 2).every(leaf => selector(leaf).text ===
            (expectedName === null ? en.graphUnsaved : en.graphCurrentGraph.replace('{name}', expectedName))));
        const list = await openMenu(first);
        const rows = descendants(list, el => el.classes.has('file-pilot-graph-menu-row'));
        for (const name of ['File Location', 'Active', 'Other']) {
            const active = name === expectedName;
            const row = rows.find(el => byClass(el, 'file-pilot-graph-menu-name').text === (active ? '\u2713 ' + name : name));
            assert.ok(row, name);
            const nameButton = byClass(row, 'file-pilot-graph-menu-name');
            assert.equal(Boolean(nameButton.disabled), active);
            assert.equal(row.classes.has('is-active'), active);
            const actions = descendants(row, el => el.classes.has('file-pilot-graph-menu-action')).map(el => el.attributes['aria-label']);
            assert.deepEqual(actions, name === 'File Location' ? [] : active ? [en.graphRename] : [en.graphRename, en.graphDelete]);
            if (active) {
                const before = switchRequest.mock.callCount();
                nameButton.click();
                assert.equal(switchRequest.mock.callCount(), before);
            }
        }
        const target = expectedName === 'File Location' ? 'Other' : 'File Location';
        const targetRow = rows.find(el => byClass(el, 'file-pilot-graph-menu-name').text === target);
        byClass(targetRow, 'file-pilot-graph-menu-name').click();
        assert.equal(list.hidden, true);
        assert.deepEqual(switchRequest.mock.calls.at(-1).arguments, [target, first.view.containerEl.ownerDocument.defaultView]);
    }
    const list = await openMenu(second);
    const newButton = button(second.view.containerEl, en.graphNew);
    assert.equal(Boolean(newButton.disabled), false);
    newButton.click();
    assert.equal(list.hidden, true);
    assert.deepEqual(createRequest.mock.calls[0].arguments, [second.view.containerEl.ownerDocument.defaultView]);
    assert.equal(createRequest.mock.callCount(), 1);
});

test('recreated toolbar routes requests to its new document window', async t => {
    const { bars, leaves, workspace } = await setup(t, { names: ['Other'] });
    const request = t.mock.method(bars, 'requestCreate', async () => {});
    const root = leaves[0].view.containerEl;
    const newDoc = new FakeElement().ownerDocument;
    root.ownerDocument = newDoc;
    workspace.emit('layout-change');
    await nextTurn();
    button(root, en.graphNew).click();
    assert.deepEqual(request.mock.calls[0].arguments, [newDoc.defaultView]);
});
