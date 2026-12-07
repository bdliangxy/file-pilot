import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
import { makePluginData } from '../factories/plugin-data.mjs';
// Test-only YAML support is provided by the installed dependency tree.
// eslint-disable-next-line import/no-extraneous-dependencies -- Test-only YAML parser is transitively installed.
import YAML from 'yaml';
import {
    makeFileRecord,
    makeScannedFolder,
} from '../factories/file-record.mjs';
import {
    TFile,
    getFrontMatterInfo,
    parseYaml,
    stringifyYaml,
} from '../fakes/file-graph-obsidian.mjs';

const fakePath = fileURLToPath(
    new URL('../fakes/file-graph-obsidian.mjs', import.meta.url),
);
const jiti = createJiti(import.meta.url, {
    alias: { obsidian: fakePath },
});
const { FileGraphService } = await jiti.import(
    '../../src/core/file-graph-service.ts',
);
const { FileGraphWorkflowService } = await jiti.import('../../src/core/file-graph-workflow-service.ts');
const { buildPortalTree } = await jiti.import(
    '../../src/utils/portal-tree-utils.ts',
);
const { FilePilotError } = await jiti.import('../../src/error.ts');
const { PluginStateService } = await jiti.import('../../src/data/plugin-state-service.ts');

function makeFolder(id, path, extra = {}) {
    return {
        ...makeScannedFolder(path),
        id,
        status: 'available',
        shadowNotePath: `ShadowNotes/${id}.md`,
        ...extra,
    };
}

async function createFixture({
    records = [],
    activeGraphName = 'Saved',
    projectName = 'Project',
    portalContent = '---\ntitle: Project\n---\n\n# Overview\n',
    missingPaths = [],
    noteContents = {},
    extraFiles = {},
    resolvedLinks = {},
    caches = {},
} = {}) {
    const contents = new Map();
    const entries = new Map();
    const writes = [];
    const linkCalls = [];
    const dataWrites = [];
    const missing = new Set(missingPaths);

    function addFile(path, content) {
        if (missing.has(path)) return;
        entries.set(path, new TFile(path));
        contents.set(path, content);
    }

    addFile(`${projectName}.md`, portalContent);
    for (const record of records) {
        addFile(
            record.shadowNotePath,
            noteContents[record.shadowNotePath] ??
                `---\nfile-id: "${record.id}"\ntags:\n  - preserved\n---\n\n## File Summary\n\nKeep summary.\n`,
        );
    }

    for (const [path, content] of Object.entries(extraFiles)) {
        addFile(path, content);
    }

    const app = {
        vault: {
            getAbstractFileByPath: path => entries.get(path) ?? null,
            getFileByPath: path => entries.get(path) ?? null,
            getMarkdownFiles: () => [...entries.values()].filter(file => file.extension === 'md'),
            read: async file => contents.get(file.path),
        },
        metadataCache: {
            resolvedLinks,
            getFileCache: file => caches[file.path] ?? null,
            getFirstLinkpathDest(linkpath) {
                const direct = entries.get(linkpath) ?? entries.get(`${linkpath}.md`);
                if (direct) return direct;
                const matches = [...entries.values()].filter(file =>
                    file.path.endsWith(`/${linkpath}`) ||
                    file.path.endsWith(`/${linkpath}.md`),
                );
                return matches.length === 1 ? matches[0] : null;
            },
            fileToLinktext(file, sourcePath, omitMdExtension) {
                linkCalls.push({ file, sourcePath, omitMdExtension });
                return file.path.replace(/\.md$/, '');
            },
        },
        fileManager: {
            async processFrontMatter(file, callback) {
                const previous = contents.get(file.path);
                const info = getFrontMatterInfo(previous);
                const original = info.exists ? parseYaml(info.frontmatter) : {};
                const frontmatter = original ?? {};
                callback(frontmatter);
                const body = info.exists
                    ? previous.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
                    : previous;
                contents.set(
                    file.path,
                    `---\n${stringifyYaml(frontmatter)}---\n${body}`,
                );
                writes.push(file.path);
            },
        },
    };
    const adapter = {
        loadData: async () => makePluginData({ activeGraphName }),
        saveData: async data => { dataWrites.push(structuredClone(data)); },
    };
    const stateService = new PluginStateService(adapter);
    await stateService.load();
    stateService.getProjectName = () => projectName;
    stateService.getFileRecords = () => structuredClone(records);
    const service = new FileGraphService(app, stateService);
    const workflow = new FileGraphWorkflowService(service, {}, stateService);
    const tree = buildPortalTree(records, projectName);

    function properties(path) {
        const content = contents.get(path);
        const info = getFrontMatterInfo(content);
        return info.exists ? YAML.parse(info.frontmatter) : {};
    }

    return { app, service, workflow, tree, contents, entries, writes, linkCalls, properties, stateService, adapter, dataWrites };
}

// Exercise the real application workflow without accessing snapshot storage.
async function applyLocationSnapshot(f, snapshot = f.service.buildLocationGraph(f.tree)) {
    return f.workflow.applyGraphSnapshot(snapshot, 'location', 'location', 'File Location');
}

async function applyLocationAndCount(f, snapshot) {
    const result = await applyLocationSnapshot(f, snapshot);
    assert.equal(result.status, 'success');
    assert.deepEqual(result.resolution.missingNodes, []);
    assert.deepEqual(result.resolution.conflictingNodes, []);
    return { updatedNoteCount: result.updatedNoteCount, unchangedNoteCount: result.unchangedNoteCount };
}

// Test the shared node context and single-node resolver directly.
test('graph node context includes only existing Markdown notes within its scope', async () => {
    const record = makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/report.md' });
    const missing = makeFileRecord('File00000002', { path: 'missing.pdf', shadowNotePath: 'ShadowNotes/missing.md' });
    const nonMarkdown = makeFileRecord('File00000003', { path: 'image.png', shadowNotePath: 'ShadowNotes/image.png' });
    const f = await createFixture({
        records: [record, missing, nonMarkdown],
        missingPaths: [missing.shadowNotePath],
        extraFiles: {
            'Plan.md': '---\nfile-id: "File00000001"\n---\n',
            'Image.png': '',
        },
    });

    const location = f.service.getGraphNodeContext('location');
    assert.deepEqual(new Set(location.notes.map(note => note.path)), new Set(['Project.md', record.shadowNotePath]));
    assert.deepEqual(location.identities, new Map([
        ['Project.md', { path: 'Project.md' }],
        [record.shadowNotePath, { path: record.shadowNotePath, fileId: record.id }],
    ]));

    const all = f.service.getGraphNodeContext('all');
    assert.deepEqual(new Set(all.notes.map(note => note.path)), new Set(['Project.md', record.shadowNotePath, 'Plan.md']));
    assert.deepEqual(all.identities, new Map([
        ...location.identities,
        ['Plan.md', { path: 'Plan.md' }],
    ]));
});

test('resolves a Shadow Note by FileRecord ID and current path rather than its saved path', async () => {
    const record = makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/renamed.md' });
    const f = await createFixture({
        records: [record],
        extraFiles: { 'ShadowNotes/old.md': 'Unrelated note.' },
    });
    const index = f.stateService.getFileRecordIndex();
    const identity = { path: 'ShadowNotes/old.md', fileId: record.id };

    for (const scope of ['location', 'all']) {
        const context = f.service.getGraphNodeContext(scope);
        assert.deepEqual(f.service.resolveGraphNode(identity, context, index), {
            status: 'resolved',
            note: f.entries.get(record.shadowNotePath),
        });
    }
});

test('does not fall back to the saved path or a claimed file-id when a FileRecord is missing', async () => {
    const record = makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/report.md' });
    const f = await createFixture({
        records: [record],
        extraFiles: { 'Plan.md': '---\nfile-id: "File00000002"\n---\n' },
    });
    const context = f.service.getGraphNodeContext('all');
    const index = f.stateService.getFileRecordIndex();

    for (const identity of [
        { path: record.shadowNotePath, fileId: 'File00000002' },
        { path: record.shadowNotePath, fileId: 'file00000001' },
        { path: 'Plan.md', fileId: 'File00000002' },
    ]) {
        assert.deepEqual(f.service.resolveGraphNode(identity, context, index), { status: 'missing' });
    }
});

test('reports missing or non-Markdown Shadow Notes even when their FileRecords exist', async () => {
    const missing = makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/missing.md' });
    const nonMarkdown = makeFileRecord('File00000002', { path: 'image.png', shadowNotePath: 'ShadowNotes/image.png' });
    const f = await createFixture({ records: [missing, nonMarkdown], missingPaths: [missing.shadowNotePath] });
    const index = f.stateService.getFileRecordIndex();

    for (const scope of ['location', 'all']) {
        const context = f.service.getGraphNodeContext(scope);
        for (const record of [missing, nonMarkdown]) {
            assert.deepEqual(f.service.resolveGraphNode({
                path: record.shadowNotePath, fileId: record.id,
            }, context, index), { status: 'missing' });
        }
    }
});

test('resolves path-only nodes within scope without reading or changing note contents or graph state', async () => {
    const f = await createFixture({ extraFiles: { 'Plan.md': '# Plan', 'Image.png': '' } });
    const originalContents = new Map(f.contents);
    const originalState = f.stateService.getGraphState();
    const index = f.stateService.getFileRecordIndex();
    f.app.vault.read = () => assert.fail('Identity resolution must not read note contents');

    for (const scope of ['location', 'all']) {
        const context = f.service.getGraphNodeContext(scope);
        const resolve = path => f.service.resolveGraphNode({ path }, context, index);
        assert.deepEqual(resolve('Project.md'), { status: 'resolved', note: f.entries.get('Project.md') });
        assert.deepEqual(resolve('Plan.md'), scope === 'all'
            ? { status: 'resolved', note: f.entries.get('Plan.md') }
            : { status: 'missing' });
        assert.deepEqual(resolve('plan.md'), { status: 'missing' });
        assert.deepEqual(resolve('Deleted.md'), { status: 'missing' });
        assert.deepEqual(resolve('Image.png'), { status: 'missing' });
    }

    assert.deepEqual(f.contents, originalContents);
    assert.deepEqual(f.stateService.getGraphState(), originalState);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.dataWrites, []);
});

test('resolves a complete snapshot using current Shadow Note paths and directed relations', async () => {
    const record = makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/renamed.md' });
    const f = await createFixture({
        records: [record],
        extraFiles: { 'Plan.md': '# Plan', 'Isolated.md': '# Isolated' },
    });
    const snapshot = {
        version: 1,
        nodes: [
            { path: 'Project.md' },
            { path: 'ShadowNotes/old.md', fileId: record.id },
            { path: 'Plan.md' },
        ],
        relations: { 0: [1, 2], 1: [2], 2: [0] },
    };

    const result = f.service.resolveGraphSnapshot(snapshot, 'all');
    assert.deepEqual(result, {
        resolvedNodes: new Map([
            [0, f.entries.get('Project.md')],
            [1, f.entries.get(record.shadowNotePath)],
            [2, f.entries.get('Plan.md')],
        ]),
        missingNodes: [],
        conflictingNodes: [],
        extraNotePaths: ['Isolated.md'],
        restorableRelations: [
            { sourceIndex: 0, targetIndex: 1 },
            { sourceIndex: 0, targetIndex: 2 },
            { sourceIndex: 1, targetIndex: 2 },
            { sourceIndex: 2, targetIndex: 0 },
        ],
        skippedRelations: [],
        snapshotNodeCount: 3,
        vaultNoteCount: 4,
        scopeNoteCount: 4,
        totalRelationCount: 4,
    });
});

test('classifies missing nodes and every affected directed relation exactly once', async () => {
    const record = makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/missing.md' });
    const f = await createFixture({
        records: [record],
        missingPaths: [record.shadowNotePath],
        extraFiles: { 'Plan.md': '# Plan', 'Old.md': '# Reused path' },
    });
    const snapshot = {
        version: 1,
        nodes: [
            { path: 'Project.md' },
            { path: record.shadowNotePath, fileId: record.id },
            { path: 'Old.md', fileId: 'File00000002' },
            { path: 'Plan.md' },
            { path: 'Deleted.md' },
        ],
        relations: { 0: [1, 3], 1: [2], 2: [3], 3: [4], 4: [0] },
    };

    const result = f.service.resolveGraphSnapshot(snapshot, 'all');
    assert.deepEqual(result.resolvedNodes, new Map([
        [0, f.entries.get('Project.md')],
        [3, f.entries.get('Plan.md')],
    ]));
    assert.deepEqual(result.missingNodes, [1, 2, 4]);
    assert.deepEqual(result.conflictingNodes, []);
    assert.deepEqual(result.extraNotePaths, ['Old.md']);
    assert.deepEqual(result.restorableRelations, [{ sourceIndex: 0, targetIndex: 3 }]);
    assert.deepEqual(result.skippedRelations, [
        { sourceIndex: 0, targetIndex: 1 },
        { sourceIndex: 1, targetIndex: 2 },
        { sourceIndex: 2, targetIndex: 3 },
        { sourceIndex: 3, targetIndex: 4 },
        { sourceIndex: 4, targetIndex: 0 },
    ]);
    assert.equal(result.totalRelationCount, 6);
    assert.equal(result.snapshotNodeCount, 5);
    assert.equal(result.scopeNoteCount, 3);
});

