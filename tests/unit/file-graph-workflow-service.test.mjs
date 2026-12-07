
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
    let snapshot = next;
    const graph = {
        captureGraph: async scope => {
            calls.push(['capture', scope]);
            return scope === 'all' ? complete : old;
        },
        buildLocationGraph: value => {
            assert.strictEqual(value, tree);
            calls.push(['build']);
            return snapshot;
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
    return { directory, storage, calls, adapter, state, graph, tree, service, setSnapshot: value => { snapshot = value; },
        persisted: () => structuredClone(persisted) };
}

function assertState(f, name, dirty) {
    assert.deepEqual(f.state.getGraphState(), { activeGraphName: name, graphDirty: dirty });
    assert.equal(f.persisted().graphData.activeGraphName, name);
    assert.equal(f.persisted().graphData.graphDirty, dirty);
}

// Use the real state service and stub only the graph operation boundaries.
async function applicationFixture(t, name = DEFAULT, dirty = false) {
    const f = await fixture(t, name, dirty);
    const source = { path: 'A.md' };
    const target = { path: 'Project.md' };
    const resolution = {
        resolvedNodes: new Map([[0, target], [1, source]]),
        missingNodes: [],
        conflictingNodes: [],
        extraNotePaths: ['Extra.md'],
        restorableRelations: [{ sourceIndex: 1, targetIndex: 0 }],
        skippedRelations: [],
        snapshotNodeCount: 2,
        vaultNoteCount: 3,
        scopeNoteCount: 3,
        totalRelationCount: 1,
    };
    const updatePlan = {
        updates: [{ note: source, previousLinks: undefined, nextLinks: ['[[Project]]'] }],
        unchangedNoteCount: 2,
    };
    f.graph.resolveGraphSnapshot = (snapshot, scope) => {
        f.calls.push(['resolve', snapshot, scope]);
        return resolution;
    };
    f.graph.buildGraphUpdatePlan = async (value, scope) => {
        assert.strictEqual(value, resolution);
        f.calls.push(['plan', scope]);
        return updatePlan;
    };
    f.graph.executeGraphUpdatePlan = async value => {
        assert.strictEqual(value, updatePlan);
        f.calls.push(['execute']);
        return {
            status: 'success',
            updatedNoteCount: updatePlan.updates.length,
            unchangedNoteCount: updatePlan.unchangedNoteCount,
        };
    };
    f.graph.rollbackGraphUpdates = async updates => {
        assert.strictEqual(updates, updatePlan.updates);
        f.calls.push(['rollback']);
        return [];
    };
    return { ...f, resolution, updatePlan };
}

test('unified application resolves and plans independently, persists dirty before writes and commits the target last', async t => {
    const f = await applicationFixture(t, 'Custom');
    const execute = f.graph.executeGraphUpdatePlan;
    f.graph.executeGraphUpdatePlan = async plan => {
        assertState(f, 'Custom', true);
        return execute(plan);
    };

    const result = await f.service.applyGraphSnapshot(next, 'location', 'all', DEFAULT);

    assert.deepEqual(result, {
        status: 'success', resolution: f.resolution, updatedNoteCount: 1, unchangedNoteCount: 2,
    });
    assert.strictEqual(result.resolution, f.resolution);
    assert.deepEqual(f.calls, [
        ['resolve', next, 'location'], ['plan', 'all'],
        ['state', 'Custom', true], ['execute'], ['state', DEFAULT, false],
    ]);
    assertState(f, DEFAULT, false);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), old);
    assert.deepEqual(await f.storage.loadGraph('Custom'), complete);
});

test('unified application marks partial recovery dirty for missing and conflicting nodes independently', async t => {
    for (const kind of ['missing', 'conflicting']) {
        const f = await applicationFixture(t, DEFAULT);
        const snapshot = {
            ...next,
            nodes: [...next.nodes, { path: kind === 'missing' ? 'Deleted.md' : 'Old-A.md', ...(kind === 'conflicting' ? { fileId: 'a' } : {}) }],
            relations: { 1: [0], 2: [0] },
        };
        f.resolution.snapshotNodeCount = 3;
        f.resolution.totalRelationCount = 2;
        f.resolution.skippedRelations = [{ sourceIndex: 2, targetIndex: 0 }];
        if (kind === 'missing') {
            f.resolution.missingNodes = [2];
        } else {
            f.resolution.conflictingNodes = [{ path: 'A.md', nodeIndices: [1, 2] }];
            f.resolution.resolvedNodes.delete(1);
            f.resolution.restorableRelations = [];
            f.resolution.skippedRelations.unshift({ sourceIndex: 1, targetIndex: 0 });
            f.updatePlan.updates[0].previousLinks = ['[[Project]]'];
            f.updatePlan.updates[0].nextLinks = [];
        }

        const result = await f.service.applyGraphSnapshot(snapshot, 'all', 'all', 'Custom');

        assert.deepEqual(result, {
            status: 'success', resolution: f.resolution, updatedNoteCount: 1, unchangedNoteCount: 2,
        });
        assert.deepEqual(f.calls, [
            ['resolve', snapshot, 'all'], ['plan', 'all'],
            ['state', DEFAULT, true], ['execute'], ['state', 'Custom', true],
        ]);
        assertState(f, 'Custom', true);
    }
});

