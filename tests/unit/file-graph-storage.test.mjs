import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJiti } from 'jiti';

const jiti = createJiti(import.meta.url);
const { FileGraphStorage } = await jiti.import('../../src/data/file-graph-storage.ts');
const {
    DEFAULT_GRAPH_NAME,
    areGraphRelationsEqual,
    getGraphScope,
    isDefaultGraphName,
    isGraphSnapshot,
} = await jiti.import('../../src/data/file-graph-data.ts');

const snapshot = {
    version: 1,
    nodes: [
        { path: 'Project.md' },
        { path: 'ShadowNotes/report.md', fileId: 'Ab7Xc9Km2LdQ' },
    ],
    relations: { 0: [1] },
};

async function createFixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'file-pilot-graph-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const directory = join(root, 'graphs');
    return { root, directory, storage: new FileGraphStorage(directory) };
}

test('lists no graphs and deletes nothing before the directory exists', async t => {
    const { storage, root } = await createFixture(t);
    assert.deepEqual(await storage.listGraphs(), []);
    assert.equal(await storage.deleteGraph('Missing'), false);
    assert.deepEqual(await readdir(root), []);
});

test('saves and loads a graph independently of plugin data', async t => {
    const { storage, root, directory } = await createFixture(t);
    await writeFile(join(root, 'data.json'), '{"existing":true}', 'utf8');
    await storage.saveGraph('项目 图谱', snapshot);
    assert.deepEqual(await storage.loadGraph('项目 图谱'), snapshot);
    assert.deepEqual(await readdir(directory), ['项目 图谱.json']);
    assert.equal(await readFile(join(root, 'data.json'), 'utf8'), '{"existing":true}');
});

test('overwrites a graph with an empty snapshot and leaves no temporary files', async t => {
    const { storage, directory } = await createFixture(t);
    await storage.saveGraph('Project', snapshot);
    const empty = { version: 1, nodes: [], relations: {} };
    await storage.saveGraph('Project', empty);
    assert.deepEqual(await storage.loadGraph('Project'), empty);
    assert.deepEqual(await readdir(directory), ['Project.json']);
});

test('lists graph files only and deletes them independently', async t => {
    const { storage, directory } = await createFixture(t);
    await storage.saveGraph('B', snapshot);
    await storage.saveGraph('A', snapshot);
    await writeFile(join(directory, 'ignored.tmp'), '');
    await mkdir(join(directory, 'folder.json'));
    assert.deepEqual(await storage.listGraphs(), ['A', 'B']);
    assert.equal(await storage.deleteGraph('A'), true);
    assert.equal(await storage.deleteGraph('A'), false);
    assert.deepEqual(await storage.listGraphs(), ['B']);
    assert.deepEqual(await storage.loadGraph('B'), snapshot);
    await assert.rejects(storage.loadGraph('A'), { code: 'ENOENT' });
});

test('rejects invalid names for all named storage operations', async t => {
    const { storage, root } = await createFixture(t);
    for (const name of [
        '', ' ', '../Outside', 'A/B', 'A\\B', 'C:Graph',
        '.', '..', 'CON', 'NUL.txt', 'COM1', 'Trailing.',
        ' leading', 'trailing ', 'A\nB', 'A?B',
    ]) {
        await assert.rejects(storage.saveGraph(name, snapshot), { code: 'FILE_GRAPH_NAME_INVALID' });
        await assert.rejects(storage.loadGraph(name), { code: 'FILE_GRAPH_NAME_INVALID' });
        await assert.rejects(storage.deleteGraph(name), { code: 'FILE_GRAPH_NAME_INVALID' });
    }
    assert.deepEqual(await readdir(root), []);
});

test('rejects an invalid snapshot without overwriting the existing file', async t => {
    const { storage, directory } = await createFixture(t);
    await storage.saveGraph('Project', snapshot);
    await assert.rejects(storage.saveGraph('Project', {
        ...snapshot, relations: { 0: [99] },
    }), { code: 'FILE_GRAPH_SNAPSHOT_INVALID' });
    assert.deepEqual(await storage.loadGraph('Project'), snapshot);
    assert.deepEqual(await readdir(directory), ['Project.json']);
});