test('excludes all duplicate-ID matches from restoration without classifying them as extra notes', async () => {
    const record = makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/current.md' });
    const f = await createFixture({
        records: [record],
        extraFiles: { 'Plan.md': '# Plan', 'Isolated.md': '# Isolated' },
    });
    const snapshot = {
        version: 1,
        nodes: [
            { path: 'ShadowNotes/old.md', fileId: record.id },
            { path: 'Project.md' },
            { path: record.shadowNotePath, fileId: record.id },
            { path: 'ShadowNotes/older.md', fileId: record.id },
            { path: 'Plan.md' },
        ],
        relations: { 0: [2, 4], 1: [0, 4], 2: [3], 3: [1] },
    };

    const result = f.service.resolveGraphSnapshot(snapshot, 'all');
    assert.deepEqual(result.resolvedNodes, new Map([
        [1, f.entries.get('Project.md')],
        [4, f.entries.get('Plan.md')],
    ]));
    assert.deepEqual(result.missingNodes, []);
    assert.deepEqual(result.conflictingNodes, [{ path: record.shadowNotePath, nodeIndices: [0, 2, 3] }]);
    assert.deepEqual(result.extraNotePaths, ['Isolated.md']);
    assert.deepEqual(result.restorableRelations, [{ sourceIndex: 1, targetIndex: 4 }]);
    assert.deepEqual(result.skippedRelations, [
        { sourceIndex: 0, targetIndex: 2 },
        { sourceIndex: 0, targetIndex: 4 },
        { sourceIndex: 1, targetIndex: 0 },
        { sourceIndex: 2, targetIndex: 3 },
        { sourceIndex: 3, targetIndex: 1 },
    ]);
    assert.equal(result.totalRelationCount, 6);
});

test('reports separate ID and path collision groups together with missing nodes', async () => {
    const first = makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/a.md' });
    const second = makeFileRecord('File00000002', { path: 'b.pdf', shadowNotePath: 'ShadowNotes/b.md' });
    const f = await createFixture({ records: [first, second] });
    const snapshot = {
        version: 1,
        nodes: [
            { path: first.shadowNotePath },
            { path: 'ShadowNotes/old-b.md', fileId: second.id },
            { path: 'ShadowNotes/old-a.md', fileId: first.id },
            { path: second.shadowNotePath },
            { path: 'Deleted.md' },
            { path: 'Project.md' },
        ],
        relations: { 0: [1], 1: [3], 2: [4], 4: [5], 5: [0] },
    };

    const result = f.service.resolveGraphSnapshot(snapshot, 'location');
    assert.deepEqual(result.resolvedNodes, new Map([[5, f.entries.get('Project.md')]]));
    assert.deepEqual(result.missingNodes, [4]);
    assert.deepEqual(result.conflictingNodes, [
        { path: first.shadowNotePath, nodeIndices: [0, 2] },
        { path: second.shadowNotePath, nodeIndices: [1, 3] },
    ]);
    assert.deepEqual(result.extraNotePaths, []);
    assert.deepEqual(result.restorableRelations, []);
    assert.deepEqual(result.skippedRelations, [
        { sourceIndex: 0, targetIndex: 1 },
        { sourceIndex: 1, targetIndex: 3 },
        { sourceIndex: 2, targetIndex: 4 },
        { sourceIndex: 4, targetIndex: 5 },
        { sourceIndex: 5, targetIndex: 0 },
    ]);
    assert.equal(result.totalRelationCount, 5);
});

test('uses the selected graph scope for node resolution and extra notes while counting all Vault Markdown notes', async () => {
    const record = makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/report.md' });
    const folder = makeFolder('File00000002', 'Empty');
    const f = await createFixture({
        records: [record, folder],
        extraFiles: { 'Plan.md': '# Plan', 'Extra.md': '# Extra', 'Image.png': '' },
    });
    const snapshot = {
        version: 1,
        nodes: [
            { path: 'Project.md' },
            { path: record.shadowNotePath, fileId: record.id },
            { path: 'Plan.md' },
        ],
        relations: { 0: [1, 2] },
    };

    const location = f.service.resolveGraphSnapshot(snapshot, 'location');
    assert.deepEqual([...location.resolvedNodes.keys()], [0, 1]);
    assert.deepEqual(location.missingNodes, [2]);
    assert.deepEqual(location.conflictingNodes, []);
    assert.deepEqual(location.extraNotePaths, [folder.shadowNotePath]);
    assert.deepEqual(location.restorableRelations, [{ sourceIndex: 0, targetIndex: 1 }]);
    assert.deepEqual(location.skippedRelations, [{ sourceIndex: 0, targetIndex: 2 }]);
    assert.equal(location.vaultNoteCount, 5);
    assert.equal(location.scopeNoteCount, 3);
    assert.equal(location.totalRelationCount, 2);

    const all = f.service.resolveGraphSnapshot(snapshot, 'all');
    assert.deepEqual([...all.resolvedNodes.keys()], [0, 1, 2]);
    assert.deepEqual(all.missingNodes, []);
    assert.deepEqual(all.conflictingNodes, []);
    assert.deepEqual(all.extraNotePaths, [folder.shadowNotePath, 'Extra.md']);
    assert.deepEqual(all.restorableRelations, [
        { sourceIndex: 0, targetIndex: 1 },
        { sourceIndex: 0, targetIndex: 2 },
    ]);
    assert.deepEqual(all.skippedRelations, []);
    assert.equal(all.vaultNoteCount, 5);
    assert.equal(all.scopeNoteCount, 5);
    assert.equal(all.totalRelationCount, 2);
});

test('distinguishes an empty snapshot from one whose relations are entirely unresolvable', async () => {
    const f = await createFixture({ extraFiles: { 'Plan.md': '# Plan' } });
    const empty = f.service.resolveGraphSnapshot({ version: 1, nodes: [], relations: {} }, 'all');
    assert.deepEqual(empty, {
        resolvedNodes: new Map(),
        missingNodes: [],
        conflictingNodes: [],
        extraNotePaths: ['Project.md', 'Plan.md'],
        restorableRelations: [],
        skippedRelations: [],
        snapshotNodeCount: 0,
        vaultNoteCount: 2,
        scopeNoteCount: 2,
        totalRelationCount: 0,
    });

    const unavailable = f.service.resolveGraphSnapshot({
        version: 1,
        nodes: [{ path: 'Deleted-A.md' }, { path: 'Deleted-B.md' }],
        relations: { 0: [1] },
    }, 'all');
    assert.deepEqual(unavailable, {
        ...empty,
        missingNodes: [0, 1],
        skippedRelations: [{ sourceIndex: 0, targetIndex: 1 }],
        snapshotNodeCount: 2,
        totalRelationCount: 1,
    });
});

test('resolves isolated snapshot nodes and handles a Vault with no Markdown notes', async () => {
    const f = await createFixture({ missingPaths: ['Project.md'] });
    const snapshot = {
        version: 1,
        nodes: [{ path: 'Project.md' }],
        relations: { 0: [] },
    };

    const absent = f.service.resolveGraphSnapshot(snapshot, 'location');
    assert.deepEqual(absent, {
        resolvedNodes: new Map(),
        missingNodes: [0],
        conflictingNodes: [],
        extraNotePaths: [],
        restorableRelations: [],
        skippedRelations: [],
        snapshotNodeCount: 1,
        vaultNoteCount: 0,
        scopeNoteCount: 0,
        totalRelationCount: 0,
    });

    const note = new TFile('Project.md');
    f.entries.set(note.path, note);
    const present = f.service.resolveGraphSnapshot(snapshot, 'location');
    assert.deepEqual(present, {
        ...absent,
        resolvedNodes: new Map([[0, note]]),
        missingNodes: [],
        vaultNoteCount: 1,
        scopeNoteCount: 1,
    });
});

test('rejects structurally invalid snapshots before consulting Vault or FileRecord state', async () => {
    const f = await createFixture();
    f.app.vault.getMarkdownFiles = () => assert.fail('Invalid snapshots must not query the Vault');
    f.app.vault.getFileByPath = () => assert.fail('Invalid snapshots must not query the Vault');
    f.stateService.getFileRecords = () => assert.fail('Invalid snapshots must not query records');

    const validNodes = [{ path: 'Project.md' }, { path: 'Plan.md' }];
    for (const snapshot of [
        { version: 2, nodes: validNodes, relations: {} },
        { version: 1, nodes: [validNodes[0], validNodes[0]], relations: {} },
        { version: 1, nodes: validNodes, relations: { 0: [2] } },
        { version: 1, nodes: validNodes, relations: { 0: [0] } },
        { version: 1, nodes: validNodes, relations: { 0: [1, 1] } },
    ]) {
        assert.throws(() => f.service.resolveGraphSnapshot(snapshot, 'all'), {
            code: 'FILE_GRAPH_SNAPSHOT_INVALID',
        });
    }
});

test('snapshot resolution does not mutate the snapshot, read note bodies, write links, or change graph state', async () => {
    const record = makeFileRecord('File00000001');
    const f = await createFixture({
        records: [record],
        portalContent: '---\nfile-pilot-links:\n  - "[[Old]]"\n---\n',
        extraFiles: { 'Plan.md': '# Plan' },
    });
    const snapshot = {
        version: 1,
        nodes: [
            { path: 'Project.md' },
            { path: record.shadowNotePath, fileId: record.id },
            { path: 'Old.md', fileId: record.id },
            { path: 'Deleted.md' },
            { path: 'Plan.md' },
        ],
        relations: { 0: [1, 4], 2: [3] },
    };
    const original = structuredClone(snapshot);
    const contents = new Map(f.contents);
    const state = f.stateService.getGraphState();
    f.app.vault.read = () => assert.fail('Resolution must not read note bodies');
    f.app.fileManager.processFrontMatter = () => assert.fail('Resolution must not write links');
    f.stateService.setGraphState = () => assert.fail('Resolution must not change graph state');

    const result = f.service.resolveGraphSnapshot(snapshot, 'all');
    assert.equal(result.restorableRelations.length, 1);
    assert.equal(result.skippedRelations.length, 2);
    assert.deepEqual(snapshot, original);
    assert.deepEqual(f.contents, contents);
    assert.deepEqual(f.stateService.getGraphState(), state);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.linkCalls, []);
    assert.deepEqual(f.dataWrites, []);
});

test('builds a directed graph update plan from resolved current note identities without writing', async () => {
    const record = makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/renamed.md' });
    const f = await createFixture({
        records: [record],
        extraFiles: { 'Plan.md': '# Plan', 'Isolated.md': '# Isolated' },
    });
    const snapshot = {
        version: 1,
        nodes: [
            { path: 'Project.md' },
            { path: 'ShadowNotes/old.md', fileId: record.id },
            { path: 'Plan.md' },
        ],
        relations: { 0: [1, 2], 1: [2], 2: [0] },
    };
    const original = structuredClone(snapshot);
    const resolution = f.service.resolveGraphSnapshot(snapshot, 'all');
    const contents = new Map(f.contents);
    const state = f.stateService.getGraphState();
    f.app.fileManager.processFrontMatter = () => assert.fail('Planning must not write notes');
    f.stateService.markGraphDirty = () => assert.fail('Planning must not mark the graph dirty');
    f.stateService.setGraphState = () => assert.fail('Planning must not change graph state');

    const plan = await f.service.buildGraphUpdatePlan(resolution, 'all');

    assert.deepEqual(plan, {
        updates: [
            { note: f.entries.get('Project.md'), previousLinks: undefined, nextLinks: ['[[ShadowNotes/renamed]]', '[[Plan]]'] },
            { note: f.entries.get(record.shadowNotePath), previousLinks: undefined, nextLinks: ['[[Plan]]'] },
            { note: f.entries.get('Plan.md'), previousLinks: undefined, nextLinks: ['[[Project]]'] },
        ],
        unchangedNoteCount: 1,
    });
    assert.deepEqual(f.linkCalls, [
        { file: f.entries.get(record.shadowNotePath), sourcePath: 'Project.md', omitMdExtension: true },
        { file: f.entries.get('Plan.md'), sourcePath: 'Project.md', omitMdExtension: true },
        { file: f.entries.get('Plan.md'), sourcePath: record.shadowNotePath, omitMdExtension: true },
        { file: f.entries.get('Project.md'), sourcePath: 'Plan.md', omitMdExtension: true },
    ]);
    assert.deepEqual(snapshot, original);
    assert.deepEqual(resolution, f.service.resolveGraphSnapshot(snapshot, 'all'));
    assert.deepEqual(f.contents, contents);
    assert.deepEqual(f.stateService.getGraphState(), state);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.dataWrites, []);
});