test('unified application commits an empty update plan without marking the old graph dirty', async t => {
    const f = await applicationFixture(t, 'Custom');
    f.updatePlan.updates = [];
    f.updatePlan.unchangedNoteCount = 3;

    const result = await f.service.applyGraphSnapshot(next, 'location', 'location', DEFAULT);

    assert.deepEqual(result, {
        status: 'success', resolution: f.resolution, updatedNoteCount: 0, unchangedNoteCount: 3,
    });
    assert.deepEqual(f.calls, [
        ['resolve', next, 'location'], ['plan', 'location'], ['execute'], ['state', DEFAULT, false],
    ]);
    assertState(f, DEFAULT, false);
});

test('unified application leaves a new unbound graph dirty even when its update plan is empty', async t => {
    const f = await applicationFixture(t, 'Custom');
    Object.assign(f.resolution, {
        resolvedNodes: new Map(), restorableRelations: [], snapshotNodeCount: 0,
        totalRelationCount: 0, extraNotePaths: ['Project.md', 'A.md', 'Extra.md'],
    });
    f.updatePlan.updates = [];
    f.updatePlan.unchangedNoteCount = 3;

    assert.deepEqual(await f.service.applyGraphSnapshot(empty, 'all', 'all', null), {
        status: 'success', resolution: f.resolution, updatedNoteCount: 0, unchangedNoteCount: 3,
    });
    assert.deepEqual(f.calls, [
        ['resolve', empty, 'all'], ['plan', 'all'], ['execute'], ['state', null, true],
    ]);
    assertState(f, null, true);
});

test('unified application reports resolution and planning failures without writing or changing state', async t => {
    const f = await applicationFixture(t, 'Custom');
    const error = new Error('Preparation failed');
    const resolve = f.graph.resolveGraphSnapshot;
    f.graph.resolveGraphSnapshot = () => { throw error; };
    assert.deepEqual(await f.service.applyGraphSnapshot(next, 'all', 'all', DEFAULT), {
        status: 'failure', stage: 'prepare', error, rollbackFailures: [],
    });
    assert.deepEqual(f.calls, []);
    assertState(f, 'Custom', false);

    f.graph.resolveGraphSnapshot = resolve;
    f.graph.buildGraphUpdatePlan = async () => { throw error; };
    assert.deepEqual(await f.service.applyGraphSnapshot(next, 'all', 'all', DEFAULT), {
        status: 'failure', stage: 'prepare', error, resolution: f.resolution, rollbackFailures: [],
    });
    assert.deepEqual(f.calls, [['resolve', next, 'all']]);
    assertState(f, 'Custom', false);
});

test('unified application stops before note execution when dirty persistence fails', async t => {
    const f = await applicationFixture(t, 'Custom');
    const error = new Error('Dirty persistence failed');
    f.adapter.saveData = async data => {
        f.calls.push(['failedState', data.graphData.activeGraphName, data.graphData.graphDirty]);
        throw error;
    };

    assert.deepEqual(await f.service.applyGraphSnapshot(next, 'all', 'all', DEFAULT), {
        status: 'failure', stage: 'prepare', error, resolution: f.resolution, rollbackFailures: [],
    });
    assert.deepEqual(f.calls, [
        ['resolve', next, 'all'], ['plan', 'all'], ['failedState', 'Custom', true],
    ]);
    assertState(f, 'Custom', false);
});

test('unified application restores the original binding and dirty flag after a fully rolled back write failure', async t => {
    for (const [name, dirty] of [['Custom', false], [DEFAULT, true], [null, false]]) {
        const f = await applicationFixture(t, name, dirty);
        const error = new Error('Write failed');
        f.graph.executeGraphUpdatePlan = async plan => {
            assert.strictEqual(plan, f.updatePlan);
            assertState(f, name, true);
            f.calls.push(['execute']);
            return { status: 'failure', failedNotePath: 'A.md', error, rollbackFailures: [] };
        };

        assert.deepEqual(await f.service.applyGraphSnapshot(next, 'location', 'all', DEFAULT), {
            status: 'failure', stage: 'write', error, resolution: f.resolution,
            failedNotePath: 'A.md', rollbackFailures: [],
        });
        assert.deepEqual(f.calls, [
            ['resolve', next, 'location'], ['plan', 'all'],
            ...(dirty ? [] : [['state', name, true]]),
            ['execute'],
            ...(dirty ? [] : [['state', name, false]]),
        ]);
        assertState(f, name, dirty);
    }
});

