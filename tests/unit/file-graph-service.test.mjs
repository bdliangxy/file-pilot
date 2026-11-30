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
        loadData: async () => makePluginData({ activeGraphName: 'Saved' }),
        saveData: async data => { dataWrites.push(structuredClone(data)); },
    };
    const stateService = new PluginStateService(adapter);
    await stateService.load();
    stateService.getProjectName = () => projectName;
    stateService.getFileRecords = () => {
        throw new Error('Graph service must not reload FileRecords');
    };
    const service = new FileGraphService(app, stateService);
    const tree = buildPortalTree(records, projectName);

    function properties(path) {
        const content = contents.get(path);
        const info = getFrontMatterInfo(content);
        return info.exists ? YAML.parse(info.frontmatter) : {};
    }

    return { app, service, tree, contents, entries, writes, linkCalls, properties, stateService, adapter, dataWrites };
}

test('writes the portal root and direct child relationships, including empty folders', async () => {
    const records = [
        makeFileRecord('report', { path: 'Docs/report.pdf', shadowNotePath: 'ShadowNotes/report.md' }),
        makeFolder('docs', 'Docs'),
        makeFolder('empty', 'Empty'),
        makeFileRecord('readme', { path: 'README.md', shadowNotePath: 'ShadowNotes/readme.md' }),
    ];
    const f = await createFixture({ records });

    const result = await f.service.syncLocationGraph(f.tree);

    assert.deepEqual(result, { updatedNoteCount: 5, unchangedNoteCount: 0 });
    assert.deepEqual(f.stateService.getGraphState(), { activeGraphName: 'Saved', graphDirty: true });
    assert.equal(f.dataWrites.length, 1);
    assert.deepEqual(f.properties('Project.md')['file-pilot-links'], [
        '[[ShadowNotes/docs]]',
        '[[ShadowNotes/empty]]',
        '[[ShadowNotes/readme]]',
    ]);
    assert.deepEqual(f.properties('ShadowNotes/docs.md')['file-pilot-links'], [
        '[[ShadowNotes/report]]',
    ]);
    assert.deepEqual(f.properties('ShadowNotes/empty.md')['file-pilot-links'], []);
    assert.deepEqual(f.properties('ShadowNotes/readme.md')['file-pilot-links'], []);
    assert.deepEqual(f.properties('ShadowNotes/report.md')['file-pilot-links'], []);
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

    await f.service.syncLocationGraph(f.tree);
    const firstWriteCount = f.writes.length;
    await f.stateService.setGraphState('Saved', false);
    const dataWriteCount = f.dataWrites.length;
    const original = new Map(f.contents);
    const second = await f.service.syncLocationGraph(f.tree);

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
    await f.service.syncLocationGraph(f.tree);

    const moved = { ...record, path: 'report.pdf' };
    const updatedTree = buildPortalTree([folder, moved], 'Project');
    const changed = await f.service.syncLocationGraph(updatedTree);

    assert.deepEqual(changed, { updatedNoteCount: 2, unchangedNoteCount: 1 });
    assert.deepEqual(f.properties('Project.md')['file-pilot-links'], [
        '[[ShadowNotes/docs]]',
        '[[ShadowNotes/report]]',
    ]);
    assert.deepEqual(f.properties('ShadowNotes/docs.md')['file-pilot-links'], []);
});

test('missing Shadow Note throws before any properties are changed', async () => {
    const record = makeFileRecord('report', {
        path: 'report.pdf',
        shadowNotePath: 'ShadowNotes/report.md',
    });
    const f = await createFixture({
        records: [record],
        missingPaths: ['ShadowNotes/report.md'],
    });
    const previous = new Map(f.contents);

    await assert.rejects(
        f.service.syncLocationGraph(f.tree),
        error => error instanceof FilePilotError
            && error.code === 'SHADOW_NOTE_NOT_FOUND',
    );
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.contents, previous);
});

test('missing Portal Note throws a structured error', async () => {
    const f = await createFixture({ missingPaths: ['Project.md'] });
    await assert.rejects(
        f.service.syncLocationGraph(f.tree),
        error => error instanceof FilePilotError
            && error.code === 'PORTAL_NOTE_NOT_FOUND',
    );
    assert.deepEqual(f.writes, []);
});

test('invalid Portal Note YAML rejects with FilePilotError', async () => {
    const f = await createFixture({
        portalContent: '---\nvalue: [\n---\n\n# Overview\n',
    });
    await assert.rejects(
        f.service.syncLocationGraph(f.tree),
        error => error instanceof FilePilotError
            && error.code === 'FILE_GRAPH_FRONTMATTER_INVALID',
    );
    assert.deepEqual(f.writes, []);
});

test('a scalar frontmatter value is rejected instead of replacing it', async () => {
    const f = await createFixture({ portalContent: '---\nhello\n---\n' });
    await assert.rejects(
        f.service.syncLocationGraph(f.tree),
        error => error instanceof FilePilotError
            && error.code === 'FILE_GRAPH_FRONTMATTER_INVALID',
    );
});