test('rejects malformed JSON and invalid snapshot schemas without deleting files', async t => {
    const { storage, directory } = await createFixture(t);
    await storage.saveGraph('Project', snapshot);
    const file = join(directory, 'Project.json');
    for (const content of ['{invalid json', '{"version":2,"nodes":[],"relations":{}}']) {
        await writeFile(file, content, 'utf8');
        await assert.rejects(storage.loadGraph('Project'), { code: 'FILE_GRAPH_SNAPSHOT_INVALID' });
        assert.equal(await readFile(file, 'utf8'), content);
    }
});

test('cleans up the temporary file if replacing the destination fails', async t => {
    const { storage, directory } = await createFixture(t);
    await mkdir(join(directory, 'Blocked.json'), { recursive: true });
    await assert.rejects(storage.saveGraph('Blocked', snapshot));
    assert.deepEqual(await readdir(directory), ['Blocked.json']);
});

test('accepts empty graphs, duplicate file IDs, and reciprocal relationships', () => {
    assert.equal(isGraphSnapshot({ version: 1, nodes: [], relations: {} }), true);
    assert.equal(isGraphSnapshot(snapshot), true);
    assert.equal(isGraphSnapshot({
        version: 1,
        nodes: [
            { path: 'A.md', fileId: 'same-id' },
            { path: 'B.md', fileId: 'same-id' },
        ],
        relations: { 0: [1], 1: [0] },
    }), true);
});

test('rejects invalid snapshot structures and node identities', () => {
    for (const value of [
        null, [], {}, { ...snapshot, version: 2 },
        { ...snapshot, nodes: null }, { ...snapshot, relations: [] },
        { ...snapshot, nodes: [{ path: '' }] },
        { ...snapshot, nodes: [{ path: ' ' }] },
        { ...snapshot, nodes: [{ path: 42 }] },
        { ...snapshot, nodes: [{ path: 'A.md', fileId: '' }] },
        { ...snapshot, nodes: [{ path: 'A.md', fileId: 42 }] },
        { ...snapshot, nodes: [{ path: 'A.md' }, { path: 'A.md' }] },
        { ...snapshot, nodes: [null] },
    ]) {
        assert.equal(isGraphSnapshot(value), false);
    }
});

test('rejects invalid graph relationships', () => {
    for (const relations of [
        { 0: [0] }, { 0: [1, 1] }, { 0: [2] }, { 2: [1] },
        { '-1': [1] }, { '01': [0] }, { 0: ['1'] },
        { 0: [-1] }, { 0: [0.5] }, { 0: null },
    ]) {
        assert.equal(isGraphSnapshot({ ...snapshot, relations }), false);
    }
});

test('renames a snapshot without changing its content or other snapshots', async t => {
    const { storage } = await createFixture(t);
    await storage.saveGraph('Original', snapshot);
    await storage.saveGraph('Other', { version: 1, nodes: [], relations: {} });

    await storage.renameGraph('Original', 'Renamed');

    assert.deepEqual(await storage.listGraphs(), ['Other', 'Renamed']);
    assert.deepEqual(await storage.loadGraph('Renamed'), snapshot);
    assert.deepEqual(await storage.loadGraph('Other'), { version: 1, nodes: [], relations: {} });
    await assert.rejects(storage.loadGraph('Original'), { code: 'ENOENT' });
});

test('rejects case-insensitive name collisions without replacing snapshots', async t => {
    const { storage } = await createFixture(t);
    const empty = { version: 1, nodes: [], relations: {} };
    await storage.saveGraph('Original', snapshot);
    await storage.saveGraph('Existing', empty);

    await assert.rejects(storage.assertGraphNameAvailable('existing'), { code: 'FILE_GRAPH_NAME_EXISTS' });
    await assert.rejects(storage.renameGraph('Original', 'EXISTING'), { code: 'FILE_GRAPH_NAME_EXISTS' });
    assert.deepEqual(await storage.loadGraph('Original'), snapshot);
    assert.deepEqual(await storage.loadGraph('Existing'), empty);
});

test('allows renaming a snapshot by changing only its letter case', async t => {
    const { storage } = await createFixture(t);
    await storage.saveGraph('Project', snapshot);
    await storage.renameGraph('Project', 'PROJECT');

    assert.deepEqual(await storage.listGraphs(), ['PROJECT']);
    assert.deepEqual(await storage.loadGraph('PROJECT'), snapshot);
});