test('unified application unbinds a graph after incomplete write rollback without rolling back twice', async t => {
    const f = await applicationFixture(t, 'Custom');
    const error = new Error('Write failed');
    const rollbackFailures = [{ path: 'A.md', error: new Error('Rollback failed') }];
    f.graph.executeGraphUpdatePlan = async () => {
        f.calls.push(['execute']);
        return { status: 'failure', failedNotePath: 'A.md', error, rollbackFailures };
    };

    assert.deepEqual(await f.service.applyGraphSnapshot(next, 'all', 'all', DEFAULT), {
        status: 'failure', stage: 'write', error, resolution: f.resolution,
        failedNotePath: 'A.md', rollbackFailures,
    });
    assert.deepEqual(f.calls, [
        ['resolve', next, 'all'], ['plan', 'all'], ['state', 'Custom', true],
        ['execute'], ['state', null, true],
    ]);
    assertState(f, null, true);
    assert.deepEqual(await f.storage.loadGraph('Custom'), complete);
});

test('unified application rolls back all written notes if final graph state persistence fails', async t => {
    const f = await applicationFixture(t, 'Custom');
    const error = new Error('Target state failed');
    const save = f.adapter.saveData;
    f.adapter.saveData = async data => {
        if (data.graphData.activeGraphName === DEFAULT) {
            f.calls.push(['failedState', DEFAULT, false]);
            throw error;
        }
        return save(data);
    };

    assert.deepEqual(await f.service.applyGraphSnapshot(next, 'location', 'all', DEFAULT), {
        status: 'failure', stage: 'state', error, resolution: f.resolution, rollbackFailures: [],
    });
    assert.deepEqual(f.calls, [
        ['resolve', next, 'location'], ['plan', 'all'], ['state', 'Custom', true],
        ['execute'], ['failedState', DEFAULT, false], ['rollback'], ['state', 'Custom', false],
    ]);
    assertState(f, 'Custom', false);
});

test('unified application unbinds the graph when final state persistence and note rollback both fail', async t => {
    const f = await applicationFixture(t, 'Custom');
    const error = new Error('Target state failed');
    const rollbackFailures = [{ path: 'A.md', error: new Error('Rollback failed') }];
    const save = f.adapter.saveData;
    f.adapter.saveData = async data => {
        if (data.graphData.activeGraphName === DEFAULT) throw error;
        return save(data);
    };
    f.graph.rollbackGraphUpdates = async updates => {
        assert.strictEqual(updates, f.updatePlan.updates);
        f.calls.push(['rollback']);
        return rollbackFailures;
    };

    assert.deepEqual(await f.service.applyGraphSnapshot(next, 'location', 'all', DEFAULT), {
        status: 'failure', stage: 'state', error, resolution: f.resolution, rollbackFailures,
    });
    assert.deepEqual(f.calls, [
        ['resolve', next, 'location'], ['plan', 'all'], ['state', 'Custom', true],
        ['execute'], ['rollback'], ['state', null, true],
    ]);
    assertState(f, null, true);
});

test('unified application preserves both write and recovery errors when restoring the prior state fails', async t => {
    const f = await applicationFixture(t, 'Custom');
    const error = new Error('Write failed');
    const stateRecoveryError = new Error('State recovery failed');
    const save = f.adapter.saveData;
    f.adapter.saveData = async data => {
        if (!data.graphData.graphDirty) {
            f.calls.push(['failedRecovery', 'Custom', false]);
            throw stateRecoveryError;
        }
        return save(data);
    };
    f.graph.executeGraphUpdatePlan = async () => {
        f.calls.push(['execute']);
        return { status: 'failure', failedNotePath: 'A.md', error, rollbackFailures: [] };
    };

    assert.deepEqual(await f.service.applyGraphSnapshot(next, 'all', 'all', DEFAULT), {
        status: 'failure', stage: 'write', error, resolution: f.resolution,
        failedNotePath: 'A.md', rollbackFailures: [], stateRecoveryError,
    });
    assert.deepEqual(f.calls, [
        ['resolve', next, 'all'], ['plan', 'all'], ['state', 'Custom', true],
        ['execute'], ['failedRecovery', 'Custom', false],
    ]);
    assertState(f, 'Custom', true);
});

test('unified application retains the last persisted dirty state if target commit and unbinding fail', async t => {
    const f = await applicationFixture(t, 'Custom');
    const error = new Error('Target state failed');
    const stateRecoveryError = new Error('Unbinding failed');
    const rollbackFailures = [{ path: 'A.md', error: new Error('Rollback failed') }];
    const save = f.adapter.saveData;
    f.adapter.saveData = async data => {
        const name = data.graphData.activeGraphName;
        if (name === DEFAULT || name === null) {
            f.calls.push(['failedState', name, data.graphData.graphDirty]);
            throw name === DEFAULT ? error : stateRecoveryError;
        }
        return save(data);
    };
    f.graph.rollbackGraphUpdates = async updates => {
        assert.strictEqual(updates, f.updatePlan.updates);
        f.calls.push(['rollback']);
        return rollbackFailures;
    };

    assert.deepEqual(await f.service.applyGraphSnapshot(next, 'location', 'all', DEFAULT), {
        status: 'failure', stage: 'state', error, resolution: f.resolution, rollbackFailures, stateRecoveryError,
    });
    assert.deepEqual(f.calls, [
        ['resolve', next, 'location'], ['plan', 'all'], ['state', 'Custom', true],
        ['execute'], ['failedState', DEFAULT, false], ['rollback'], ['failedState', null, true],
    ]);
    assertState(f, 'Custom', true);
});