test('full replacement skips conflicting and missing target relations but clears old links on all affected notes', async () => {
    const first = makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/shared.md' });
    const second = makeFileRecord('File00000002', { path: 'docs/other.pdf', shadowNotePath: first.shadowNotePath });
    const f = await createFixture({
        records: [first, second],
        portalContent: '---\nfile-pilot-links: ["[[ShadowNotes/shared]]", "[[Deleted]]"]\n---\n',
        noteContents: { [first.shadowNotePath]: '---\nfile-pilot-links: ["[[Project]]"]\n---\n' },
        extraFiles: {
            'Plan.md': '---\nfile-pilot-links: ["[[ShadowNotes/shared]]"]\n---\n',
            'Extra.md': '---\nfile-pilot-links: ["[[Plan]]"]\n---\n',
        },
    });
    const snapshot = {
        version: 1,
        nodes: [
            { path: 'Project.md' },
            { path: 'ShadowNotes/old-a.md', fileId: first.id },
            { path: 'ShadowNotes/old-b.md', fileId: second.id },
            { path: 'Deleted.md' },
            { path: 'Plan.md' },
        ],
        relations: { 0: [1, 3, 4], 1: [4], 2: [0], 4: [2, 3] },
    };
    const resolution = f.service.resolveGraphSnapshot(snapshot, 'all');
    assert.deepEqual(resolution.conflictingNodes, [{ path: first.shadowNotePath, nodeIndices: [1, 2] }]);
    assert.deepEqual(resolution.missingNodes, [3]);
    assert.deepEqual(resolution.restorableRelations, [{ sourceIndex: 0, targetIndex: 4 }]);

    const plan = await f.service.buildGraphUpdatePlan(resolution, 'all');

    assert.deepEqual(plan, {
        updates: [
            { note: f.entries.get('Project.md'), previousLinks: ['[[ShadowNotes/shared]]', '[[Deleted]]'], nextLinks: ['[[Plan]]'] },
            { note: f.entries.get(first.shadowNotePath), previousLinks: ['[[Project]]'], nextLinks: [] },
            { note: f.entries.get('Plan.md'), previousLinks: ['[[ShadowNotes/shared]]'], nextLinks: [] },
            { note: f.entries.get('Extra.md'), previousLinks: ['[[Plan]]'], nextLinks: [] },
        ],
        unchangedNoteCount: 0,
    });
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.dataWrites, []);
});

test('full replacement skips semantically equivalent links regardless of order, aliases, spelling or duplicates', async () => {
    const record = makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/report.md' });
    const f = await createFixture({
        records: [record],
        portalContent: '---\nfile-pilot-links: ["[[Plan|Alias]]", "[[report]]", "[[ShadowNotes/report.md]]"]\n---\n',
        extraFiles: { 'Plan.md': '# Plan' },
    });
    const snapshot = {
        version: 1,
        nodes: [{ path: 'Project.md' }, { path: record.shadowNotePath, fileId: record.id }, { path: 'Plan.md' }],
        relations: { 0: [1, 2] },
    };

    const plan = await f.service.buildGraphUpdatePlan(f.service.resolveGraphSnapshot(snapshot, 'all'), 'all');

    assert.deepEqual(plan, { updates: [], unchangedNoteCount: 3 });
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.dataWrites, []);
});

test('full replacement removes unresolved, non-Markdown and malformed old links even when valid relationships match', async () => {
    const old = ['[[Plan]]', '[[Missing]]', '[[Image.png]]', 'not a wikilink'];
    const f = await createFixture({
        portalContent: '---\n' + stringifyYaml({ 'file-pilot-links': old }) + '---\n',
        extraFiles: { 'Plan.md': '# Plan', 'Image.png': '' },
    });
    const snapshot = {
        version: 1,
        nodes: [{ path: 'Project.md' }, { path: 'Plan.md' }],
        relations: { 0: [1] },
    };

    const plan = await f.service.buildGraphUpdatePlan(f.service.resolveGraphSnapshot(snapshot, 'all'), 'all');

    assert.deepEqual(plan, {
        updates: [{ note: f.entries.get('Project.md'), previousLinks: old, nextLinks: ['[[Plan]]'] }],
        unchangedNoteCount: 1,
    });
    assert.deepEqual(f.writes, []);
});

test('an empty snapshot clears existing links without creating empty properties on untouched notes', async () => {
    const f = await createFixture({
        portalContent: '---\nfile-pilot-links: ["[[Plan]]"]\n---\n',
        extraFiles: {
            'Plan.md': '# Plan',
            'Empty.md': '---\nfile-pilot-links: []\n---\n',
            'MissingLink.md': '---\nfile-pilot-links: ["[[Deleted]]"]\n---\n',
        },
    });
    const snapshot = { version: 1, nodes: [], relations: {} };

    const plan = await f.service.buildGraphUpdatePlan(f.service.resolveGraphSnapshot(snapshot, 'all'), 'all');

    assert.deepEqual(plan, {
        updates: [
            { note: f.entries.get('Project.md'), previousLinks: ['[[Plan]]'], nextLinks: [] },
            { note: f.entries.get('MissingLink.md'), previousLinks: ['[[Deleted]]'], nextLinks: [] },
        ],
        unchangedNoteCount: 2,
    });
    assert.equal(Object.hasOwn(f.properties('Plan.md'), 'file-pilot-links'), false);
    assert.deepEqual(f.properties('Empty.md')['file-pilot-links'], []);
    assert.deepEqual(f.writes, []);
});

test('records an empty original property separately from a missing original property', async () => {
    const f = await createFixture({
        portalContent: '---\nfile-pilot-links: []\n---\n',
        extraFiles: { 'Plan.md': '# Plan' },
    });
    const snapshot = {
        version: 1,
        nodes: [{ path: 'Project.md' }, { path: 'Plan.md' }],
        relations: { 0: [1], 1: [0] },
    };

    const plan = await f.service.buildGraphUpdatePlan(f.service.resolveGraphSnapshot(snapshot, 'all'), 'all');

    assert.deepEqual(plan, {
        updates: [
            { note: f.entries.get('Project.md'), previousLinks: [], nextLinks: ['[[Plan]]'] },
            { note: f.entries.get('Plan.md'), previousLinks: undefined, nextLinks: ['[[Project]]'] },
        ],
        unchangedNoteCount: 0,
    });
});

test('location replacement clears obsolete scoped links while preserving outside and unresolved links', async () => {
    const first = makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/a.md' });
    const second = makeFileRecord('File00000002', { path: 'docs/b.pdf', shadowNotePath: 'ShadowNotes/b.md' });
    const f = await createFixture({
        records: [first, second],
        portalContent: '---\nfile-pilot-links: ["[[ShadowNotes/b]]", "[[Plan]]", "[[Deleted]]"]\n---\n',
        noteContents: { [second.shadowNotePath]: '---\nfile-pilot-links: ["[[Project]]", "[[Plan]]"]\n---\n' },
        extraFiles: { 'Plan.md': '---\nfile-pilot-links: ["[[Project]]"]\n---\n' },
    });
    const snapshot = {
        version: 1,
        nodes: [{ path: 'Project.md' }, { path: first.shadowNotePath, fileId: first.id }],
        relations: { 0: [1] },
    };
    const read = f.app.vault.read;
    f.app.vault.read = async note => {
        assert.notEqual(note.path, 'Plan.md');
        return read(note);
    };

    const plan = await f.service.buildGraphUpdatePlan(f.service.resolveGraphSnapshot(snapshot, 'location'), 'location');

    assert.deepEqual(plan, {
        updates: [
            { note: f.entries.get('Project.md'), previousLinks: ['[[ShadowNotes/b]]', '[[Plan]]', '[[Deleted]]'], nextLinks: ['[[ShadowNotes/a]]', '[[Plan]]', '[[Deleted]]'] },
            { note: f.entries.get(second.shadowNotePath), previousLinks: ['[[Project]]', '[[Plan]]'], nextLinks: ['[[Plan]]'] },
        ],
        unchangedNoteCount: 1,
    });
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.dataWrites, []);
});

test('location replacement skips equivalent scoped relationships without rewriting preserved links', async () => {
    const first = makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/a.md' });
    const second = makeFileRecord('File00000002', { path: 'docs/b.pdf', shadowNotePath: 'ShadowNotes/b.md' });
    const f = await createFixture({
        records: [first, second],
        portalContent: '---\nfile-pilot-links: ["[[b]]", "[[Plan]]", "[[a|Alias]]", "[[Deleted]]"]\n---\n',
        extraFiles: { 'Plan.md': '# Plan' },
    });
    const snapshot = {
        version: 1,
        nodes: [{ path: 'Project.md' }, { path: first.shadowNotePath, fileId: first.id }, { path: second.shadowNotePath, fileId: second.id }],
        relations: { 0: [1, 2] },
    };

    const plan = await f.service.buildGraphUpdatePlan(f.service.resolveGraphSnapshot(snapshot, 'location'), 'location');

    assert.deepEqual(plan, { updates: [], unchangedNoteCount: 3 });
});

test('location resolution can drive full Vault replacement when switching to the default graph', async () => {
    const record = makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/report.md' });
    const f = await createFixture({
        records: [record],
        portalContent: '---\nfile-pilot-links: ["[[report]]", "[[Plan]]"]\n---\n',
        extraFiles: { 'Plan.md': '---\nfile-pilot-links: ["[[Project]]"]\n---\n' },
    });
    const snapshot = {
        version: 1,
        nodes: [{ path: 'Project.md' }, { path: record.shadowNotePath, fileId: record.id }],
        relations: { 0: [1] },
    };
    const resolution = f.service.resolveGraphSnapshot(snapshot, 'location');

    const plan = await f.service.buildGraphUpdatePlan(resolution, 'all');

    assert.deepEqual(plan, {
        updates: [
            { note: f.entries.get('Project.md'), previousLinks: ['[[report]]', '[[Plan]]'], nextLinks: ['[[ShadowNotes/report]]'] },
            { note: f.entries.get('Plan.md'), previousLinks: ['[[Project]]'], nextLinks: [] },
        ],
        unchangedNoteCount: 1,
    });
});

test('graph update planning rejects invalid YAML and managed property types before any write', async () => {
    for (const content of [
        '---\nfile-pilot-links: [\n---\n',
        '---\n- invalid\n---\n',
        '---\nfile-pilot-links: invalid\n---\n',
        '---\nfile-pilot-links: [42]\n---\n',
        '---\nfile-pilot-links: null\n---\n',
    ]) {
        const f = await createFixture({
            portalContent: '---\nfile-pilot-links: ["[[Deleted]]"]\n---\n',
            extraFiles: { 'Invalid.md': content },
        });
        const resolution = f.service.resolveGraphSnapshot({ version: 1, nodes: [], relations: {} }, 'all');
        const before = new Map(f.contents);
        await assert.rejects(f.service.buildGraphUpdatePlan(resolution, 'all'), { code: 'FILE_GRAPH_FRONTMATTER_INVALID' });
        assert.deepEqual(f.contents, before);
        assert.deepEqual(f.writes, []);
        assert.deepEqual(f.dataWrites, []);
    }
});

test('graph update planning propagates file read failures without changing notes or graph state', async () => {
    const f = await createFixture({
        portalContent: '---\nfile-pilot-links: ["[[Deleted]]"]\n---\n',
        extraFiles: { 'Unreadable.md': '# Unreadable' },
    });
    const resolution = f.service.resolveGraphSnapshot({ version: 1, nodes: [], relations: {} }, 'all');
    const error = new Error('Read failed');
    const read = f.app.vault.read;
    f.app.vault.read = async note => {
        if (note.path === 'Unreadable.md') throw error;
        return read(note);
    };
    const before = new Map(f.contents);
    const state = f.stateService.getGraphState();

    await assert.rejects(f.service.buildGraphUpdatePlan(resolution, 'all'), err => err === error);

    assert.deepEqual(f.contents, before);
    assert.deepEqual(f.stateService.getGraphState(), state);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.dataWrites, []);
});

test('an inconsistent internal resolution result raises an internal error before reading notes', async () => {
    const f = await createFixture();
    const resolution = f.service.resolveGraphSnapshot({ version: 1, nodes: [], relations: {} }, 'all');
    resolution.restorableRelations.push({ sourceIndex: 0, targetIndex: 1 });
    f.app.vault.read = () => assert.fail('Inconsistent resolution must not read notes');

    await assert.rejects(
        f.service.buildGraphUpdatePlan(resolution, 'all'),
        err => err instanceof Error && !(err instanceof FilePilotError) && err.message === 'Restorable relationship has an unresolved endpoint',
    );
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.dataWrites, []);
});

