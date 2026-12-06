
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJiti } from 'jiti';
import { makePluginData } from '../factories/plugin-data.mjs';

const jiti = createJiti(import.meta.url);
const { FileGraphWorkflowService } = await jiti.import('../../src/core/file-graph-workflow-service.ts');
const { FileGraphStorage } = await jiti.import('../../src/data/file-graph-storage.ts');
const { PluginStateService } = await jiti.import('../../src/data/plugin-state-service.ts');

const DEFAULT = 'File Location';
const empty = { version: 1, nodes: [], relations: {} };
const old = {
    version: 1,
    nodes: [{ path: 'Project.md' }, { path: 'A.md', fileId: 'a' }],
    relations: { 0: [1] },
};
const next = { ...old, relations: { 1: [0] } };
const complete = {
    ...next,
    nodes: [...next.nodes, { path: 'Ordinary.md' }],
    relations: { 1: [0, 2], 2: [1] },
};

async function fixture(t, name = DEFAULT, dirty = false) {
    const directory = await mkdtemp(join(tmpdir(), 'file-pilot-workflow-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const storage = new FileGraphStorage(directory);
    await storage.saveDefaultGraph(old);
    await storage.saveGraph('Custom', complete);
    const calls = [];
    let persisted = makePluginData({ activeGraphName: name, graphDirty: dirty });
    const adapter = {
        loadData: async () => structuredClone(persisted),
        saveData: async data => {
            calls.push(['state', data.graphData.activeGraphName, data.graphData.graphDirty]);
            persisted = structuredClone(data);
        },
    };
    const state = new PluginStateService(adapter);
    await state.load();
    const tree = { children: [] };
    const plan = { portalPath: 'Project.md', snapshot: next };
    const graph = {
        captureGraph: async scope => {
            calls.push(['capture', scope]);
            return scope === 'all' ? complete : old;
        },
        buildLocationGraph: value => {
            assert.strictEqual(value, tree);
            calls.push(['build']);
            return plan;
        },
        applyLocationGraph: async value => {
            assert.strictEqual(value, plan);
            calls.push(['apply']);
            return { updatedNoteCount: 1, unchangedNoteCount: 0 };
        },
    };
    for (const key of ['loadGraph', 'saveGraph', 'saveDefaultGraph', 'assertGraphNameAvailable']) {
        const original = storage[key].bind(storage);
        storage[key] = async (...args) => {
            calls.push([key, ...args]);
            return original(...args);
        };
    }
    const service = new FileGraphWorkflowService(graph, storage, state);
    return { directory, storage, calls, adapter, state, graph, tree, plan, service,
        persisted: () => structuredClone(persisted) };
}

function assertState(f, name, dirty) {
    assert.deepEqual(f.state.getGraphState(), { activeGraphName: name, graphDirty: dirty });
    assert.equal(f.persisted().graphData.activeGraphName, name);
    assert.equal(f.persisted().graphData.graphDirty, dirty);
}

test('preparation preserves custom and dirty unbound working graphs without any graph reads', async t => {
    const f = await fixture(t);
    for (const [name, dirty] of [['Custom', false], ['Custom', true], [null, true]]) {
        await f.state.setGraphState(name, dirty);
        f.calls.length = 0;
        const result = await f.service.prepareLocationGraphSync(async () => assert.fail('No decision needed'));
        assert.deepEqual(result, { status: 'ready', shouldApply: false });
        assert.deepEqual(f.calls, []);
        assertState(f, name, dirty);
    }
});

test('clean default preparation compares the old baseline before any writes', async t => {
    const f = await fixture(t, 'FILE LOCATION');
    assert.deepEqual(await f.service.prepareLocationGraphSync(async () => assert.fail('No decision needed')),
        { status: 'ready', shouldApply: true });
    assert.deepEqual(f.calls, [['loadGraph', DEFAULT], ['capture', 'location']]);
    assertState(f, 'FILE LOCATION', false);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), old);
});