test('unified application preserves a previously dirty default state and new saved baseline after failed application', async t => {
    const f = await applicationFixture(t, DEFAULT, true);
    await f.storage.saveDefaultGraph(next);
    f.calls.length = 0;
    const error = new Error('Write failed');
    f.graph.executeGraphUpdatePlan = async () => {
        f.calls.push(['execute']);
        return { status: 'failure', failedNotePath: 'A.md', error, rollbackFailures: [] };
    };

    assert.deepEqual(await f.service.applyGraphSnapshot(next, 'location', 'location', DEFAULT), {
        status: 'failure', stage: 'write', error, resolution: f.resolution,
        failedNotePath: 'A.md', rollbackFailures: [],
    });
    assert.deepEqual(f.calls, [['resolve', next, 'location'], ['plan', 'location'], ['execute']]);
    assertState(f, DEFAULT, true);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), next);
});

test('unified application handles final state failure with no planned note writes', async t => {
    const f = await applicationFixture(t, 'Custom');
    f.updatePlan.updates = [];
    f.updatePlan.unchangedNoteCount = 3;
    const error = new Error('Target state failed');
    f.adapter.saveData = async () => { throw error; };

    assert.deepEqual(await f.service.applyGraphSnapshot(next, 'location', 'all', DEFAULT), {
        status: 'failure', stage: 'state', error, resolution: f.resolution, rollbackFailures: [],
    });
    assert.deepEqual(f.calls, [['resolve', next, 'location'], ['plan', 'all'], ['execute'], ['rollback']]);
    assertState(f, 'Custom', false);
});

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

test('unified save-as captures all relations and commits the new binding only after saving', async t => {
    const f = await fixture(t, DEFAULT, true);
    assert.deepEqual(await f.state.runExclusive('save', () => f.service.saveWorkingGraph('Backup', false)), { status: 'success' });
    assert.deepEqual(f.calls, [
        ['assertGraphNameAvailable', 'Backup'], ['capture', 'all'],
        ['assertGraphNameAvailable', 'Backup'], ['saveGraph', 'Backup', complete],
        ['state', 'Backup', false],
    ]);
    assertState(f, 'Backup', false);
    assert.equal(f.state.activeOperation, null);
    assert.deepEqual(await f.storage.loadGraph('Backup'), complete);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), old);
    assert.deepEqual(await f.storage.loadGraph('Custom'), complete);
});

test('unified overwrite replaces only the active custom snapshot and clears dirty state', async t => {
    const f = await fixture(t, 'Custom', true);
    const list = f.storage.listGraphs.bind(f.storage);
    f.storage.listGraphs = async () => {
        f.calls.push(['listGraphs']);
        return list();
    };
    f.graph.captureGraph = async scope => {
        f.calls.push(['capture', scope]);
        assert.equal(f.state.activeOperation, 'save');
        assertState(f, 'Custom', true);
        return next;
    };
    assert.deepEqual(await f.state.runExclusive('save', () => f.service.saveWorkingGraph('Custom', true)), { status: 'success' });
    assert.deepEqual(f.calls, [
        ['listGraphs'], ['capture', 'all'], ['listGraphs'],
        ['saveGraph', 'Custom', next], ['state', 'Custom', false],
    ]);
    assertState(f, 'Custom', false);
    assert.equal(f.state.activeOperation, null);
    assert.deepEqual(await f.storage.loadGraph('Custom'), next);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), old);
});

test('unified save rejects invalid, protected, duplicate, stale and missing targets before capture', async t => {
    const f = await fixture(t, 'Custom', true);
    const cases = [
        ['bad/name', false, 'FILE_GRAPH_NAME_INVALID'],
        ['bad/name', true, 'FILE_GRAPH_NAME_INVALID'],
        ['file location', false, 'FILE_GRAPH_DEFAULT_PROTECTED'],
        ['FILE LOCATION', true, 'FILE_GRAPH_DEFAULT_PROTECTED'],
        ['custom', false, 'FILE_GRAPH_NAME_EXISTS'],
        ['Other', true, 'FILE_GRAPH_ACTIVE_CHANGED'],
    ];
    for (const [name, overwrite, code] of cases) {
        f.calls.length = 0;
        await assert.rejects(f.service.saveWorkingGraph(name, overwrite), { code });
        assert.ok(f.calls.every(([method]) => method === 'assertGraphNameAvailable'));
        assertState(f, 'Custom', true);
    }
    await f.storage.deleteGraph('Custom');
    f.calls.length = 0;
    await assert.rejects(f.service.saveWorkingGraph('Custom', true), { code: 'FILE_GRAPH_NOT_FOUND', message: 'Custom' });
    assert.deepEqual(f.calls, []);
    assertState(f, 'Custom', true);
    assert.deepEqual(await f.storage.listGraphs(), [DEFAULT]);
});