test('validates both rename paths and rejects missing source files', async t => {
    const { storage } = await createFixture(t);
    await storage.saveGraph('Original', snapshot);
    await assert.rejects(storage.renameGraph('../Outside', 'Valid'), { code: 'FILE_GRAPH_NAME_INVALID' });
    await assert.rejects(storage.renameGraph('Original', 'CON'), { code: 'FILE_GRAPH_NAME_INVALID' });
    await assert.rejects(storage.assertGraphNameAvailable('A/B'), { code: 'FILE_GRAPH_NAME_INVALID' });
    await assert.rejects(storage.renameGraph('Missing', 'Valid'), { code: 'ENOENT' });
    assert.deepEqual(await storage.listGraphs(), ['Original']);
    assert.deepEqual(await storage.loadGraph('Original'), snapshot);
});

test('recognizes the reserved default graph name case-insensitively', () => {
    assert.equal(DEFAULT_GRAPH_NAME, 'File Location');
    for (const name of ['File Location', 'file location', 'FILE LOCATION', 'File location']) {
        assert.equal(isDefaultGraphName(name), true);
    }
    for (const name of ['', 'Project', 'File Location Backup', 'File Location2']) {
        assert.equal(isDefaultGraphName(name), false);
    }
});

test('saves the default graph at the fixed path and exposes it through normal read APIs', async t => {
    const { storage, directory } = await createFixture(t);
    assert.equal(storage.isValidGraphName(DEFAULT_GRAPH_NAME), true);
    await storage.saveDefaultGraph(snapshot);
    assert.deepEqual(await storage.loadGraph(DEFAULT_GRAPH_NAME), snapshot);
    assert.deepEqual(await storage.listGraphs(), [DEFAULT_GRAPH_NAME]);
    assert.deepEqual(await readdir(directory), ['File Location.json']);
    assert.deepEqual(JSON.parse(await readFile(join(directory, 'File Location.json'), 'utf8')), snapshot);
});

test('replaces the default graph without affecting a custom graph or leaving temporary files', async t => {
    const { storage, directory } = await createFixture(t);
    const empty = { version: 1, nodes: [], relations: {} };
    await storage.saveDefaultGraph(snapshot);
    await storage.saveGraph('Project', snapshot);
    const original = await readFile(join(directory, 'Project.json'), 'utf8');

    await storage.saveDefaultGraph(empty);

    assert.deepEqual(await storage.loadGraph(DEFAULT_GRAPH_NAME), empty);
    assert.deepEqual(await storage.loadGraph('Project'), snapshot);
    assert.equal(await readFile(join(directory, 'Project.json'), 'utf8'), original);
    assert.deepEqual((await readdir(directory)).sort(), ['File Location.json', 'Project.json']);
});

test('reserves the default name before any graph file or directory exists', async t => {
    const { storage, root } = await createFixture(t);
    const expected = { code: 'FILE_GRAPH_DEFAULT_PROTECTED' };
    for (const name of ['File Location', 'file location', 'FILE LOCATION', 'File location']) {
        await assert.rejects(storage.saveGraph(name, snapshot), expected);
        await assert.rejects(storage.assertGraphNameAvailable(name), expected);
        await assert.rejects(storage.assertGraphNameAvailable(name, name), expected);
        await assert.rejects(storage.deleteGraph(name), expected);
        await assert.rejects(storage.renameGraph(name, 'Custom'), expected);
        await assert.rejects(storage.renameGraph('Missing', name), expected);
        assert.deepEqual(await readdir(root), []);
    }
    assert.deepEqual(await storage.listGraphs(), []);
});

test('rejects all user mutations of an existing default graph without modifying either snapshot', async t => {
    const { storage, directory } = await createFixture(t);
    const empty = { version: 1, nodes: [], relations: {} };
    await storage.saveDefaultGraph(snapshot);
    await storage.saveGraph('Custom', empty);
    const defaultPath = join(directory, 'File Location.json');
    const customPath = join(directory, 'Custom.json');
    const originalDefault = await readFile(defaultPath, 'utf8');
    const originalCustom = await readFile(customPath, 'utf8');
    const expected = { code: 'FILE_GRAPH_DEFAULT_PROTECTED' };

    for (const name of ['File Location', 'file location', 'FILE LOCATION', 'File location']) {
        for (const operation of [
            () => storage.saveGraph(name, empty),
            () => storage.assertGraphNameAvailable(name),
            () => storage.assertGraphNameAvailable(name, DEFAULT_GRAPH_NAME),
            () => storage.deleteGraph(name),
            () => storage.renameGraph(name, 'Renamed'),
            () => storage.renameGraph('Custom', name),
            () => storage.renameGraph(name, name),
        ]) {
            await assert.rejects(operation(), expected);
            assert.equal(await readFile(defaultPath, 'utf8'), originalDefault);
            assert.equal(await readFile(customPath, 'utf8'), originalCustom);
            assert.deepEqual((await readdir(directory)).sort(), ['Custom.json', 'File Location.json']);
        }
    }
});