test('dirty default preparation requests a decision without loading or comparing snapshots', async t => {
    const f = await fixture(t, DEFAULT, true);
    const resolver = action => async name => {
        assert.equal(name, DEFAULT);
        assert.deepEqual(f.calls, []);
        return { action };
    };
    assert.deepEqual(await f.service.prepareLocationGraphSync(), { status: 'cancelled' });
    assert.deepEqual(await f.service.prepareLocationGraphSync(resolver('cancel')), { status: 'cancelled' });
    assert.deepEqual(await f.service.prepareLocationGraphSync(resolver('discard')), { status: 'ready', shouldApply: true });
    assert.deepEqual(f.calls, []);
    assertState(f, DEFAULT, true);
});

test('clean default with external relation changes requests a decision without changing state', async t => {
    const f = await fixture(t);
    f.graph.captureGraph = async scope => {
        assert.equal(scope, 'location');
        f.calls.push(['capture', scope]);
        return next;
    };
    assert.deepEqual(await f.service.prepareLocationGraphSync(async name => {
        assert.equal(name, DEFAULT);
        assert.deepEqual(f.calls, [['loadGraph', DEFAULT], ['capture', 'location']]);
        return { action: 'cancel' };
    }), { status: 'cancelled' });
    assertState(f, DEFAULT, false);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), old);
});

test('initialization checks existing scoped relations and protects them before applying', async t => {
    const f = await fixture(t, null);
    assert.deepEqual(await f.service.prepareLocationGraphSync(), { status: 'cancelled' });
    assert.deepEqual(f.calls, [['capture', 'location']]);
    assert.deepEqual(await f.service.prepareLocationGraphSync(async name => {
        assert.equal(name, null);
        return { action: 'discard' };
    }), { status: 'ready', shouldApply: true });
    f.graph.captureGraph = async scope => {
        assert.equal(scope, 'location');
        return empty;
    };
    assert.deepEqual(await f.service.prepareLocationGraphSync(async () => assert.fail('Empty graph is safe')),
        { status: 'ready', shouldApply: true });
    assertState(f, null, false);
});

test('save-as captures all relations, validates the name twice and activates the new custom graph', async t => {
    const f = await fixture(t, DEFAULT, true);
    assert.deepEqual(await f.service.prepareLocationGraphSync(async () => ({ action: 'save-as', name: 'Backup' })),
        { status: 'ready', shouldApply: false });
    assert.deepEqual(f.calls, [
        ['assertGraphNameAvailable', 'Backup'], ['capture', 'all'],
        ['assertGraphNameAvailable', 'Backup'], ['saveGraph', 'Backup', complete],
        ['state', 'Backup', false],
    ]);
    assertState(f, 'Backup', false);
    assert.deepEqual(await f.storage.loadGraph('Backup'), complete);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), old);
    assert.deepEqual(await f.storage.loadGraph('Custom'), complete);
});

test('save-as refuses invalid, reserved and existing names before capture', async t => {
    const f = await fixture(t, DEFAULT, true);
    for (const [name, code] of [
        ['bad/name', 'FILE_GRAPH_NAME_INVALID'],
        ['file location', 'FILE_GRAPH_DEFAULT_PROTECTED'],
        ['custom', 'FILE_GRAPH_NAME_EXISTS'],
    ]) {
        f.calls.length = 0;
        await assert.rejects(f.service.prepareLocationGraphSync(async () => ({ action: 'save-as', name })), { code });
        assert.deepEqual(f.calls, [['assertGraphNameAvailable', name]]);
        assertState(f, DEFAULT, true);
    }
});

test('save-as rechecks name availability after capture and never replaces an existing graph', async t => {
    const f = await fixture(t, DEFAULT, true);
    f.graph.captureGraph = async scope => {
        assert.equal(scope, 'all');
        await f.storage.saveGraph('Backup', old);
        return complete;
    };
    await assert.rejects(f.service.prepareLocationGraphSync(async () => ({ action: 'save-as', name: 'Backup' })),
        { code: 'FILE_GRAPH_NAME_EXISTS' });
    assertState(f, DEFAULT, true);
    assert.deepEqual(await f.storage.loadGraph('Backup'), old);
});