test('unified overwrite rechecks active binding and target existence after capture', async t => {
    for (const change of ['binding', 'missing']) {
        const f = await fixture(t, 'Custom', true);
        f.graph.captureGraph = async scope => {
            assert.equal(scope, 'all');
            if (change === 'binding') await f.state.setGraphState(DEFAULT, true);
            else await f.storage.deleteGraph('Custom');
            return next;
        };
        await assert.rejects(f.service.saveWorkingGraph('Custom', true), {
            code: change === 'binding' ? 'FILE_GRAPH_ACTIVE_CHANGED' : 'FILE_GRAPH_NOT_FOUND',
        });
        assert.ok(f.calls.every(([method]) => method !== 'saveGraph'));
        if (change === 'binding') {
            assertState(f, DEFAULT, true);
            assert.deepEqual(await f.storage.loadGraph('Custom'), complete);
        } else {
            assertState(f, 'Custom', true);
            await assert.rejects(f.storage.loadGraph('Custom'), { code: 'ENOENT' });
        }
    }
});

test('unified save-as rechecks availability after capture and leaves an intervening snapshot intact', async t => {
    const f = await fixture(t, 'Custom', true);
    f.graph.captureGraph = async scope => {
        assert.equal(scope, 'all');
        await f.storage.saveGraph('Backup', old);
        return complete;
    };
    await assert.rejects(f.service.saveWorkingGraph('Backup', false), { code: 'FILE_GRAPH_NAME_EXISTS' });
    assertState(f, 'Custom', true);
    assert.deepEqual(await f.storage.loadGraph('Backup'), old);
    assert.deepEqual(f.calls.filter(([method]) => method === 'saveGraph'), [['saveGraph', 'Backup', old]]);
});

test('unified save propagates capture and storage failures without committing state', async t => {
    for (const overwrite of [false, true]) {
        for (const phase of ['capture', 'storage']) {
            const f = await fixture(t, 'Custom', true);
            const error = new Error(phase + ' failed');
            const target = overwrite ? 'Custom' : 'Backup';
            if (phase === 'capture') f.graph.captureGraph = async () => { throw error; };
            else f.storage.saveGraph = async () => { throw error; };
            await assert.rejects(f.state.runExclusive('save', () => f.service.saveWorkingGraph(target, overwrite)), value => value === error);
            assertState(f, 'Custom', true);
            assert.equal(f.state.activeOperation, null);
            assert.ok(f.calls.every(([method]) => method !== 'state'));
            assert.deepEqual(await f.storage.loadGraph('Custom'), complete);
            assert.deepEqual(await f.storage.listGraphs(), ['Custom', DEFAULT]);
        }
    }
});

test('unified save retains the new snapshot and original error when state persistence fails', async t => {
    for (const overwrite of [false, true]) {
        const f = await fixture(t, 'Custom', true);
        const error = new Error('state failed');
        const target = overwrite ? 'Custom' : 'Backup';
        f.graph.captureGraph = async scope => {
            assert.equal(scope, 'all');
            return next;
        };
        f.adapter.saveData = async () => { throw error; };
        const result = await f.state.runExclusive('save', () => f.service.saveWorkingGraph(target, overwrite));
        assert.deepEqual(result, { status: 'state-failure', error });
        assert.strictEqual(result.error, error);
        assertState(f, 'Custom', true);
        assert.equal(f.state.activeOperation, null);
        assert.deepEqual(await f.storage.loadGraph(target), next);
        assert.deepEqual(await f.storage.loadGraph(DEFAULT), old);
    }
});

// Test the private preparation boundary until the public transition workflows are connected.
function prepareTransition(f, kind, resolveChanges) {
    const operation = kind === 'switch' ? 'switch' : 'create';
    return f.state.runExclusive(operation, () =>
        f.service.prepareGraphTransition(kind, resolveChanges));
}

test('transition preparation skips decisions for unchanged bound graphs in their existing scopes', async t => {
    for (const [name, scope, savedName] of [
        ['Custom', 'all', 'Custom'],
        ['FILE LOCATION', 'location', DEFAULT],
    ]) {
        const f = await fixture(t, name, false);
        assert.deepEqual(await prepareTransition(f, 'switch', async () => assert.fail('Unchanged graph needs no decision')),
            { status: 'ready' });
        assert.deepEqual(f.calls, [['loadGraph', savedName], ['capture', scope]]);
        assertState(f, name, false);
        assert.equal(f.state.activeOperation, null);
    }
});

test('transition preparation detects actual edits even when the dirty flag is false', async t => {
    for (const [name, scope] of [[DEFAULT, 'location'], ['Custom', 'all']]) {
        const f = await fixture(t, name, false);
        f.graph.captureGraph = async value => {
            f.calls.push(['capture', value]);
            return next;
        };
        assert.deepEqual(await prepareTransition(f, 'switch', async context => {
            assert.equal(context.activeName, name);
            assert.equal(f.state.activeOperation, 'switch');
            return { action: 'discard' };
        }), { status: 'ready' });
        assert.deepEqual(f.calls, [['loadGraph', name], ['capture', scope]]);
        assertState(f, name, false);
    }
});