test('executes a resolved graph update plan sequentially and preserves unrelated note content', async () => {
    const record = makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/report.md' });
    const f = await createFixture({
        records: [record],
        portalContent: '---\ntitle: Project\nfile-pilot-links: ["[[Old]]"]\n---\n\n# Overview\n[[Unmanaged]]\n',
        extraFiles: {
            'Plan.md': '---\nfile-pilot-links: ["[[Project]]"]\ntags: [keep]\n---\n\n# Plan\n',
            'Untouched.md': '# Untouched\n',
        },
    });
    const snapshot = {
        version: 1,
        nodes: [{ path: 'Project.md' }, { path: record.shadowNotePath, fileId: record.id }, { path: 'Plan.md' }],
        relations: { 0: [1], 1: [2] },
    };
    const plan = await f.service.buildGraphUpdatePlan(f.service.resolveGraphSnapshot(snapshot, 'all'), 'all');
    const before = new Map(f.contents);
    const state = f.stateService.getGraphState();
    const originalUpdates = plan.updates.map(update => ({
        ...update,
        previousLinks: update.previousLinks?.slice(),
        nextLinks: update.nextLinks.slice(),
    }));
    const process = f.app.fileManager.processFrontMatter;
    let active = false;
    f.app.fileManager.processFrontMatter = async (note, callback) => {
        assert.equal(active, false, 'Writes must not overlap');
        active = true;
        try {
            await Promise.resolve();
            await process(note, callback);
        } finally {
            active = false;
        }
    };
    f.app.vault.read = () => assert.fail('Execution must not read note bodies again');
    f.app.metadataCache.getFirstLinkpathDest = () => assert.fail('Execution must not resolve links again');
    f.stateService.markGraphDirty = () => assert.fail('Execution must not mark the graph dirty');
    f.stateService.setGraphState = () => assert.fail('Execution must not change graph state');

    const result = await f.service.executeGraphUpdatePlan(plan);

    assert.deepEqual(result, { status: 'success', updatedNoteCount: 3, unchangedNoteCount: 1 });
    assert.deepEqual(f.writes, ['Project.md', record.shadowNotePath, 'Plan.md']);
    assert.deepEqual(f.properties('Project.md'), { title: 'Project', 'file-pilot-links': ['[[ShadowNotes/report]]'] });
    assert.deepEqual(f.properties(record.shadowNotePath), {
        'file-id': record.id, tags: ['preserved'], 'file-pilot-links': ['[[Plan]]'],
    });
    assert.deepEqual(f.properties('Plan.md'), { 'file-pilot-links': [], tags: ['keep'] });
    for (const path of f.writes) {
        const body = content => content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
        assert.equal(body(f.contents.get(path)), body(before.get(path)));
    }
    assert.equal(f.contents.get('Untouched.md'), before.get('Untouched.md'));
    assert.deepEqual(plan.updates, originalUpdates);
    assert.deepEqual(f.stateService.getGraphState(), state);
    assert.deepEqual(f.dataWrites, []);
});

test('an empty update plan succeeds without touching notes or graph state', async () => {
    const f = await createFixture();
    const state = f.stateService.getGraphState();
    f.app.fileManager.processFrontMatter = () => assert.fail('Empty plans must not write');
    f.app.vault.read = () => assert.fail('Empty plans must not read');
    const result = await f.service.executeGraphUpdatePlan({ updates: [], unchangedNoteCount: 1 });
    assert.deepEqual(result, { status: 'success', updatedNoteCount: 0, unchangedNoteCount: 1 });
    assert.deepEqual(f.stateService.getGraphState(), state);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.dataWrites, []);
});

test('a failure on the first write attempts to restore that note and stops the remaining writes', async () => {
    const f = await createFixture({
        portalContent: '---\nfile-pilot-links: ["[[Old]]"]\n---\n',
        extraFiles: { 'Plan.md': '---\nfile-pilot-links: ["[[Project]]"]\n---\n' },
    });
    const resolution = f.service.resolveGraphSnapshot({ version: 1, nodes: [], relations: {} }, 'all');
    const plan = await f.service.buildGraphUpdatePlan(resolution, 'all');
    const before = new Map(f.contents);
    const error = new Error('First write failed');
    const attempts = [];
    const process = f.app.fileManager.processFrontMatter;
    f.app.fileManager.processFrontMatter = async (note, callback) => {
        attempts.push(note.path);
        if (attempts.length === 1) throw error;
        await process(note, callback);
    };

    const result = await f.service.executeGraphUpdatePlan(plan);

    assert.deepEqual(result, {
        status: 'failure', failedNotePath: 'Project.md', error, rollbackFailures: [],
    });
    assert.deepEqual(attempts, ['Project.md', 'Project.md']);
    assert.deepEqual(f.properties('Project.md')['file-pilot-links'], ['[[Old]]']);
    assert.equal(f.contents.get('Plan.md'), before.get('Plan.md'));
    assert.deepEqual(f.dataWrites, []);
});

test('a write that modifies a note before throwing rolls back all attempted updates in reverse order', async () => {
    const f = await createFixture({
        portalContent: '---\ntitle: Project\n---\n\n# Overview\n',
        extraFiles: {
            'Empty.md': '---\nfile-pilot-links: []\n---\n',
            'Existing.md': '---\nfile-pilot-links: ["[[Old]]", "[[Other]]"]\ntags: [keep]\n---\n\n# Existing\n',
            'Later.md': '---\nfile-pilot-links: ["[[Old]]"]\n---\n',
        },
    });
    const snapshot = {
        version: 1,
        nodes: [{ path: 'Project.md' }, { path: 'Empty.md' }, { path: 'Existing.md' }, { path: 'Later.md' }],
        relations: { 0: [1], 1: [2], 2: [3], 3: [0] },
    };
    const plan = await f.service.buildGraphUpdatePlan(f.service.resolveGraphSnapshot(snapshot, 'all'), 'all');
    const before = new Map(f.contents);
    const state = f.stateService.getGraphState();
    const originalUpdates = plan.updates.map(update => ({
        ...update,
        previousLinks: update.previousLinks?.slice(),
        nextLinks: update.nextLinks.slice(),
    }));
    const error = new Error('Write failed after modifying the note');
    const attempts = [];
    const process = f.app.fileManager.processFrontMatter;
    f.app.fileManager.processFrontMatter = async (note, callback) => {
        attempts.push(note.path);
        await process(note, callback);
        if (attempts.length === 3) throw error;
    };

    const result = await f.service.executeGraphUpdatePlan(plan);

    assert.deepEqual(result, {
        status: 'failure', failedNotePath: 'Existing.md', error, rollbackFailures: [],
    });
    assert.deepEqual(attempts, [
        'Project.md', 'Empty.md', 'Existing.md', 'Existing.md', 'Empty.md', 'Project.md',
    ]);
    assert.deepEqual(f.properties('Project.md'), { title: 'Project' });
    assert.deepEqual(f.properties('Empty.md'), { 'file-pilot-links': [] });
    assert.deepEqual(f.properties('Existing.md'), { 'file-pilot-links': ['[[Old]]', '[[Other]]'], tags: ['keep'] });
    assert.equal(f.contents.get('Later.md'), before.get('Later.md'));
    for (const path of ['Project.md', 'Existing.md']) {
        const body = content => content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
        assert.equal(body(f.contents.get(path)), body(before.get(path)));
    }
    assert.deepEqual(plan.updates, originalUpdates);
    assert.deepEqual(f.stateService.getGraphState(), state);
    assert.deepEqual(f.dataWrites, []);
});

test('reports every rollback failure and continues restoring remaining notes', async () => {
    const f = await createFixture({
        portalContent: '---\nfile-pilot-links: ["[[Old]]"]\n---\n',
        extraFiles: {
            'B.md': '---\nfile-pilot-links: ["[[Old]]"]\n---\n',
            'C.md': '---\nfile-pilot-links: ["[[Old]]"]\n---\n',
            'D.md': '---\nfile-pilot-links: ["[[Old]]"]\n---\n',
        },
    });
    const plan = await f.service.buildGraphUpdatePlan(
        f.service.resolveGraphSnapshot({ version: 1, nodes: [], relations: {} }, 'all'), 'all',
    );
    const writeError = new Error('Write failed after modification');
    const rollbackC = new Error('C rollback failed');
    const rollbackB = new Error('B rollback failed');
    const attempts = [];
    const process = f.app.fileManager.processFrontMatter;
    const state = f.stateService.getGraphState();
    f.app.fileManager.processFrontMatter = async (note, callback) => {
        attempts.push(note.path);
        if (attempts.length === 4) throw rollbackC;
        if (attempts.length === 5) throw rollbackB;
        await process(note, callback);
        if (attempts.length === 3) throw writeError;
    };

    const result = await f.service.executeGraphUpdatePlan(plan);

    assert.deepEqual(result, {
        status: 'failure',
        failedNotePath: 'C.md',
        error: writeError,
        rollbackFailures: [
            { path: 'C.md', error: rollbackC },
            { path: 'B.md', error: rollbackB },
        ],
    });
    assert.deepEqual(attempts, ['Project.md', 'B.md', 'C.md', 'C.md', 'B.md', 'Project.md']);
    assert.deepEqual(f.properties('Project.md')['file-pilot-links'], ['[[Old]]']);
    assert.deepEqual(f.properties('B.md')['file-pilot-links'], []);
    assert.deepEqual(f.properties('C.md')['file-pilot-links'], []);
    assert.deepEqual(f.properties('D.md')['file-pilot-links'], ['[[Old]]']);
    assert.deepEqual(f.stateService.getGraphState(), state);
    assert.deepEqual(f.dataWrites, []);
});

test('independent rollback restores a successfully executed plan without changing the plan or graph state', async () => {
    const f = await createFixture({
        portalContent: '---\nfile-pilot-links: ["[[Old]]"]\n---\n',
        extraFiles: { 'Plan.md': '# Plan\n', 'Empty.md': '---\nfile-pilot-links: []\n---\n' },
    });
    const snapshot = {
        version: 1,
        nodes: [{ path: 'Project.md' }, { path: 'Plan.md' }, { path: 'Empty.md' }],
        relations: { 0: [1], 1: [2], 2: [0] },
    };
    const plan = await f.service.buildGraphUpdatePlan(f.service.resolveGraphSnapshot(snapshot, 'all'), 'all');
    const state = f.stateService.getGraphState();
    const originalUpdates = plan.updates.map(update => ({
        ...update,
        previousLinks: update.previousLinks?.slice(),
        nextLinks: update.nextLinks.slice(),
    }));
    assert.deepEqual(await f.service.executeGraphUpdatePlan(plan), {
        status: 'success', updatedNoteCount: 3, unchangedNoteCount: 0,
    });

    assert.deepEqual(await f.service.rollbackGraphUpdates(plan.updates), []);

    assert.deepEqual(f.writes, ['Project.md', 'Plan.md', 'Empty.md', 'Empty.md', 'Plan.md', 'Project.md']);
    assert.deepEqual(f.properties('Project.md')['file-pilot-links'], ['[[Old]]']);
    assert.equal(Object.hasOwn(f.properties('Plan.md'), 'file-pilot-links'), false);
    assert.deepEqual(f.properties('Empty.md')['file-pilot-links'], []);
    assert.deepEqual(plan.updates, originalUpdates);
    assert.deepEqual(f.stateService.getGraphState(), state);
    assert.deepEqual(f.dataWrites, []);
});

test('an empty rollback performs no writes and reports no failures', async () => {
    const f = await createFixture();
    f.app.fileManager.processFrontMatter = () => assert.fail('Empty rollback must not write');
    assert.deepEqual(await f.service.rollbackGraphUpdates([]), []);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.dataWrites, []);
});

// Exercise progress reporting with the real graph application and fake Vault.
function progressFixture() {
    return createFixture({
        portalContent: '---\nfile-pilot-links: ["[[B]]"]\n---\n# Project\n',
        extraFiles: {
            'B.md': '---\nfile-pilot-links: ["[[Project]]"]\n---\n# B\n',
            'Untouched.md': '# Untouched\n',
        },
    });
}

const progressEmptySnapshot = { version: 1, nodes: [], relations: {} };

function countedProgress(stage, total) {
    return Array.from({ length: total + 1 }, (_, completed) => ({ stage, completed, total }));
}

test('application reports plan progress for changed and unchanged notes, then writes and commits', async () => {
    const f = await progressFixture();
    const events = [];
    const observations = [];
    const result = await f.stateService.runExclusive('create', () =>
        f.workflow.applyGraphSnapshot(progressEmptySnapshot, 'all', 'all', null, progress => {
            events.push(progress);
            observations.push({
                operation: f.stateService.activeOperation,
                writes: f.writes.length,
                state: f.stateService.getGraphState(),
            });
        }));
    assert.equal(result.status, 'success');
    assert.equal(result.updatedNoteCount, 2);
    assert.equal(result.unchangedNoteCount, 1);
    assert.deepEqual(events, [
        { stage: 'resolve' }, ...countedProgress('plan', 3),
        ...countedProgress('write', 2), { stage: 'commit-state' },
    ]);
    assert.ok(observations.every(value => value.operation === 'create'));
    assert.deepEqual(observations.slice(0, 5).map(value => value.writes), [0, 0, 0, 0, 0]);
    assert.deepEqual(observations.slice(5).map(value => value.writes), [0, 1, 2, 2]);
    assert.ok(observations.slice(5).every(value => value.state.graphDirty));
    assert.deepEqual(f.properties('Project.md')['file-pilot-links'], []);
    assert.deepEqual(f.properties('B.md')['file-pilot-links'], []);
    assert.equal(f.contents.get('Untouched.md'), '# Untouched\n');
    assert.deepEqual(f.stateService.getGraphState(), { activeGraphName: null, graphDirty: true });
    assert.equal(f.stateService.activeOperation, null);
});

test('empty plan, write and rollback stages report zero of zero without touching notes', async () => {
    const f = await createFixture({ missingPaths: ['Project.md'] });
    const events = [];
    const onProgress = progress => events.push(progress);
    const plan = await f.service.buildGraphUpdatePlan(
        f.service.resolveGraphSnapshot(progressEmptySnapshot, 'all'), 'all', onProgress,
    );
    assert.deepEqual(plan, { updates: [], unchangedNoteCount: 0 });
    assert.deepEqual(await f.service.executeGraphUpdatePlan(plan, onProgress),
        { status: 'success', updatedNoteCount: 0, unchangedNoteCount: 0 });
    assert.deepEqual(await f.service.rollbackGraphUpdates([], onProgress), []);
    assert.deepEqual(events, [
        ...countedProgress('plan', 0), ...countedProgress('write', 0), ...countedProgress('rollback', 0),
    ]);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.dataWrites, []);
});