test('rejects invalid default snapshots without creating or overwriting a graph', async t => {
    const { storage, root, directory } = await createFixture(t);
    const invalid = { ...snapshot, relations: { 0: [99] } };
    const expected = { code: 'FILE_GRAPH_SNAPSHOT_INVALID' };
    await assert.rejects(storage.saveDefaultGraph(invalid), expected);
    assert.deepEqual(await readdir(root), []);

    await storage.saveDefaultGraph(snapshot);
    const path = join(directory, 'File Location.json');
    const original = await readFile(path, 'utf8');
    await assert.rejects(storage.saveDefaultGraph(invalid), expected);
    assert.equal(await readFile(path, 'utf8'), original);
    assert.deepEqual(await readdir(directory), ['File Location.json']);
});

test('cleans up temporary files when replacing the default graph fails', async t => {
    const { storage, directory } = await createFixture(t);
    const destination = join(directory, 'File Location.json');
    await mkdir(destination, { recursive: true });
    const sentinel = join(destination, 'keep.txt');
    await writeFile(sentinel, 'keep', 'utf8');
    await assert.rejects(storage.saveDefaultGraph(snapshot));
    assert.deepEqual(await readdir(directory), ['File Location.json']);
    assert.deepEqual(await readdir(destination), ['keep.txt']);
    assert.equal(await readFile(sentinel, 'utf8'), 'keep');
});

test('continues normal custom graph operations alongside the protected default graph', async t => {
    const { storage, directory } = await createFixture(t);
    const empty = { version: 1, nodes: [], relations: {} };
    await storage.saveDefaultGraph(snapshot);
    const name = 'File Location Backup';
    await storage.assertGraphNameAvailable(name);
    await storage.saveGraph(name, snapshot);
    await storage.saveGraph(name, empty);
    assert.deepEqual(await storage.loadGraph(name), empty);
    await storage.renameGraph(name, 'Renamed');
    assert.deepEqual(await storage.loadGraph('Renamed'), empty);
    assert.equal(await storage.deleteGraph('Renamed'), true);
    assert.deepEqual(await storage.listGraphs(), [DEFAULT_GRAPH_NAME]);
    assert.deepEqual(await storage.loadGraph(DEFAULT_GRAPH_NAME), snapshot);
    assert.deepEqual(await readdir(directory), ['File Location.json']);
});

test('derives the graph scope from the active name without persisting another field', () => {
    for (const name of ['File Location', 'file location', 'FILE LOCATION']) {
        assert.equal(getGraphScope(name), 'location');
    }
    for (const name of ['Saved', 'File Location Backup', null]) {
        assert.equal(getGraphScope(name), 'all');
    }
});

test('compares directed graph relations independently of indices and target order without mutation', () => {
    const first = {
        version: 1,
        nodes: [{ path: 'A.md' }, { path: 'B.md' }, { path: 'C.md' }],
        relations: { 0: [1, 2], 1: [0, 2] },
    };
    const second = {
        version: 1,
        nodes: [{ path: 'C.md' }, { path: 'B.md' }, { path: 'A.md' }],
        relations: { 1: [0, 2], 2: [0, 1] },
    };
    const before = structuredClone([first, second]);
    assert.equal(areGraphRelationsEqual(first, second), true);
    assert.equal(areGraphRelationsEqual(second, first), true);
    assert.deepEqual([first, second], before);
});

test('detects added, removed, replaced and reversed directed relations', () => {
    const nodes = [{ path: 'A.md' }, { path: 'B.md' }, { path: 'C.md' }];
    const first = { version: 1, nodes, relations: { 0: [1] } };
    for (const relations of [{ 0: [1, 2] }, {}, { 0: [2] }, { 1: [0] }]) {
        const second = { version: 1, nodes, relations };
        assert.equal(areGraphRelationsEqual(first, second), false);
        assert.equal(areGraphRelationsEqual(second, first), false);
    }
});