test('clean unbound transition checks all managed relations and prompts only when relations exist', async t => {
    for (const kind of ['switch', 'create-empty', 'create-inherit']) {
        const f = await fixture(t, null, false);
        let current = empty;
        f.graph.captureGraph = async scope => {
            f.calls.push(['capture', scope]);
            return current;
        };
        let decisions = 0;
        const resolve = async context => {
            decisions++;
            assert.equal(context.activeName, null);
            assert.equal(context.kind, kind);
            return { action: 'cancel' };
        };
        assert.deepEqual(await prepareTransition(f, kind, resolve), { status: 'ready' });
        assert.equal(decisions, 0);
        current = complete;
        assert.deepEqual(await prepareTransition(f, kind, resolve), { status: 'cancelled' });
        assert.equal(decisions, 1);
        assert.deepEqual(f.calls, [['capture', 'all'], ['capture', 'all']]);
        assertState(f, null, false);
    }
});

test('dirty transition supplies only allowed decisions and cancellation or discard performs no writes', async t => {
    for (const kind of ['switch', 'create-empty', 'create-inherit']) {
        for (const name of ['Custom', DEFAULT, 'FILE LOCATION', null]) {
            const f = await fixture(t, name, true);
            const expected = [
                ...(name === 'Custom' ? ['overwrite'] : []),
                ...(kind === 'create-inherit' ? [] : ['save-as']),
                'discard', 'cancel',
            ];
            for (const [action, status] of [['cancel', 'cancelled'], ['discard', 'ready']]) {
                assert.deepEqual(await prepareTransition(f, kind, async context => {
                    assert.deepEqual(context, { kind, activeName: name, allowedActions: expected });
                    assert.equal(f.state.activeOperation, kind === 'switch' ? 'switch' : 'create');
                    await assert.rejects(f.state.runExclusive('save', async () => assert.fail('Nested save must not run')),
                        { code: 'PLUGIN_OPERATION_IN_PROGRESS' });
                    return { action };
                }), { status });
                assert.deepEqual(f.calls, []);
                assertState(f, name, true);
                assert.equal(f.state.activeOperation, null);
            }
            assert.deepEqual(await f.storage.loadGraph(DEFAULT), old);
            assert.deepEqual(await f.storage.loadGraph('Custom'), complete);
        }
    }
});

test('transition without a decision resolver cancels dirty work but permits unchanged work', async t => {
    for (const kind of ['switch', 'create-empty', 'create-inherit']) {
        const f = await fixture(t, 'Custom', true);
        assert.deepEqual(await prepareTransition(f, kind), { status: 'cancelled' });
        assert.deepEqual(f.calls, []);
        assertState(f, 'Custom', true);
        await f.state.setGraphState('Custom', false);
        f.calls.length = 0;
        assert.deepEqual(await prepareTransition(f, kind), { status: 'ready' });
        assert.deepEqual(f.calls, [['loadGraph', 'Custom'], ['capture', 'all']]);
        assertState(f, 'Custom', false);
    }
});

test('transition rejects forbidden decisions before saving and retains the original graph state', async t => {
    const cases = [
        ['switch', DEFAULT, { action: 'overwrite' }],
        ['create-empty', 'FILE LOCATION', { action: 'overwrite' }],
        ['switch', null, { action: 'overwrite' }],
        ['create-inherit', null, { action: 'overwrite' }],
        ['create-inherit', 'Custom', { action: 'save-as', name: 'Backup' }],
        ['create-inherit', DEFAULT, { action: 'save-as', name: 'Backup' }],
        ['create-inherit', null, { action: 'save-as', name: 'Backup' }],
        ['switch', 'Custom', { action: 'unknown' }],
    ];
    for (const [kind, name, decision] of cases) {
        const f = await fixture(t, name, true);
        const result = await prepareTransition(f, kind, async () => decision);
        assert.equal(result.status, 'failure');
        assert.equal(result.stage, 'decision');
        assert.equal(result.error.code, 'FILE_GRAPH_DECISION_INVALID');
        assert.deepEqual(f.calls, []);
        assertState(f, name, true);
        assert.deepEqual(await f.storage.listGraphs(), ['Custom', DEFAULT]);
        assert.equal(f.state.activeOperation, null);
    }
});

test('transition overwrite uses the shared save workflow under the existing operation lock', async t => {
    for (const kind of ['switch', 'create-empty', 'create-inherit']) {
        const f = await fixture(t, 'Custom', true);
        f.graph.captureGraph = async scope => {
            f.calls.push(['capture', scope]);
            assert.equal(f.state.activeOperation, kind === 'switch' ? 'switch' : 'create');
            return next;
        };
        assert.deepEqual(await prepareTransition(f, kind, async () => ({ action: 'overwrite' })),
            { status: 'ready' });
        assert.deepEqual(f.calls, [
            ['capture', 'all'], ['saveGraph', 'Custom', next], ['state', 'Custom', false],
        ]);
        assertState(f, 'Custom', false);
        assert.deepEqual(await f.storage.loadGraph('Custom'), next);
        assert.deepEqual(await f.storage.loadGraph(DEFAULT), old);
        assert.equal(f.state.activeOperation, null);
    }
});