test('plan read failure stops progress before writes and reports the original error', async () => {
    const f = await progressFixture();
    const events = [];
    const read = f.app.vault.read;
    const error = new Error('read failed');
    f.app.vault.read = async note => {
        if (note.path === 'B.md') throw error;
        return read(note);
    };
    const result = await f.workflow.applyGraphSnapshot(progressEmptySnapshot, 'all', 'all', null,
        progress => events.push(progress));
    assert.equal(result.status, 'failure');
    assert.equal(result.stage, 'prepare');
    assert.strictEqual(result.error, error);
    assert.deepEqual(events, [
        { stage: 'resolve' },
        { stage: 'plan', completed: 0, total: 3 },
        { stage: 'plan', completed: 1, total: 3 },
    ]);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.dataWrites, []);
});

test('failed write reports only successful writes and counts every rollback attempt including failures', async () => {
    for (const incomplete of [false, true]) {
        const f = await progressFixture();
        const events = [];
        const attempts = [];
        const error = new Error('write failed after modification');
        const rollbackError = new Error('rollback failed');
        const process = f.app.fileManager.processFrontMatter;
        f.app.fileManager.processFrontMatter = async (note, callback) => {
            attempts.push(note.path);
            if (incomplete && attempts.length === 3) throw rollbackError;
            await process(note, callback);
            if (attempts.length === 2) throw error;
        };
        const result = await f.workflow.applyGraphSnapshot(progressEmptySnapshot, 'all', 'all', null,
            progress => events.push(progress));
        assert.equal(result.status, 'failure');
        assert.equal(result.stage, 'write');
        assert.strictEqual(result.error, error);
        assert.equal(result.failedNotePath, 'B.md');
        assert.deepEqual(result.rollbackFailures, incomplete ? [{ path: 'B.md', error: rollbackError }] : []);
        assert.deepEqual(events, [
            { stage: 'resolve' }, ...countedProgress('plan', 3),
            { stage: 'write', completed: 0, total: 2 },
            { stage: 'write', completed: 1, total: 2 },
            ...countedProgress('rollback', 2), { stage: 'recover-state' },
        ]);
        assert.deepEqual(attempts, ['Project.md', 'B.md', 'B.md', 'Project.md']);
        assert.deepEqual(f.properties('Project.md')['file-pilot-links'], ['[[B]]']);
        assert.deepEqual(f.properties('B.md')['file-pilot-links'], incomplete ? [] : ['[[Project]]']);
        assert.deepEqual(f.stateService.getGraphState(),
            { activeGraphName: incomplete ? null : 'Saved', graphDirty: incomplete });
    }
});

test('state commit failure reports rollback and recovery even when the update plan is empty', async () => {
    for (const withWrites of [true, false]) {
        const f = withWrites ? await progressFixture() : await createFixture();
        const events = [];
        const error = new Error('commit failed');
        const save = f.adapter.saveData;
        f.adapter.saveData = async data => {
            if (data.graphData.activeGraphName === null) throw error;
            return save(data);
        };
        const result = await f.workflow.applyGraphSnapshot(progressEmptySnapshot, 'all', 'all', null,
            progress => events.push(progress));
        assert.equal(result.status, 'failure');
        assert.equal(result.stage, 'state');
        assert.strictEqual(result.error, error);
        assert.deepEqual(result.rollbackFailures, []);
        assert.deepEqual(events, [
            { stage: 'resolve' }, ...countedProgress('plan', withWrites ? 3 : 1),
            ...countedProgress('write', withWrites ? 2 : 0), { stage: 'commit-state' },
            ...countedProgress('rollback', withWrites ? 2 : 0), { stage: 'recover-state' },
        ]);
        assert.deepEqual(f.stateService.getGraphState(), { activeGraphName: 'Saved', graphDirty: false });
        if (withWrites) {
            assert.deepEqual(f.properties('Project.md')['file-pilot-links'], ['[[B]]']);
            assert.deepEqual(f.properties('B.md')['file-pilot-links'], ['[[Project]]']);
        } else assert.deepEqual(f.writes, []);
    }
});

test('throwing synchronous progress observers do not change successful writes or failure recovery', async t => {
    const warning = t.mock.method(console, 'warn', () => {});
    for (const failWrite of [false, true]) {
        const f = await progressFixture();
        const events = [];
        const observerError = new Error('observer failed');
        const writeError = new Error('write failed');
        if (failWrite) {
            const process = f.app.fileManager.processFrontMatter;
            let attempts = 0;
            f.app.fileManager.processFrontMatter = async (note, callback) => {
                await process(note, callback);
                if (++attempts === 2) throw writeError;
            };
        }
        const result = await f.workflow.applyGraphSnapshot(progressEmptySnapshot, 'all', 'all', null, progress => {
            events.push(progress);
            throw observerError;
        });
        assert.deepEqual(events, [
            { stage: 'resolve' }, ...countedProgress('plan', 3),
            ...(failWrite ? [
                { stage: 'write', completed: 0, total: 2 },
                { stage: 'write', completed: 1, total: 2 },
                ...countedProgress('rollback', 2), { stage: 'recover-state' },
            ] : [...countedProgress('write', 2), { stage: 'commit-state' }]),
        ]);
        assert.equal(warning.mock.calls.length, events.length);
        assert.ok(warning.mock.calls.every(call => call.arguments[1] === observerError));
        warning.mock.resetCalls();
        if (failWrite) {
            assert.equal(result.status, 'failure');
            assert.strictEqual(result.error, writeError);
            assert.deepEqual(result.rollbackFailures, []);
            assert.deepEqual(f.properties('Project.md')['file-pilot-links'], ['[[B]]']);
        } else {
            assert.equal(result.status, 'success');
            assert.deepEqual(f.properties('Project.md')['file-pilot-links'], []);
        }
        assert.deepEqual(f.stateService.getGraphState(),
            { activeGraphName: failWrite ? 'Saved' : null, graphDirty: !failWrite });
    }
});

test('writes the portal root and direct child relationships, including empty folders', async () => {
    const records = [
        makeFileRecord('report', { path: 'Docs/report.pdf', shadowNotePath: 'ShadowNotes/report.md' }),
        makeFolder('docs', 'Docs'),
        makeFolder('empty', 'Empty'),
        makeFileRecord('readme', { path: 'README.md', shadowNotePath: 'ShadowNotes/readme.md' }),
    ];
    const f = await createFixture({ records });

    const result = await applyLocationAndCount(f);

    assert.deepEqual(result, { updatedNoteCount: 2, unchangedNoteCount: 3 });
    assert.deepEqual(f.stateService.getGraphState(), { activeGraphName: 'File Location', graphDirty: false });
    assert.equal(f.dataWrites.length, 2);
    assert.deepEqual(f.properties('Project.md')['file-pilot-links'], [
        '[[ShadowNotes/docs]]',
        '[[ShadowNotes/empty]]',
        '[[ShadowNotes/readme]]',
    ]);
    assert.deepEqual(f.properties('ShadowNotes/docs.md')['file-pilot-links'], [
        '[[ShadowNotes/report]]',
    ]);
    assert.equal(Object.hasOwn(f.properties('ShadowNotes/empty.md'), 'file-pilot-links'), false);
    assert.equal(Object.hasOwn(f.properties('ShadowNotes/readme.md'), 'file-pilot-links'), false);
    assert.equal(Object.hasOwn(f.properties('ShadowNotes/report.md'), 'file-pilot-links'), false);
    assert.equal(f.properties('ShadowNotes/docs.md')['file-id'], 'docs');
    assert.deepEqual(f.properties('ShadowNotes/docs.md').tags, ['preserved']);
    assert.ok(f.contents.get('ShadowNotes/docs.md').includes('Keep summary.'));
    assert.ok(f.contents.get('Project.md').includes('# Overview'));
    assert.equal(f.linkCalls.every(call => call.omitMdExtension === true), true);
});

test('does not rewrite unchanged notes on repeated graph synchronization', async () => {
    const record = makeFileRecord('readme', {
        path: 'README.md',
        shadowNotePath: 'ShadowNotes/readme.md',
    });
    const f = await createFixture({ records: [record] });

    await applyLocationAndCount(f);
    const firstWriteCount = f.writes.length;
    const dataWriteCount = f.dataWrites.length;
    const original = new Map(f.contents);
    const second = await applyLocationAndCount(f);

    assert.deepEqual(second, { updatedNoteCount: 0, unchangedNoteCount: 2 });
    assert.equal(f.writes.length, firstWriteCount);
    assert.equal(f.dataWrites.length, dataWriteCount);
    assert.equal(f.stateService.getGraphState().graphDirty, false);
    assert.deepEqual(f.contents, original);
});

test('replaces stale links after a physical folder relationship changes', async () => {
    const folder = makeFolder('docs', 'Docs');
    const record = makeFileRecord('report', {
        path: 'Docs/report.pdf',
        shadowNotePath: 'ShadowNotes/report.md',
    });
    const f = await createFixture({ records: [folder, record] });
    await applyLocationAndCount(f);

    const moved = { ...record, path: 'report.pdf' };
    const updatedTree = buildPortalTree([folder, moved], 'Project');
    const changed = await applyLocationAndCount(f, f.service.buildLocationGraph(updatedTree));

    assert.deepEqual(changed, { updatedNoteCount: 2, unchangedNoteCount: 1 });
    assert.deepEqual(f.properties('Project.md')['file-pilot-links'], [
        '[[ShadowNotes/docs]]',
        '[[ShadowNotes/report]]',
    ]);
    assert.deepEqual(f.properties('ShadowNotes/docs.md')['file-pilot-links'], []);
});

test('applies valid location relationships while skipping a missing Shadow Note', async () => {
    const missing = makeFileRecord('missing', { path: 'missing.pdf', shadowNotePath: 'ShadowNotes/missing.md' });
    const present = makeFileRecord('present', { path: 'present.pdf', shadowNotePath: 'ShadowNotes/present.md' });
    const f = await createFixture({
        records: [missing, present],
        missingPaths: [missing.shadowNotePath],
    });

    const snapshot = f.service.buildLocationGraph(f.tree);
    const result = await applyLocationSnapshot(f, snapshot);

    assert.equal(result.status, 'success');
    assert.deepEqual(result.resolution.missingNodes, [snapshot.nodes.findIndex(node => node.fileId === missing.id)]);
    assert.equal(result.resolution.skippedRelations.length, 1);
    assert.equal(result.resolution.restorableRelations.length, 1);
    assert.deepEqual(f.properties('Project.md')['file-pilot-links'], ['[[ShadowNotes/present]]']);
    assert.deepEqual(f.writes, ['Project.md']);
    assert.deepEqual(f.stateService.getGraphState(), { activeGraphName: 'File Location', graphDirty: true });
});

test('reports a missing Portal Note in a nonempty location snapshot without writing unresolved relationships', async () => {
    const record = makeFileRecord('report', { path: 'report.pdf', shadowNotePath: 'ShadowNotes/report.md' });
    const f = await createFixture({ records: [record], missingPaths: ['Project.md'] });
    const result = await applyLocationSnapshot(f);

    assert.equal(result.status, 'success');
    assert.deepEqual(result.resolution.missingNodes, [0]);
    assert.equal(result.resolution.skippedRelations.length, 1);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.stateService.getGraphState(), { activeGraphName: 'File Location', graphDirty: true });
});

test('rejects invalid frontmatter during location application before writing any note', async () => {
    const record = makeFileRecord('report', { path: 'report.pdf', shadowNotePath: 'ShadowNotes/report.md' });
    for (const content of ['---\nvalue: [\n---\n', '---\nhello\n---\n', '---\nfile-pilot-links: invalid\n---\n', '---\nfile-pilot-links: [42]\n---\n']) {
        const f = await createFixture({ records: [record], noteContents: { [record.shadowNotePath]: content } });
        const before = new Map(f.contents);
        const result = await applyLocationSnapshot(f);
        assert.equal(result.status, 'failure');
        assert.equal(result.stage, 'prepare');
        assert.equal(result.error.code, 'FILE_GRAPH_FRONTMATTER_INVALID');
        assert.deepEqual(f.contents, before);
        assert.deepEqual(f.writes, []);
        assert.deepEqual(f.dataWrites, []);
        assert.deepEqual(f.stateService.getGraphState(), { activeGraphName: 'Saved', graphDirty: false });
    }
});

test('graph synchronization of an empty tree does not create an absent managed-link property', async () => {
    const f = await createFixture();
    const before = new Map(f.contents);
    assert.deepEqual(await applyLocationAndCount(f), { updatedNoteCount: 0, unchangedNoteCount: 1 });
    assert.equal(Object.hasOwn(f.properties('Project.md'), 'file-pilot-links'), false);
    assert.deepEqual(f.contents, before);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.stateService.getGraphState(), { activeGraphName: 'File Location', graphDirty: false });
});