test('ignores isolated nodes and empty adjacency lists in graph comparison', () => {
    const empty = { version: 1, nodes: [], relations: {} };
    const isolated = {
        version: 1,
        nodes: [{ path: 'A.md' }, { path: 'B.md', fileId: 'id' }],
        relations: { 0: [], 1: [] },
    };
    assert.equal(areGraphRelationsEqual(empty, empty), true);
    assert.equal(areGraphRelationsEqual(empty, isolated), true);
    assert.equal(areGraphRelationsEqual(snapshot, empty), false);
    const extended = {
        ...snapshot,
        nodes: [...snapshot.nodes, { path: 'Isolated.md' }],
        relations: { ...snapshot.relations, 2: [] },
    };
    assert.equal(areGraphRelationsEqual(snapshot, extended), true);
});

test('compares managed identities by stable file ID and other identities by path', () => {
    const renamed = {
        ...snapshot,
        nodes: [snapshot.nodes[0], { ...snapshot.nodes[1], path: 'ShadowNotes/Renamed.md' }],
    };
    assert.equal(areGraphRelationsEqual(snapshot, renamed), true);
    assert.equal(areGraphRelationsEqual(snapshot, {
        ...snapshot, nodes: [{ path: 'Renamed Project.md' }, snapshot.nodes[1]],
    }), false);
    assert.equal(areGraphRelationsEqual(snapshot, {
        ...snapshot, nodes: [snapshot.nodes[0], { ...snapshot.nodes[1], fileId: 'another-id' }],
    }), false);
    assert.equal(areGraphRelationsEqual(snapshot, {
        ...snapshot, nodes: [snapshot.nodes[0], { path: snapshot.nodes[1].path }],
    }), false);
});

test('keeps file ID and path identity namespaces and structured edge keys distinct', () => {
    const first = {
        version: 1,
        nodes: [{ path: 'Shadow.md', fileId: 'A.md' }, { path: 'A.md' }],
        relations: { 0: [1] },
    };
    assert.equal(areGraphRelationsEqual(first, first), true);
    assert.equal(areGraphRelationsEqual(first, { ...first, relations: { 1: [0] } }), false);
    const graph = (source, target) => ({
        version: 1, nodes: [{ path: source }, { path: target }], relations: { 0: [1] },
    });
    assert.equal(areGraphRelationsEqual(graph('a|b', 'c'), graph('a', 'b|c')), false);
    assert.equal(areGraphRelationsEqual(graph('a"b', 'c\\d'), graph('a"b', 'c\\d')), true);
});

test('rejects ambiguous participating file IDs but ignores isolated duplicate IDs', () => {
    const ambiguous = {
        version: 1,
        nodes: [{ path: 'A.md', fileId: 'id' }, { path: 'B.md', fileId: 'id' }, { path: 'C.md' }],
        relations: { 0: [2], 1: [2] },
    };
    const expected = { code: 'FILE_GRAPH_SNAPSHOT_INVALID' };
    assert.equal(isGraphSnapshot(ambiguous), true);
    for (const relations of [{ 0: [2], 1: [2] }, { 2: [0, 1] }, { 0: [1] }]) {
        const graph = { ...ambiguous, relations };
        assert.throws(() => areGraphRelationsEqual(graph, snapshot), expected);
        assert.throws(() => areGraphRelationsEqual(snapshot, graph), expected);
    }
    const oneParticipates = { ...ambiguous, relations: { 0: [2] } };
    const withoutIsolated = {
        version: 1, nodes: [ambiguous.nodes[0], ambiguous.nodes[2]], relations: { 0: [1] },
    };
    assert.equal(areGraphRelationsEqual(oneParticipates, withoutIsolated), true);
});

test('rejects invalid snapshots on either side of semantic comparison', () => {
    for (const invalid of [
        null,
        { ...snapshot, version: 2 },
        { ...snapshot, relations: { 0: [99] } },
        { ...snapshot, relations: { 0: [0] } },
        { ...snapshot, relations: { 0: [1, 1] } },
        { ...snapshot, nodes: [{ path: 'A.md' }, { path: 'A.md' }] },
    ]) {
        assert.throws(() => areGraphRelationsEqual(invalid, snapshot), { code: 'FILE_GRAPH_SNAPSHOT_INVALID' });
        assert.throws(() => areGraphRelationsEqual(snapshot, invalid), { code: 'FILE_GRAPH_SNAPSHOT_INVALID' });
    }
});