test('preparation propagates missing, corrupt, capture and resolver failures without writes', async t => {
    const f = await fixture(t);
    const file = join(f.directory, DEFAULT + '.json');
    await rm(file);
    await assert.rejects(f.service.prepareLocationGraphSync(), { code: 'ENOENT' });
    assert.deepEqual(f.calls, [['loadGraph', DEFAULT]]);
    await writeFile(file, '{bad json');
    f.calls.length = 0;
    await assert.rejects(f.service.prepareLocationGraphSync(), { code: 'FILE_GRAPH_SNAPSHOT_INVALID' });
    assert.deepEqual(f.calls, [['loadGraph', DEFAULT]]);
    await f.storage.saveDefaultGraph(old);
    const failure = new Error('capture failed');
    f.graph.captureGraph = async () => { throw failure; };
    await assert.rejects(f.service.prepareLocationGraphSync(), error => error === failure);
    await f.state.setGraphState(null, false);
    await assert.rejects(f.service.prepareLocationGraphSync(), error => error === failure);
    await f.state.setGraphState(DEFAULT, true);
    await assert.rejects(f.service.prepareLocationGraphSync(async () => { throw failure; }), error => error === failure);
    assertState(f, DEFAULT, true);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), old);
});

test('save-as failure stops preparation and never changes active graph before storage succeeds', async t => {
    const f = await fixture(t, DEFAULT, true);
    const failure = new Error('save failed');
    f.storage.saveGraph = async () => { throw failure; };
    await assert.rejects(f.service.prepareLocationGraphSync(async () => ({ action: 'save-as', name: 'Backup' })), error => error === failure);
    assertState(f, DEFAULT, true);
    await assert.rejects(f.storage.loadGraph('Backup'), { code: 'ENOENT' });
});

test('save-as state failure retains saved custom snapshot but does not approve synchronization', async t => {
    const f = await fixture(t, DEFAULT, true);
    const failure = new Error('state failed');
    f.adapter.saveData = async () => { throw failure; };
    await assert.rejects(f.service.prepareLocationGraphSync(async () => ({ action: 'save-as', name: 'Backup' })), error => error === failure);
    assertState(f, DEFAULT, true);
    assert.deepEqual(await f.storage.loadGraph('Backup'), complete);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), old);
});

test('location synchronization saves only the default snapshot while preserving custom and unbound dirty states', async t => {
    const f = await fixture(t);
    for (const [name, dirty] of [['Custom', false], ['Custom', true], [null, true]]) {
        await f.state.setGraphState(name, dirty);
        f.calls.length = 0;
        const changed = name === 'Custom' && !dirty;
        assert.deepEqual(await f.service.syncLocationGraph(f.tree, false), { status: changed ? 'updated' : 'unchanged' });
        assert.deepEqual(f.calls, changed
            ? [['build'], ['loadGraph', DEFAULT], ['saveDefaultGraph', next]]
            : [['build'], ['loadGraph', DEFAULT]]);
        assertState(f, name, dirty);
        assert.deepEqual(await f.storage.loadGraph(DEFAULT), next);
        assert.deepEqual(await f.storage.loadGraph('Custom'), complete);
    }
});

test('location synchronization marks dirty before saving, applies the same plan and clears dirty last', async t => {
    const f = await fixture(t, null);
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, true), { status: 'updated' });
    assert.deepEqual(f.calls, [
        ['build'], ['loadGraph', DEFAULT], ['state', null, true], ['saveDefaultGraph', next], ['apply'], ['state', DEFAULT, false],
    ]);
    assertState(f, DEFAULT, false);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), next);
    f.graph.applyLocationGraph = async () => ({ updatedNoteCount: 0, unchangedNoteCount: 2 });
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, true), { status: 'unchanged' });
    assertState(f, DEFAULT, false);
});