test('queries native incoming and outgoing connections with independent link sources', async () => {
    const f = await createFixture({
        extraFiles: {
            'A.md': '', 'B.md': '', 'C.md': '', 'D.md': '', 'image.png': '',
        },
        resolvedLinks: {
            'A.md': { 'Project.md': 1 },
            'B.md': { 'Project.md': 1 },
            'Project.md': {
                'C.md': 3, 'D.md': 1, 'image.png': 1,
                'Project.md': 1, 'missing.md': 1,
            },
            'missing.md': { 'Project.md': 1 },
        },
        caches: {
            'A.md': {
                frontmatterLinks: [{
                    key: 'file-pilot-links.0', link: 'Project',
                    original: '[[Project | Alias ]]', displayText: 'Alias',
                }],
            },
            'B.md': { links: [{ link: 'Project#Intro' }] },
            'Project.md': {
                frontmatterLinks: [
                    { key: 'file-pilot-links.0', link: 'C' },
                    { key: 'file-pilot-links.1', link: 'C#Intro' },
                    { key: 'related.0', link: 'C' },
                    { key: 'file-pilot-links.custom', link: 'D' },
                    { key: 'file-pilot-links.0.name', link: 'D' },
                ],
                embeds: [{ link: 'image.png' }],
            },
        },
    });
    const connection = (path, filePilotLink, otherLink) => ({
        note: f.entries.get(path), filePilotLink, otherLink,
    });

    assert.deepEqual(f.service.getNodeConnections(f.entries.get('Project.md')), {
        incoming: [connection('A.md', true, false), connection('B.md', false, true)],
        outgoing: [
            connection('C.md', true, true),
            connection('D.md', false, true),
            connection('image.png', false, true),
        ],
    });
    assert.deepEqual(f.writes, []);
});

test('recognizes scalar property keys and falls back to read-only for unknown sources', async () => {
    const f = await createFixture({
        extraFiles: { 'A.md': '', 'B.md': '', 'C.md': '' },
        resolvedLinks: { 'Project.md': { 'A.md': 1, 'B.md': 1 } },
        caches: {
            'Project.md': { frontmatterLinks: [{ key: 'file-pilot-links', link: 'A' }] },
        },
    });
    assert.deepEqual(f.service.getNodeConnections(f.entries.get('Project.md')).outgoing, [
        { note: f.entries.get('A.md'), filePilotLink: true, otherLink: false },
        { note: f.entries.get('B.md'), filePilotLink: false, otherLink: true },
    ]);
    assert.deepEqual(f.service.getNodeConnections(f.entries.get('C.md')), {
        incoming: [], outgoing: [],
    });
});

test('adds a managed link to an ordinary note without changing its existing body or properties', async () => {
    const f = await createFixture({
        extraFiles: {
            'A.md': '---\ntags: [keep]\nrelated: "[[Project]]"\n---\nSee [[Project]].\n',
        },
    });
    const source = f.entries.get('A.md');
    const target = f.entries.get('Project.md');

    assert.equal(await f.service.setNodeConnection(source, target, true), true);
    assert.deepEqual(f.properties(source.path), {
        tags: ['keep'], related: '[[Project]]', 'file-pilot-links': ['[[Project]]'],
    });
    assert.ok(f.contents.get(source.path).endsWith('See [[Project]].\n'));
    assert.equal(await f.service.setNodeConnection(source, target, true), false);
    assert.deepEqual(f.writes, [source.path]);
    assert.equal(await f.service.setNodeConnection(source, target, false), true);
    assert.equal(await f.service.setNodeConnection(source, target, false), false);
    assert.deepEqual(f.properties(source.path), {
        tags: ['keep'], related: '[[Project]]', 'file-pilot-links': [],
    });
    assert.ok(f.contents.get(source.path).endsWith('See [[Project]].\n'));
    assert.deepEqual(f.writes, [source.path, source.path]);
});

test('deduplicates and removes aliases and heading links while preserving unresolved values', async () => {
    const links = [
        '[[Project]]', '[[Project | Alias ]]', '[[Project#Intro]]',
        '[[Missing]]', 'plain text', '[[Other]]',
    ];
    const f = await createFixture({
        portalContent: '# Project\n',
        extraFiles: {
            'A.md': `---\n${stringifyYaml({ 'file-pilot-links': links })}---\nSee [[Project]].\n`,
            'Other.md': '',
        },
    });
    const source = f.entries.get('A.md');
    const target = f.entries.get('Project.md');
    assert.equal(await f.service.setNodeConnection(source, target, true), false);
    assert.deepEqual(f.writes, []);
    assert.equal(await f.service.setNodeConnection(source, target, false), true);
    assert.deepEqual(f.properties(source.path)['file-pilot-links'], links.slice(3));
    assert.ok(f.contents.get(source.path).endsWith('See [[Project]].\n'));
});

test('creates frontmatter on a note without existing properties', async () => {
    const f = await createFixture({ extraFiles: { 'A.md': '# Body\n' } });
    assert.equal(await f.service.setNodeConnection(
        f.entries.get('A.md'), f.entries.get('Project.md'), true,
    ), true);
    assert.deepEqual(f.properties('A.md')['file-pilot-links'], ['[[Project]]']);
    assert.ok(f.contents.get('A.md').endsWith('# Body\n'));
});

test('rejects new self-links but allows removal of an existing self-link', async () => {
    const f = await createFixture({
        portalContent: '---\nfile-pilot-links: ["[[Project]]"]\n---\n',
    });
    const note = f.entries.get('Project.md');
    await assert.rejects(f.service.setNodeConnection(note, note, true), {
        code: 'FILE_GRAPH_SELF_LINK',
    });
    assert.deepEqual(f.writes, []);
    assert.equal(await f.service.setNodeConnection(note, note, false), true);
    assert.deepEqual(f.properties(note.path)['file-pilot-links'], []);
    assert.equal(f.stateService.getGraphState().graphDirty, false);
    assert.deepEqual(f.dataWrites, []);
});

test('requires Markdown sources and new targets but allows deletion of existing attachment links', async () => {
    const f = await createFixture({
        portalContent: '---\nfile-pilot-links: ["[[image.png]]"]\n---\n',
        extraFiles: { 'image.png': '' },
    });
    const note = f.entries.get('Project.md');
    const attachment = f.entries.get('image.png');
    for (const [source, target, connected] of [
        [note, attachment, true], [attachment, note, true], [attachment, note, false],
    ]) {
        await assert.rejects(f.service.setNodeConnection(source, target, connected), {
            code: 'FILE_GRAPH_INVALID_NOTE_TYPE',
        });
    }
    assert.deepEqual(f.writes, []);
    assert.equal(await f.service.setNodeConnection(note, attachment, false), true);
    assert.deepEqual(f.properties(note.path)['file-pilot-links'], []);
    assert.equal(f.stateService.getGraphState().graphDirty, false);
    assert.deepEqual(f.dataWrites, []);
});

test('rejects missing or replaced endpoints before writing', async () => {
    const f = await createFixture({ extraFiles: { 'A.md': '' } });
    const source = f.entries.get('A.md');
    const target = f.entries.get('Project.md');
    f.entries.delete(target.path);
    await assert.rejects(f.service.setNodeConnection(source, target, true), {
        code: 'FILE_GRAPH_NOTE_NOT_FOUND',
    });
    f.entries.set(target.path, new TFile(target.path));
    await assert.rejects(f.service.setNodeConnection(source, target, true), {
        code: 'FILE_GRAPH_NOTE_NOT_FOUND',
    });
    assert.deepEqual(f.writes, []);
});

test('checks endpoint existence again during the frontmatter update', async () => {
    const f = await createFixture({ extraFiles: { 'A.md': '' } });
    const source = f.entries.get('A.md');
    const target = f.entries.get('Project.md');
    const process = f.app.fileManager.processFrontMatter;
    f.app.fileManager.processFrontMatter = (file, callback) => {
        f.entries.delete(target.path);
        return process(file, callback);
    };
    await assert.rejects(f.service.setNodeConnection(source, target, true), {
        code: 'FILE_GRAPH_NOTE_NOT_FOUND',
    });
    assert.deepEqual(f.writes, []);
    assert.equal(f.contents.get(source.path), '');
});

test('rejects malformed frontmatter and non-string managed property values without writing', async () => {
    for (const content of [
        '---\nvalue: [\n---\n',
        '---\nhello\n---\n',
        '---\nfile-pilot-links: invalid\n---\n',
        '---\nfile-pilot-links: [42]\n---\n',
    ]) {
        const f = await createFixture({ extraFiles: { 'A.md': content } });
        await assert.rejects(f.service.setNodeConnection(
            f.entries.get('A.md'), f.entries.get('Project.md'), true,
        ), { code: 'FILE_GRAPH_FRONTMATTER_INVALID' });
        assert.deepEqual(f.writes, []);
        assert.equal(f.contents.get('A.md'), content);
    }
});

test('rejects competing operations before reading or writing a managed link', async () => {
    const f = await createFixture({ extraFiles: { 'A.md': '' } });
    const source = f.entries.get('A.md');
    const target = f.entries.get('Project.md');
    const originalRead = f.app.vault.read;
    let reads = 0;
    f.app.vault.read = async file => {
        reads++;
        return originalRead(file);
    };
    for (const operation of ['clear', 'sync', 'settings', 'portal', 'save', 'rename', 'delete', 'edit']) {
        await f.stateService.runExclusive(operation, async () => {
            await assert.rejects(f.service.setNodeConnection(source, target, true), {
                code: operation === 'clear' ? 'CLEAR_IN_PROGRESS' : 'PLUGIN_OPERATION_IN_PROGRESS',
            });
            assert.equal(f.stateService.activeOperation, operation);
        });
    }
    assert.equal(reads, 0);
    assert.deepEqual(f.writes, []);
    assert.equal(f.stateService.activeOperation, null);
});

test('holds the edit lock through Frontmatter persistence and releases it on failure', async () => {
    const f = await createFixture({
        records: [makeFileRecord('File00000001', { path: 'a.pdf', shadowNotePath: 'A.md' })],
    });
    const source = f.entries.get('A.md');
    const target = f.entries.get('Project.md');
    const process = f.app.fileManager.processFrontMatter;
    const failure = new Error('write failed');
    let release;
    let markStarted;
    const pending = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { markStarted = resolve; });
    f.app.fileManager.processFrontMatter = async () => {
        assert.equal(f.dataWrites.length, 1);
        assert.equal(f.dataWrites[0].graphData.graphDirty, true);
        markStarted();
        await pending;
        throw failure;
    };
    const running = f.service.setNodeConnection(source, target, true);
    const rejected = assert.rejects(running, error => error === failure);
    try {
        await started;
        assert.equal(f.stateService.activeOperation, 'edit');
        await assert.rejects(f.service.setNodeConnection(source, target, true), {
            code: 'PLUGIN_OPERATION_IN_PROGRESS',
        });
        for (const operation of ['clear', 'sync', 'settings', 'portal', 'save', 'rename', 'delete']) {
            await assert.rejects(
                f.stateService.runExclusive(operation, async () => assert.fail('Conflicting action ran')),
                { code: 'PLUGIN_OPERATION_IN_PROGRESS' },
            );
        }
        assert.deepEqual(f.writes, []);
    } finally {
        release();
        await rejected;
    }
    assert.equal(f.stateService.activeOperation, null);
    assert.equal(f.stateService.getGraphState().graphDirty, true);
    f.app.fileManager.processFrontMatter = process;
    assert.equal(await f.service.setNodeConnection(source, target, true), true);
    assert.equal(f.dataWrites.length, 1);
    assert.deepEqual(f.writes, ['A.md']);
    assert.equal(f.stateService.activeOperation, null);
});

test('revalidates the latest managed property inside processFrontMatter', async () => {
    const f = await createFixture({ extraFiles: { 'A.md': '' } });
    const source = f.entries.get('A.md');
    const target = f.entries.get('Project.md');
    const process = f.app.fileManager.processFrontMatter;
    f.app.fileManager.processFrontMatter = (file, callback) => {
        f.contents.set(file.path, '---\nfile-pilot-links: invalid\n---\n');
        return process(file, callback);
    };
    await assert.rejects(f.service.setNodeConnection(source, target, true), {
        code: 'FILE_GRAPH_FRONTMATTER_INVALID',
    });
    assert.deepEqual(f.writes, []);
});

test('captures only relations between registered Shadow Notes and the current Portal Note', async () => {
    const record = makeFileRecord('Ab7Xc9Km2LdQ', { shadowNotePath: 'ShadowNotes/report.md' });
    const folder = makeFolder('File00000002', 'Empty');
    const f = await createFixture({
        records: [record, folder],
        portalContent: [
            '---',
            'file-id: "NotAPortalID"',
            'file-pilot-links:',
            '  - "[[ShadowNotes/report]]"',
            '  - "[[ShadowNotes/report|Report]]"',
            '  - "[[Missing]]"',
            '  - "[[image.png]]"',
            '  - "[[Project]]"',
            '  - "[[Design]]"',
            '  - "[[ShadowNotes/Copy]]"',
            'other-links: ["[[Other]]"]',
            '---',
            '[[Isolated]]',
        ].join('\n'),
        noteContents: {
            'ShadowNotes/report.md': [
                '---',
                'file-id: "WrongFileId"',
                'file-pilot-links: ["[[Design#Overview]]", "[[Project]]", "[[ShadowNotes/File00000002]]"]',
                '---',
            ].join('\n'),
            [folder.shadowNotePath]: '# Folder without a file-id property',
        },
        extraFiles: {
            'ShadowNotes/Copy.md': '---\nfile-id: "Ab7Xc9Km2LdQ"\nfile-pilot-links: ["[[Project]]"]\n---\n',
            'Design.md': '---\nfile-pilot-links: ["[[Project]]", "[[Other]]"]\n---\n',
            'Isolated.md': '# Isolated',
            'Other.md': '---\nvalue: [\n---\n',
            'image.png': '',
        },
    });

    const before = new Map(f.contents);
    const read = f.app.vault.read;
    const reads = [];
    f.app.vault.getMarkdownFiles = () => assert.fail('Capture must not enumerate the Vault');
    f.app.vault.read = async file => {
        reads.push(file.path);
        return read(file);
    };
    const snapshot = await f.service.captureGraph('location');

    assert.deepEqual(snapshot, {
        version: 1,
        nodes: [
            { path: 'Project.md' },
            { path: record.shadowNotePath, fileId: record.id },
            { path: folder.shadowNotePath, fileId: folder.id },
        ],
        relations: { 0: [1], 1: [0, 2] },
    });
    assert.deepEqual(reads, ['Project.md', record.shadowNotePath, folder.shadowNotePath]);
    assert.deepEqual(f.contents, before);
    assert.deepEqual(f.writes, []);
    assert.equal(f.dataWrites.length, 0);
});