test('switch and empty creation can save as a new graph without changing the original snapshot', async t => {
    for (const kind of ['switch', 'create-empty']) {
        for (const name of ['Custom', DEFAULT, null]) {
            const f = await fixture(t, name, true);
            assert.deepEqual(await prepareTransition(f, kind, async () => ({ action: 'save-as', name: 'Backup' })),
                { status: 'ready' });
            assert.deepEqual(f.calls, [
                ['assertGraphNameAvailable', 'Backup'], ['capture', 'all'],
                ['assertGraphNameAvailable', 'Backup'], ['saveGraph', 'Backup', complete],
                ['state', 'Backup', false],
            ]);
            assertState(f, 'Backup', false);
            assert.deepEqual(await f.storage.loadGraph('Backup'), complete);
            assert.deepEqual(await f.storage.loadGraph('Custom'), complete);
            assert.deepEqual(await f.storage.loadGraph(DEFAULT), old);
        }
    }
});

test('transition preparation reports missing and invalid baseline snapshots as check failures', async t => {
    const f = await fixture(t, 'Custom', false);
    const path = join(f.directory, 'Custom.json');
    await rm(path);
    const resolve = async () => assert.fail('Failed check must not request a decision');
    let result = await prepareTransition(f, 'switch', resolve);
    assert.equal(result.status, 'failure');
    assert.equal(result.stage, 'check');
    assert.equal(result.error.code, 'ENOENT');
    assert.deepEqual(f.calls, [['loadGraph', 'Custom']]);
    await writeFile(path, '{bad json');
    f.calls.length = 0;
    result = await prepareTransition(f, 'create-empty', resolve);
    assert.equal(result.status, 'failure');
    assert.equal(result.stage, 'check');
    assert.equal(result.error.code, 'FILE_GRAPH_SNAPSHOT_INVALID');
    assert.deepEqual(f.calls, [['loadGraph', 'Custom']]);
    assertState(f, 'Custom', false);
    assert.equal(f.state.activeOperation, null);
});

test('transition preparation preserves capture and decision errors and releases the operation lock', async t => {
    for (const name of ['Custom', DEFAULT, null]) {
        const f = await fixture(t, name, false);
        const error = new Error('capture failed');
        f.graph.captureGraph = async () => { throw error; };
        const result = await prepareTransition(f, 'switch', async () => assert.fail('Failed check must not request a decision'));
        assert.deepEqual(result, { status: 'failure', stage: 'check', error });
        assert.strictEqual(result.error, error);
        assertState(f, name, false);
        assert.equal(f.state.activeOperation, null);
    }
    const f = await fixture(t, 'Custom', true);
    const error = new Error('decision failed');
    const result = await prepareTransition(f, 'create-inherit', async () => { throw error; });
    assert.deepEqual(result, { status: 'failure', stage: 'decision', error });
    assert.strictEqual(result.error, error);
    assert.deepEqual(f.calls, []);
    assertState(f, 'Custom', true);
    assert.equal(f.state.activeOperation, null);
});

test('transition preparation reports validation, capture and storage save failures without committing state', async t => {
    const invalid = await fixture(t, 'Custom', true);
    const invalidResult = await prepareTransition(invalid, 'switch', async () => ({ action: 'save-as', name: 'custom' }));
    assert.equal(invalidResult.status, 'failure');
    assert.equal(invalidResult.stage, 'save');
    assert.equal(invalidResult.error.code, 'FILE_GRAPH_NAME_EXISTS');
    assertState(invalid, 'Custom', true);
    for (const phase of ['capture', 'storage']) {
        for (const action of ['overwrite', 'save-as']) {
            const f = await fixture(t, 'Custom', true);
            const error = new Error(phase + ' failed');
            if (phase === 'capture') f.graph.captureGraph = async () => { throw error; };
            else f.storage.saveGraph = async () => { throw error; };
            const decision = action === 'overwrite' ? { action } : { action, name: 'Backup' };
            const result = await prepareTransition(f, 'switch', async () => decision);
            assert.deepEqual(result, { status: 'failure', stage: 'save', error });
            assert.strictEqual(result.error, error);
            assertState(f, 'Custom', true);
            assert.equal(f.state.activeOperation, null);
            assert.deepEqual(await f.storage.loadGraph('Custom'), complete);
            assert.deepEqual(await f.storage.listGraphs(), ['Custom', DEFAULT]);
        }
    }
});

