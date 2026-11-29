import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJiti } from 'jiti';

const jiti = createJiti(import.meta.url);
const { FileGraphStorage } = await jiti.import('../../src/data/file-graph-storage.ts');
const { isGraphSnapshot } = await jiti.import('../../src/data/file-graph-data.ts');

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