test('captures an empty graph when no managed relationship resolves', async () => {
    const f = await createFixture({
        portalContent: '---\nfile-pilot-links: ["[[Missing]]"]\n---\n[[A]]',
        extraFiles: { 'A.md': '---\nfile-id: "Ab7Xc9Km2LdQ"\n---\n' },
    });
    assert.deepEqual(await f.service.captureGraph('location'), {
        version: 1, nodes: [], relations: {},
    });
});

test('captures reciprocal links using distinct FileRecord IDs despite duplicate frontmatter IDs', async () => {
    const a = makeFileRecord('File00000001', { path: 'a.pdf', shadowNotePath: 'A.md' });
    const b = makeFileRecord('File00000002', { path: 'b.pdf', shadowNotePath: 'B.md' });
    const f = await createFixture({
        records: [a, b],
        noteContents: {
            'A.md': '---\nfile-id: "Ab7Xc9Km2LdQ"\nfile-pilot-links: ["[[B]]"]\n---\n',
            'B.md': '---\nfile-id: "Ab7Xc9Km2LdQ"\nfile-pilot-links: ["[[A]]"]\n---\n',
        },
    });
    assert.deepEqual(await f.service.captureGraph('location'), {
        version: 1,
        nodes: [
            { path: 'A.md', fileId: a.id },
            { path: 'B.md', fileId: b.id },
        ],
        relations: { 0: [1], 1: [0] },
    });
});

test('captures the location graph including an empty folder', async () => {
    const f = await createFixture({
        records: [makeFolder('empty', 'Empty')],
    });
    await applyLocationAndCount(f);
    assert.deepEqual(await f.service.captureGraph('location'), {
        version: 1,
        nodes: [
            { path: 'Project.md' },
            { path: 'ShadowNotes/empty.md', fileId: 'empty' },
        ],
        relations: { 0: [1] },
    });
});

test('rejects invalid frontmatter during graph capture without writing', async () => {
    for (const content of [
        '---\nvalue: [\n---\n',
        '---\nhello\n---\n',
        '---\nfile-pilot-links: invalid\n---\n',
        '---\nfile-pilot-links: [42]\n---\n',
    ]) {
        const f = await createFixture({
            records: [makeFileRecord('File00000001', { path: 'a.pdf', shadowNotePath: 'A.md' })],
            noteContents: { 'A.md': content },
        });
        await assert.rejects(f.service.captureGraph('location'), {
            code: 'FILE_GRAPH_FRONTMATTER_INVALID',
        });
        assert.deepEqual(f.writes, []);
    }
});

test('captures graph relations under the calling save lock without nested acquisition', async () => {
    const f = await createFixture();
    const read = f.app.vault.read;
    let reads = 0;
    f.app.vault.read = async file => {
        reads++;
        assert.equal(f.stateService.activeOperation, 'save');
        await assert.rejects(
            f.stateService.runExclusive('clear', async () => assert.fail('Clearing must not run')),
            { code: 'PLUGIN_OPERATION_IN_PROGRESS' },
        );
        return read(file);
    };
    const result = await f.stateService.runExclusive('save', () => f.service.captureGraph('location'));
    assert.deepEqual(result, { version: 1, nodes: [], relations: {} });
    assert.equal(reads, 1);
    assert.deepEqual(f.writes, []);
    assert.equal(f.stateService.activeOperation, null);
});

test('marks additions and removals dirty before writing, but leaves no-op edits clean', async () => {
    const f = await createFixture({
        records: [makeFileRecord('File00000001', { path: 'a.pdf', shadowNotePath: 'A.md' })],
    });
    const source = f.entries.get('A.md');
    const target = f.entries.get('Project.md');
    const process = f.app.fileManager.processFrontMatter;
    f.app.fileManager.processFrontMatter = async (file, callback) => {
        assert.equal(f.stateService.activeOperation, 'edit');
        assert.equal(f.stateService.getGraphState().graphDirty, true);
        assert.equal(f.dataWrites.at(-1).graphData.graphDirty, true);
        return process(file, callback);
    };
    assert.equal(await f.service.setNodeConnection(source, target, false), false);
    assert.equal(f.dataWrites.length, 0);
    assert.equal(await f.service.setNodeConnection(source, target, true), true);
    assert.equal(f.dataWrites.length, 1);
    await f.stateService.setGraphState('Saved', false);
    assert.equal(await f.service.setNodeConnection(source, target, true), false);
    assert.equal(f.stateService.getGraphState().graphDirty, false);
    assert.equal(f.dataWrites.length, 2);
    assert.equal(await f.service.setNodeConnection(source, target, false), true);
    assert.equal(f.dataWrites.length, 3);
    assert.equal(f.stateService.getGraphState().graphDirty, true);
    assert.equal(f.writes.length, 2);
});

test('does not write graph relations if dirty flag persistence fails', async () => {
    const f = await createFixture({
        records: [makeFileRecord('File00000001', { path: 'a.pdf', shadowNotePath: 'A.md' })],
    });
    const failure = new Error('dirty persistence failed');
    f.adapter.saveData = async () => { throw failure; };
    const original = new Map(f.contents);
    await assert.rejects(f.service.setNodeConnection(
        f.entries.get('A.md'), f.entries.get('Project.md'), true,
    ), error => error === failure);
    const result = await f.stateService.runExclusive('sync', () => applyLocationSnapshot(f));
    assert.equal(result.status, 'failure');
    assert.equal(result.stage, 'prepare');
    assert.strictEqual(result.error, failure);
    assert.equal(f.stateService.activeOperation, null);
    assert.deepEqual(f.stateService.getGraphState(), { activeGraphName: 'Saved', graphDirty: false });
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.contents, original);
});

test('rolls back a later synchronization write failure while retaining the sync lock until completion', async () => {
    const folder = makeFolder('docs', 'Docs');
    const record = makeFileRecord('report', { path: 'Docs/report.pdf', shadowNotePath: 'ShadowNotes/report.md' });
    const f = await createFixture({ records: [folder, record] });
    const process = f.app.fileManager.processFrontMatter;
    const failure = new Error('second write failed');
    const attempts = [];
    f.app.fileManager.processFrontMatter = async (file, callback) => {
        assert.equal(f.stateService.activeOperation, 'sync');
        assert.equal(f.stateService.getGraphState().graphDirty, true);
        assert.equal(f.dataWrites.length, 1);
        attempts.push(file.path);
        await process(file, callback);
        if (attempts.length === 2) throw failure;
    };

    const result = await f.stateService.runExclusive('sync', () => applyLocationSnapshot(f));

    assert.equal(result.status, 'failure');
    assert.equal(result.stage, 'write');
    assert.strictEqual(result.error, failure);
    assert.equal(result.failedNotePath, folder.shadowNotePath);
    assert.deepEqual(result.rollbackFailures, []);
    assert.deepEqual(attempts, ['Project.md', folder.shadowNotePath, folder.shadowNotePath, 'Project.md']);
    assert.equal(Object.hasOwn(f.properties('Project.md'), 'file-pilot-links'), false);
    assert.equal(Object.hasOwn(f.properties(folder.shadowNotePath), 'file-pilot-links'), false);
    assert.equal(f.stateService.activeOperation, null);
    assert.deepEqual(f.stateService.getGraphState(), { activeGraphName: 'Saved', graphDirty: false });
    assert.equal(f.dataWrites.length, 2);
});

test('ordinary-note edits remain allowed without changing either clean or dirty default graph state', async () => {
    const f = await createFixture({
        records: [makeFileRecord('File00000001', { shadowNotePath: 'ShadowNotes/A.md' })],
        extraFiles: { 'Ordinary.md': '', 'Other.md': '', 'ShadowNotes/Copy.md': '---\nfile-id: File00000001\n---\n' },
    });
    const pairs = [
        ['Ordinary.md', 'Other.md'],
        ['Ordinary.md', 'ShadowNotes/A.md'],
        ['ShadowNotes/A.md', 'Ordinary.md'],
        ['Project.md', 'Ordinary.md'],
        ['Ordinary.md', 'Project.md'],
        ['ShadowNotes/Copy.md', 'ShadowNotes/A.md'],
    ];
    for (const dirty of [false, true]) {
        await f.stateService.setGraphState('File Location', dirty);
        const count = f.dataWrites.length;
        const persist = f.adapter.saveData;
        f.adapter.saveData = async () => assert.fail('Out-of-scope edits must not persist graph state');
        for (const [sourcePath, targetPath] of pairs) {
            const source = f.entries.get(sourcePath);
            const target = f.entries.get(targetPath);
            assert.equal(await f.service.setNodeConnection(source, target, true), true);
            assert.deepEqual(f.properties(sourcePath)['file-pilot-links'], [
                '[[' + targetPath.replace(/\.md$/, '') + ']]',
            ]);
            assert.deepEqual(await f.service.captureGraph('location'), { version: 1, nodes: [], relations: {} });
            assert.equal(await f.service.setNodeConnection(source, target, false), true);
            assert.deepEqual(f.properties(sourcePath)['file-pilot-links'], []);
            assert.equal(f.stateService.activeOperation, null);
            assert.deepEqual(f.stateService.getGraphState(), { activeGraphName: 'File Location', graphDirty: dirty });
        }
        assert.equal(f.dataWrites.length, count);
        f.adapter.saveData = persist;
    }
});

test('captures links only to existing managed Markdown endpoints', async () => {
    const records = [
        makeFileRecord('File00000001', { path: 'missing.pdf', shadowNotePath: 'ShadowNotes/Missing.md' }),
        makeFileRecord('File00000002', { path: 'other.pdf', shadowNotePath: 'ShadowNotes/Attachment.png' }),
    ];
    const f = await createFixture({
        records,
        missingPaths: ['ShadowNotes/Missing.md'],
        portalContent: '---\nfile-pilot-links: ["[[ShadowNotes/Missing]]", "[[ShadowNotes/Attachment.png]]"]\n---\n',
    });
    assert.deepEqual(await f.service.captureGraph('location'), { version: 1, nodes: [], relations: {} });
});

test('location synchronization replaces only scoped links and preserves external and unresolved values', async () => {
    const folder = makeFolder('folder', 'Docs');
    const record = makeFileRecord('report', { path: 'Docs/report.pdf', shadowNotePath: 'ShadowNotes/report.md' });
    const preserved = ['[[Ordinary|Alias]]', '[[Missing]]', '[[image.png]]', 'plain text', '[[ShadowNotes/Copy]]'];
    const property = links => '---\n' + stringifyYaml({ 'file-pilot-links': links, tags: ['keep'] }) + '---\nBody\n';
    const f = await createFixture({
        records: [folder, record],
        portalContent: property(['[[ShadowNotes/report]]', ...preserved]),
        noteContents: {
            [folder.shadowNotePath]: property(['[[Project]]', ...preserved]),
            [record.shadowNotePath]: property(['[[Project]]', ...preserved]),
        },
        extraFiles: {
            'Ordinary.md': property(['[[Project]]', '[[ShadowNotes/report]]']),
            'image.png': '',
            'ShadowNotes/Copy.md': '---\nfile-id: report\n---\n',
        },
    });
    const ordinary = f.contents.get('Ordinary.md');
    const copy = f.contents.get('ShadowNotes/Copy.md');
    assert.deepEqual(await applyLocationAndCount(f), { updatedNoteCount: 3, unchangedNoteCount: 0 });
    assert.deepEqual(f.properties('Project.md')['file-pilot-links'], ['[[ShadowNotes/folder]]', ...preserved]);
    assert.deepEqual(f.properties(folder.shadowNotePath)['file-pilot-links'], ['[[ShadowNotes/report]]', ...preserved]);
    assert.deepEqual(f.properties(record.shadowNotePath)['file-pilot-links'], preserved);
    for (const path of ['Project.md', folder.shadowNotePath, record.shadowNotePath]) {
        assert.deepEqual(f.properties(path).tags, ['keep']);
        assert.ok(f.contents.get(path).endsWith('Body\n'));
    }
    assert.equal(f.contents.get('Ordinary.md'), ordinary);
    assert.equal(f.contents.get('ShadowNotes/Copy.md'), copy);
    assert.equal(f.dataWrites.length, 2);
    const dataCount = f.dataWrites.length;
    const before = new Map(f.contents);
    assert.deepEqual(await applyLocationAndCount(f), { updatedNoteCount: 0, unchangedNoteCount: 3 });
    assert.deepEqual(f.contents, before);
    assert.equal(f.writes.length, 3);
    assert.equal(f.dataWrites.length, dataCount);
    assert.equal(f.stateService.getGraphState().graphDirty, false);
});