test('graph synchronization of an empty tree writes an empty root links property', async () => {
    const f = await createFixture();
    const result = await f.service.syncLocationGraph(f.tree);
    assert.deepEqual(result, { updatedNoteCount: 1, unchangedNoteCount: 0 });
    assert.deepEqual(f.properties('Project.md')['file-pilot-links'], []);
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
    const f = await createFixture({ extraFiles: { 'A.md': '' } });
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
        assert.equal(f.dataWrites[0].pluginData.graphDirty, true);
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

test('captures only managed Markdown relationships with both node identities', async () => {
    const f = await createFixture({
        portalContent: [
            '---',
            'file-pilot-links:',
            '  - "[[ShadowNotes/report]]"',
            '  - "[[ShadowNotes/report|Report]]"',
            '  - "[[Missing]]"',
            '  - "[[image.png]]"',
            '  - "[[Project]]"',
            'other-links: ["[[Other]]"]',
            '---',
            '[[Isolated]]',
        ].join('\n'),
        extraFiles: {
            'ShadowNotes/report.md': [
                '---',
                'file-id: "Ab7Xc9Km2LdQ"',
                'file-pilot-links: ["[[Design#Overview]]"]',
                '---',
            ].join('\n'),
            'Design.md': '# Design',
            'Isolated.md': '# Isolated',
            'Other.md': '',
            'image.png': '',
        },
    });

    const before = new Map(f.contents);
    const snapshot = await f.service.captureGraph();

    assert.deepEqual(snapshot, {
        version: 1,
        nodes: [
            { path: 'Project.md' },
            { path: 'ShadowNotes/report.md', fileId: 'Ab7Xc9Km2LdQ' },
            { path: 'Design.md' },
        ],
        relations: { 0: [1], 1: [2] },
    });
    assert.deepEqual(f.contents, before);
    assert.deepEqual(f.writes, []);
});

test('captures an empty graph when no managed relationship resolves', async () => {
    const f = await createFixture({
        portalContent: '---\nfile-pilot-links: ["[[Missing]]"]\n---\n[[A]]',
        extraFiles: { 'A.md': '---\nfile-id: "Ab7Xc9Km2LdQ"\n---\n' },
    });
    assert.deepEqual(await f.service.captureGraph(), {
        version: 1, nodes: [], relations: {},
    });
});

test('captures reciprocal links and preserves duplicate file IDs', async () => {
    const f = await createFixture({
        extraFiles: {
            'A.md': '---\nfile-id: "Ab7Xc9Km2LdQ"\nfile-pilot-links: ["[[B]]"]\n---\n',
            'B.md': '---\nfile-id: "Ab7Xc9Km2LdQ"\nfile-pilot-links: ["[[A]]"]\n---\n',
        },
    });
    assert.deepEqual(await f.service.captureGraph(), {
        version: 1,
        nodes: [
            { path: 'A.md', fileId: 'Ab7Xc9Km2LdQ' },
            { path: 'B.md', fileId: 'Ab7Xc9Km2LdQ' },
        ],
        relations: { 0: [1], 1: [0] },
    });
});

test('captures the location graph including an empty folder', async () => {
    const f = await createFixture({
        records: [makeFolder('empty', 'Empty')],
    });
    await f.service.syncLocationGraph(f.tree);
    assert.deepEqual(await f.service.captureGraph(), {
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
        const f = await createFixture({ extraFiles: { 'A.md': content } });
        await assert.rejects(f.service.captureGraph(), {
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
    const result = await f.stateService.runExclusive('save', () => f.service.captureGraph());
    assert.deepEqual(result, { version: 1, nodes: [], relations: {} });
    assert.equal(reads, 1);
    assert.deepEqual(f.writes, []);
    assert.equal(f.stateService.activeOperation, null);
});

test('marks additions and removals dirty before writing, but leaves no-op edits clean', async () => {
    const f = await createFixture({ extraFiles: { 'A.md': '' } });
    const source = f.entries.get('A.md');
    const target = f.entries.get('Project.md');
    const process = f.app.fileManager.processFrontMatter;
    f.app.fileManager.processFrontMatter = async (file, callback) => {
        assert.equal(f.stateService.activeOperation, 'edit');
        assert.equal(f.stateService.getGraphState().graphDirty, true);
        assert.equal(f.dataWrites.at(-1).pluginData.graphDirty, true);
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
    const f = await createFixture({ extraFiles: { 'A.md': '' } });
    const failure = new Error('dirty persistence failed');
    f.adapter.saveData = async () => { throw failure; };
    const original = new Map(f.contents);
    await assert.rejects(f.service.setNodeConnection(
        f.entries.get('A.md'), f.entries.get('Project.md'), true,
    ), error => error === failure);
    await assert.rejects(
        f.stateService.runExclusive('sync', () => f.service.syncLocationGraph(f.tree)),
        error => error === failure,
    );
    assert.equal(f.stateService.activeOperation, null);
    assert.deepEqual(f.stateService.getGraphState(), { activeGraphName: 'Saved', graphDirty: false });
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.contents, original);
});

test('retains the persisted dirty flag when a later synchronization write fails', async () => {
    const f = await createFixture({
        records: [makeFileRecord('report', { path: 'report.pdf', shadowNotePath: 'ShadowNotes/report.md' })],
    });
    const process = f.app.fileManager.processFrontMatter;
    const failure = new Error('second write failed');
    f.app.fileManager.processFrontMatter = async (file, callback) => {
        assert.equal(f.stateService.activeOperation, 'sync');
        assert.equal(f.stateService.getGraphState().graphDirty, true);
        assert.equal(f.dataWrites.length, 1);
        if (f.writes.length === 1) throw failure;
        return process(file, callback);
    };
    await assert.rejects(
        f.stateService.runExclusive('sync', () => f.service.syncLocationGraph(f.tree)),
        error => error === failure,
    );
    assert.deepEqual(f.writes, ['Project.md']);
    assert.equal(f.stateService.activeOperation, null);
    assert.equal(f.stateService.getGraphState().graphDirty, true);
    assert.equal(f.dataWrites.length, 1);
});