test('transition preparation stops after save-state failure while retaining the saved snapshot', async t => {
    for (const action of ['overwrite', 'save-as']) {
        const f = await fixture(t, 'Custom', true);
        const error = new Error('state failed');
        f.graph.captureGraph = async () => next;
        f.adapter.saveData = async () => { throw error; };
        const name = action === 'overwrite' ? 'Custom' : 'Backup';
        const decision = action === 'overwrite' ? { action } : { action, name };
        const result = await prepareTransition(f, 'switch', async () => decision);
        assert.deepEqual(result, { status: 'failure', stage: 'save-state', error });
        assert.strictEqual(result.error, error);
        assertState(f, 'Custom', true);
        assert.equal(f.state.activeOperation, null);
        assert.deepEqual(await f.storage.loadGraph(name), next);
        assert.deepEqual(await f.storage.loadGraph(DEFAULT), old);
    }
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
        assert.deepEqual(f.calls, code === 'FILE_GRAPH_NAME_INVALID' ? [] : [['assertGraphNameAvailable', name]]);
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

test('location synchronization marks dirty before saving, uses the unified location scopes and clears dirty last', async t => {
    const f = await applicationFixture(t, null);
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, true), { status: 'updated' });
    assert.deepEqual(f.calls, [
        ['build'], ['loadGraph', DEFAULT], ['state', null, true], ['saveDefaultGraph', next],
        ['resolve', next, 'location'], ['plan', 'location'], ['execute'], ['state', DEFAULT, false],
    ]);
    assertState(f, DEFAULT, false);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), next);
    f.updatePlan.updates = [];
    f.calls.length = 0;
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, true), { status: 'unchanged' });
    assert.deepEqual(f.calls, [
        ['build'], ['loadGraph', DEFAULT], ['resolve', next, 'location'], ['plan', 'location'], ['execute'],
    ]);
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

test('application and final state failures preserve the new default baseline and conservative dirty state', async t => {
    const f = await applicationFixture(t, null);
    const error = new Error('apply failed');
    const execute = f.graph.executeGraphUpdatePlan;
    f.graph.executeGraphUpdatePlan = async () => ({
        status: 'failure', failedNotePath: 'A.md', error, rollbackFailures: [],
    });
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, true), {
        status: 'failure', error, application: {
            status: 'failure', stage: 'write', error, resolution: f.resolution,
            failedNotePath: 'A.md', rollbackFailures: [],
        },
    });
    assertState(f, null, true);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), next);
    f.graph.executeGraphUpdatePlan = execute;
    const saveData = f.adapter.saveData;
    f.adapter.saveData = async data => {
        if (!data.graphData.graphDirty) throw error;
        return saveData(data);
    };
    await f.state.setGraphState(DEFAULT, true);
    f.calls.length = 0;
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, true), {
        status: 'failure', error, application: {
            status: 'failure', stage: 'state', error, resolution: f.resolution, rollbackFailures: [],
        },
    });
    assert.deepEqual(f.calls, [
        ['build'], ['loadGraph', DEFAULT], ['resolve', next, 'location'], ['plan', 'location'], ['execute'], ['rollback'],
    ]);
    assertState(f, DEFAULT, true);
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), next);
});

test('location synchronization returns partial application details even when the snapshot and writes are unchanged', async t => {
    const f = await applicationFixture(t, DEFAULT, true);
    await f.storage.saveDefaultGraph(next);
    f.resolution.missingNodes = [1];
    f.resolution.resolvedNodes.delete(1);
    f.resolution.restorableRelations = [];
    f.resolution.skippedRelations = [{ sourceIndex: 1, targetIndex: 0 }];
    f.updatePlan.updates = [];
    f.updatePlan.unchangedNoteCount = 2;
    f.calls.length = 0;

    assert.deepEqual(await f.service.syncLocationGraph(f.tree, true), {
        status: 'partial', application: {
            status: 'success', resolution: f.resolution, updatedNoteCount: 0, unchangedNoteCount: 2,
        },
    });
    assert.deepEqual(f.calls, [
        ['build'], ['loadGraph', DEFAULT], ['resolve', next, 'location'], ['plan', 'location'], ['execute'],
    ]);
    assertState(f, DEFAULT, true);
});

test('location synchronization forwards rollback and state recovery failures without losing the original error', async t => {
    const f = await applicationFixture(t, DEFAULT);
    const error = new Error('write failed');
    const rollbackFailures = [{ path: 'A.md', error: new Error('rollback failed') }];
    const stateRecoveryError = new Error('unbind failed');
    const save = f.adapter.saveData;
    f.adapter.saveData = async data => {
        if (data.graphData.activeGraphName === null) throw stateRecoveryError;
        return save(data);
    };
    f.graph.executeGraphUpdatePlan = async () => ({
        status: 'failure', failedNotePath: 'A.md', error, rollbackFailures,
    });
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, true), {
        status: 'failure', error, application: {
            status: 'failure', stage: 'write', error, resolution: f.resolution,
            failedNotePath: 'A.md', rollbackFailures, stateRecoveryError,
        },
    });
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
    const f = await applicationFixture(t, DEFAULT, true);
    await f.storage.saveDefaultGraph(next);
    f.calls.length = 0;
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, true), { status: 'updated' });
    assert.deepEqual(f.calls, [['build'], ['loadGraph', DEFAULT], ['resolve', next, 'location'], ['plan', 'location'], ['execute'], ['state', DEFAULT, false]]);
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
    const snapshot = { ...old, nodes: [old.nodes[0], { ...old.nodes[1], path: 'Moved.md' }] };
    f.setSnapshot(snapshot);
    assert.deepEqual(await f.service.syncLocationGraph(f.tree, false), { status: 'updated' });
    assert.deepEqual(await f.storage.loadGraph(DEFAULT), snapshot);
    assertState(f, 'Custom', false);
});