test('build or dirty persistence failure prevents default snapshot replacement and graph application', async t => {
    const f = await fixture(t);
    const failure = new Error('failed');
    const build = f.graph.buildLocationGraph;
    f.graph.buildLocationGraph = () => { throw failure; };
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, true), { status: 'failure', error: failure });
    assert.deepEqual(f.calls, []);
    assertState(f, DEFAULT, false);
    f.graph.buildLocationGraph = build;
    f.adapter.saveData = async () => { throw failure; };
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, true), { status: 'failure', error: failure });
    assert.deepEqual(f.calls, [['build'], ['loadGraph', DEFAULT]]);
    assertState(f, DEFAULT, false);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), old);
});

test('default snapshot save failure leaves the active graph dirty and never applies the plan', async t => {
    const f = await fixture(t);
    const failure = new Error('storage failed');
    f.storage.saveDefaultGraph = async () => { throw failure; };
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, true), { status: 'failure', error: failure });
    assert.deepEqual(f.calls, [['build'], ['loadGraph', DEFAULT], ['state', DEFAULT, true]]);
    assertState(f, DEFAULT, true);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), old);
});

test('apply failure or final state persistence failure leaves the new baseline and conservative dirty state', async t => {
    const f = await fixture(t, null);
    const failure = new Error('apply failed');
    const apply = f.graph.applyLocationGraph;
    f.graph.applyLocationGraph = async () => { throw failure; };
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, true), { status: 'failure', error: failure });
    assertState(f, null, true);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), next);
    f.graph.applyLocationGraph = apply;
    const saveData = f.adapter.saveData;
    f.adapter.saveData = async data => {
        if (!data.graphData.graphDirty) throw failure;
        return saveData(data);
    };
    await f.state.setGraphState(DEFAULT, true);
    f.calls.length = 0;
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, true), { status: 'failure', error: failure });
    assert.deepEqual(f.calls, [['build'], ['loadGraph', DEFAULT], ['apply']]);
    assertState(f, DEFAULT, true);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), next);
});

test('save-only failure preserves the active custom state without dirty marking or application', async t => {
    const f = await fixture(t, 'Custom', false);
    const failure = new Error('storage failed');
    f.storage.saveDefaultGraph = async () => { throw failure; };
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, false), { status: 'failure', error: failure });
    assert.deepEqual(f.calls, [['build'], ['loadGraph', DEFAULT]]);
    assertState(f, 'Custom', false);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), old);
});

test('unchanged snapshot still applies approved working relations without rewriting JSON', async t => {
    const f = await fixture(t, DEFAULT, true);
    await f.storage.saveDefaultGraph(next);
    f.calls.length = 0;
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, true), { status: 'updated' });
    assert.deepEqual(f.calls, [['build'], ['loadGraph', DEFAULT], ['apply'], ['state', DEFAULT, false]]);
    assertState(f, DEFAULT, false);
});

test('missing and corrupt default snapshots are regenerated after successful preparation', async t => {
    const f = await fixture(t, 'Custom', true);
    const file = join(f.directory, DEFAULT + '.json');
    for (const corrupt of [false, true]) {
        if (corrupt) await writeFile(file, '{invalid');
        else await rm(file);
        assert.deepEqual(await f.service.prepareLocationGraphSync(), { status: 'ready', shouldApply: false });
        f.calls.length = 0;
        assert.deepEqual(await f.service.syncLocationGraph(f.tree, false), { status: 'updated' });
        assert.deepEqual(f.calls, [['build'], ['loadGraph', DEFAULT], ['saveDefaultGraph', next]]);
        assert.deepEqual(await f.storage.loadGraph(DEFAULT), next);
        assertState(f, 'Custom', true);
    }
});

test('unexpected snapshot read error prevents writing or applying the default graph', async t => {
    const f = await fixture(t);
    const error = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    f.storage.loadGraph = async () => { throw error; };
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, true), { status: 'failure', error });
    assert.deepEqual(f.calls, [['build']]);
    assertState(f, DEFAULT, false);
});

test('snapshot path changes are persisted even when managed node relationships match', async t => {
    const f = await fixture(t, 'Custom');
    f.plan.snapshot = { ...old, nodes: [old.nodes[0], { ...old.nodes[1], path: 'Moved.md' }] };
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, false), { status: 'updated' });
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), f.plan.snapshot);
    assertState(f, 'Custom', false);
});