test('captures all valid File Pilot relationships without trusting ordinary note file IDs', async () => {
    const record = makeFileRecord('File00000001', { path: 'report.pdf', shadowNotePath: 'ShadowNotes/Report.md' });
    const f = await createFixture({
        activeGraphName: 'File Location',
        records: [record],
        portalContent: '---\nfile-id: WrongPortalID\nfile-pilot-links: ["[[ShadowNotes/Report]]", "[[Ordinary]]", "[[Ordinary|Alias]]", "[[Missing]]", "[[image.png]]", "[[Project]]"]\nrelated: "[[Native]]"\n---\n[[Native]]\n',
        noteContents: {
            [record.shadowNotePath]: '---\nfile-id: WrongID\nfile-pilot-links: ["[[Ordinary#Heading]]", "[[Project]]"]\n---\n',
        },
        extraFiles: {
            'Ordinary.md': '---\nfile-id: File00000001\nfile-pilot-links: ["[[ShadowNotes/Report]]", "[[ShadowNotes/Copy]]"]\n---\n',
            'ShadowNotes/Copy.md': '---\nfile-id: File00000001\nfile-pilot-links: ["[[Project]]", "[[Ordinary]]"]\n---\n',
            'Native.md': '[[Project]]',
            'Isolated.md': '',
            'image.png': '',
        },
    });
    const before = new Map(f.contents);
    const reads = [];
    const read = f.app.vault.read;
    f.app.vault.read = async note => {
        reads.push(note.path);
        return read(note);
    };
    const full = await f.service.captureGraph('all');
    assert.deepEqual(full, {
        version: 1,
        nodes: [
            { path: 'Project.md' },
            { path: record.shadowNotePath, fileId: record.id },
            { path: 'Ordinary.md' },
            { path: 'ShadowNotes/Copy.md' },
        ],
        relations: { 0: [1, 2], 1: [2, 0], 2: [1, 3], 3: [0, 2] },
    });
    assert.deepEqual(reads, ['Project.md', record.shadowNotePath, 'Ordinary.md', 'ShadowNotes/Copy.md', 'Native.md', 'Isolated.md']);
    await f.stateService.setGraphState('Saved', false);
    assert.deepEqual(await f.service.captureGraph('location'), {
        version: 1,
        nodes: [{ path: 'Project.md' }, { path: record.shadowNotePath, fileId: record.id }],
        relations: { 0: [1], 1: [0] },
    });
    assert.deepEqual(f.contents, before);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.stateService.getGraphState(), { activeGraphName: 'Saved', graphDirty: false });
});

test('captures ordinary-only graphs when no Portal Note or Shadow Note exists', async () => {
    const f = await createFixture({
        missingPaths: ['Project.md'],
        extraFiles: {
            'A.md': '---\nfile-pilot-links: ["[[B]]"]\n---\n',
            'B.md': '---\nfile-pilot-links: ["[[A]]"]\n---\n',
        },
    });
    assert.deepEqual(await f.service.captureGraph('all'), {
        version: 1,
        nodes: [{ path: 'A.md' }, { path: 'B.md' }],
        relations: { 0: [1], 1: [0] },
    });
    assert.deepEqual(await f.service.captureGraph('location'), { version: 1, nodes: [], relations: {} });
});

test('full capture rejects invalid ordinary note frontmatter that location capture ignores', async () => {
    for (const content of [
        '---\nvalue: [\n---\n',
        '---\nhello\n---\n',
        '---\nfile-pilot-links: invalid\n---\n',
        '---\nfile-pilot-links: [42]\n---\n',
    ]) {
        const f = await createFixture({ extraFiles: { 'Ordinary.md': content } });
        const before = new Map(f.contents);
        assert.deepEqual(await f.service.captureGraph('location'), { version: 1, nodes: [], relations: {} });
        await assert.rejects(f.service.captureGraph('all'), { code: 'FILE_GRAPH_FRONTMATTER_INVALID' });
        assert.deepEqual(f.contents, before);
        assert.deepEqual(f.writes, []);
        assert.deepEqual(f.dataWrites, []);
    }
});

test('marks dirty only for relations in the active scope across default, custom and unbound graphs', async () => {
    const pairs = [
        ['Project.md', 'ShadowNotes/A.md', true],
        ['ShadowNotes/A.md', 'ShadowNotes/B.md', true],
        ['ShadowNotes/B.md', 'Project.md', true],
        ['ShadowNotes/A.md', 'Ordinary.md', false],
        ['Ordinary.md', 'ShadowNotes/A.md', false],
        ['Project.md', 'Ordinary.md', false],
        ['Ordinary.md', 'Project.md', false],
        ['Ordinary.md', 'Other.md', false],
    ];
    for (const activeGraphName of ['File Location', 'FILE LOCATION', 'Saved', null]) {
        const f = await createFixture({
            activeGraphName,
            records: [
                makeFileRecord('File00000001', { path: 'a.pdf', shadowNotePath: 'ShadowNotes/A.md' }),
                makeFileRecord('File00000002', { path: 'b.pdf', shadowNotePath: 'ShadowNotes/B.md' }),
            ],
            extraFiles: { 'Ordinary.md': '', 'Other.md': '' },
        });
        const process = f.app.fileManager.processFrontMatter;
        let expectedDirty = false;
        f.app.fileManager.processFrontMatter = async (note, callback) => {
            assert.equal(f.stateService.activeOperation, 'edit');
            assert.equal(f.stateService.getGraphState().graphDirty, expectedDirty);
            return process(note, callback);
        };
        for (const [sourcePath, targetPath, local] of pairs) {
            const source = f.entries.get(sourcePath);
            const target = f.entries.get(targetPath);
            expectedDirty = activeGraphName === null || activeGraphName.toLowerCase() !== 'file location' || local;
            await f.stateService.setGraphState(activeGraphName, false);
            let count = f.dataWrites.length;
            assert.equal(await f.service.setNodeConnection(source, target, true), true);
            assert.equal(f.dataWrites.length, count + Number(expectedDirty));
            assert.equal(f.stateService.getGraphState().graphDirty, expectedDirty);
            await f.stateService.setGraphState(activeGraphName, false);
            count = f.dataWrites.length;
            assert.equal(await f.service.setNodeConnection(source, target, true), false);
            assert.equal(f.dataWrites.length, count);
            assert.equal(f.stateService.getGraphState().graphDirty, false);
            assert.equal(await f.service.setNodeConnection(source, target, false), true);
            assert.equal(f.dataWrites.length, count + Number(expectedDirty));
            assert.deepEqual(f.stateService.getGraphState(), { activeGraphName, graphDirty: expectedDirty });
            assert.equal(f.stateService.activeOperation, null);
        }
    }
});

test('rejects ordinary-note mutations in the full scope when dirty persistence fails', async () => {
    for (const activeGraphName of ['Saved', null]) {
        const f = await createFixture({ activeGraphName, extraFiles: { 'A.md': '', 'B.md': '' } });
        const failure = new Error('dirty persistence failed');
        f.adapter.saveData = async () => { throw failure; };
        const before = new Map(f.contents);
        await assert.rejects(f.service.setNodeConnection(f.entries.get('A.md'), f.entries.get('B.md'), true),
            error => error === failure);
        assert.deepEqual(f.contents, before);
        assert.deepEqual(f.writes, []);
        assert.deepEqual(f.stateService.getGraphState(), { activeGraphName, graphDirty: false });
        assert.equal(f.stateService.activeOperation, null);
    }
});

test('builds a location snapshot without accessing Vault or changing state', async () => {
    const records = [
        makeFolder('docs', 'Docs'),
        makeFileRecord('report', { path: 'Docs/report.pdf', shadowNotePath: 'ShadowNotes/report.md' }),
        makeFolder('empty', 'Empty'),
    ];
    const f = await createFixture({ records });
    const before = new Map(f.contents);
    const forbidden = () => assert.fail('Building must not access notes or persist state');
    f.app.vault = new Proxy({}, { get: forbidden });
    f.app.metadataCache = new Proxy({}, { get: forbidden });
    f.app.fileManager = new Proxy({}, { get: forbidden });
    f.stateService.getFileRecords = forbidden;
    f.adapter.saveData = forbidden;
    assert.deepEqual(f.service.buildLocationGraph(f.tree), {
        version: 1,
        nodes: [
            { path: 'Project.md' },
            { path: 'ShadowNotes/docs.md', fileId: 'docs' },
            { path: 'ShadowNotes/report.md', fileId: 'report' },
            { path: 'ShadowNotes/empty.md', fileId: 'empty' },
        ],
        relations: { 0: [1, 3], 1: [2] },
    });
    assert.deepEqual(f.contents, before);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.dataWrites, []);
    assert.deepEqual(f.stateService.getGraphState(), { activeGraphName: 'Saved', graphDirty: false });
});

test('builds an empty location snapshot without a separate Portal Note path', async () => {
    const f = await createFixture({ projectName: 'Empty project', missingPaths: ['Empty project.md'] });
    assert.deepEqual(f.service.buildLocationGraph(f.tree), { version: 1, nodes: [], relations: {} });
    assert.deepEqual(f.dataWrites, []);
    assert.deepEqual(f.writes, []);
});

test('rejects duplicate record IDs and paths when building a location graph', async () => {
    const f = await createFixture({
        records: [
            makeFileRecord('a', { path: 'a.pdf', shadowNotePath: 'ShadowNotes/a.md' }),
            makeFileRecord('b', { path: 'b.pdf', shadowNotePath: 'ShadowNotes/b.md' }),
        ],
    });
    for (const field of ['id', 'shadowNotePath']) {
        const tree = structuredClone(f.tree);
        tree.children[1].record[field] = tree.children[0].record[field];
        assert.throws(() => f.service.buildLocationGraph(tree), { code: 'FILE_GRAPH_SNAPSHOT_INVALID' });
    }
    const tree = structuredClone(f.tree);
    tree.children[0].record.shadowNotePath = 'Project.md';
    assert.throws(() => f.service.buildLocationGraph(tree), { code: 'FILE_GRAPH_SNAPSHOT_INVALID' });
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.dataWrites, []);
});


test('applies the built snapshot and captures the same directed relationships independently of node indices', async () => {
    const records = [
        makeFolder('docs', 'Docs'),
        makeFileRecord('report', { path: 'Docs/report.pdf', shadowNotePath: 'ShadowNotes/report.md' }),
        makeFolder('empty', 'Empty'),
    ];
    const f = await createFixture({
        records,
        portalContent: '---\nfile-pilot-links: ["[[Ordinary]]", "[[ShadowNotes/report]]"]\n---\n',
        noteContents: {
            'ShadowNotes/report.md': '---\nfile-pilot-links: ["[[Project]]"]\n---\n',
        },
        extraFiles: { 'Ordinary.md': '---\nfile-pilot-links: ["[[Project]]"]\n---\n' },
    });
    const before = new Map(f.contents);
    const plan = f.service.buildLocationGraph(f.tree);
    const originalPlan = structuredClone(plan);
    assert.deepEqual(f.contents, before);
    const result = await f.stateService.runExclusive('sync', () => applyLocationAndCount(f, plan));
    assert.deepEqual(result, { updatedNoteCount: 3, unchangedNoteCount: 1 });
    assert.deepEqual(plan, originalPlan);
    const actual = await f.service.captureGraph('location');
    const edges = snapshot => Object.entries(snapshot.relations).flatMap(([source, targets]) =>
        targets.map(target => JSON.stringify([snapshot.nodes[Number(source)], snapshot.nodes[target]])),
    ).sort();
    assert.deepEqual(edges(actual), edges(plan));
    assert.deepEqual(f.properties('ShadowNotes/report.md')['file-pilot-links'], []);
    assert.deepEqual(f.properties('Project.md')['file-pilot-links'], ['[[ShadowNotes/docs]]', '[[ShadowNotes/empty]]', '[[Ordinary]]']);
    assert.equal(f.contents.get('Ordinary.md'), before.get('Ordinary.md'));
    assert.equal(f.stateService.activeOperation, null);
    assert.deepEqual(await applyLocationAndCount(f, plan), { updatedNoteCount: 0, unchangedNoteCount: 4 });
});

test('applies an empty plan to the Portal Note while preserving out-of-scope links', async () => {
    const f = await createFixture({
        portalContent: '---\nfile-pilot-links: ["[[Project]]", "[[Ordinary]]", "[[Missing]]"]\n---\n',
        extraFiles: { 'Ordinary.md': '' },
    });
    const plan = f.service.buildLocationGraph(f.tree);
    assert.deepEqual(await applyLocationAndCount(f, plan), { updatedNoteCount: 1, unchangedNoteCount: 0 });
    assert.deepEqual(f.properties('Project.md')['file-pilot-links'], ['[[Ordinary]]', '[[Missing]]']);
    assert.deepEqual(await f.service.captureGraph('location'), plan);
    assert.deepEqual(await applyLocationAndCount(f, plan), { updatedNoteCount: 0, unchangedNoteCount: 1 });
});
