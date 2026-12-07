import assert from 'node:assert/strict';
import test from 'node:test';
import { createJiti } from 'jiti';

const jiti = createJiti(import.meta.url);
const { buildGraphResolutionReport } = await jiti.import('../../src/utils/file-graph-report-utils.ts');

function fixture({
    nodes = [], relations = {}, resolved = [], missingNodes = [], conflictingNodes = [],
    extraNotePaths = [], restorableRelations = [], skippedRelations = [], outsideScopeCount = 0,
} = {}) {
    const snapshot = { version: 1, nodes, relations };
    const scopeNoteCount = resolved.length + conflictingNodes.length + extraNotePaths.length;
    const resolution = {
        resolvedNodes: new Map(resolved.map(index => [index, { path: nodes[index].path }])),
        missingNodes, conflictingNodes, extraNotePaths, restorableRelations, skippedRelations,
        snapshotNodeCount: nodes.length,
        vaultNoteCount: scopeNoteCount + outsideScopeCount,
        scopeNoteCount,
        totalRelationCount: restorableRelations.length + skippedRelations.length,
    };
    return { snapshot, resolution };
}

function edge(sourceIndex, targetIndex) {
    return { sourceIndex, targetIndex };
}

function detail(nodes, sourceIndex, targetIndex) {
    return { source: nodes[sourceIndex], target: nodes[targetIndex] };
}

test('complete matching produces no anomaly details and preserves the full Vault extra note count', () => {
    const { snapshot, resolution } = fixture({
        nodes: [{ path: 'A.md' }, { path: 'B.md', fileId: 'File00000001' }],
        relations: { 0: [1] },
        resolved: [0, 1], restorableRelations: [edge(0, 1)],
        extraNotePaths: ['Extra.md'],
    });
    assert.deepEqual(buildGraphResolutionReport(snapshot, resolution), {
        conflictingNodeCount: 0, unmatchedVaultNoteCount: 1, missingDetails: [], conflictDetails: [],
    });
});

test('empty snapshots report every Vault note as unmatched including notes outside the resolution scope', () => {
    for (const [extraNotePaths, outsideScopeCount] of [
        [[], 0], [['A.md', 'B.md'], 0], [['A.md'], 3], [[], 4],
    ]) {
        const { snapshot, resolution } = fixture({ extraNotePaths, outsideScopeCount });
        assert.deepEqual(buildGraphResolutionReport(snapshot, resolution), {
            conflictingNodeCount: 0,
            unmatchedVaultNoteCount: extraNotePaths.length + outsideScopeCount,
            missingDetails: [], conflictDetails: [],
        });
    }
});

test('missing managed nodes retain original path and FileRecord ID with incoming and outgoing skipped relationships', () => {
    const nodes = [
        { path: 'Project.md' },
        { path: 'Old/Report.md', fileId: 'File00000001' },
        { path: 'Budget.md' },
    ];
    const { snapshot, resolution } = fixture({
        nodes, relations: { 0: [1, 2], 1: [2] },
        resolved: [0, 2], missingNodes: [1],
        restorableRelations: [edge(0, 2)],
        skippedRelations: [edge(0, 1), edge(1, 2)],
    });
    assert.deepEqual(buildGraphResolutionReport(snapshot, resolution), {
        conflictingNodeCount: 0, unmatchedVaultNoteCount: 0,
        missingDetails: [{
            identity: nodes[1], affectedRelations: [detail(nodes, 0, 1), detail(nodes, 1, 2)],
        }],
        conflictDetails: [],
    });
});

test('ordinary missing nodes omit FileRecord IDs and isolated missing nodes have no affected relationships', () => {
    const nodes = [{ path: 'A.md' }, { path: 'Deleted.md' }, { path: 'Isolated.md' }];
    const { snapshot, resolution } = fixture({
        nodes, relations: { 0: [1] },
        resolved: [0], missingNodes: [1, 2], skippedRelations: [edge(0, 1)],
    });
    const report = buildGraphResolutionReport(snapshot, resolution);
    assert.deepEqual(report.missingDetails, [
        { identity: { path: 'Deleted.md' }, affectedRelations: [detail(nodes, 0, 1)] },
        { identity: { path: 'Isolated.md' }, affectedRelations: [] },
    ]);
    assert.equal(Object.hasOwn(report.missingDetails[0].identity, 'fileId'), false);
});

test('a skipped relationship between two missing nodes appears in both details but remains one global relationship', () => {
    const nodes = [{ path: 'A.md' }, { path: 'B.md' }];
    const { snapshot, resolution } = fixture({
        nodes, relations: { 0: [1] }, missingNodes: [0, 1], skippedRelations: [edge(0, 1)],
    });
    const report = buildGraphResolutionReport(snapshot, resolution);
    assert.deepEqual(report.missingDetails, nodes.map(identity => ({
        identity, affectedRelations: [detail(nodes, 0, 1)],
    })));
    assert.strictEqual(report.missingDetails[0].affectedRelations[0], report.missingDetails[1].affectedRelations[0]);
    assert.equal(resolution.skippedRelations.length, 1);
});

test('conflict counts distinguish target nodes from actual notes and exclude matched conflicts from unmatched Vault notes', () => {
    const nodes = [
        { path: 'A-old.md', fileId: 'File00000001' },
        { path: 'A-older.md', fileId: 'File00000001' },
        { path: 'A.md' },
        { path: 'B-old.md', fileId: 'File00000002' },
        { path: 'B.md' },
        { path: 'C.md' },
    ];
    const { snapshot, resolution } = fixture({
        nodes, resolved: [5],
        conflictingNodes: [
            { path: 'A.md', nodeIndices: [0, 1, 2] },
            { path: 'B.md', nodeIndices: [3, 4] },
        ],
        extraNotePaths: ['Extra.md'], outsideScopeCount: 4,
    });
    const report = buildGraphResolutionReport(snapshot, resolution);
    assert.deepEqual(report, {
        conflictingNodeCount: 5, unmatchedVaultNoteCount: 5,
        missingDetails: [],
        conflictDetails: [
            { path: 'A.md', identities: nodes.slice(0, 3), affectedRelations: [] },
            { path: 'B.md', identities: nodes.slice(3, 5), affectedRelations: [] },
        ],
    });
    assert.equal(report.conflictingNodeCount + resolution.resolvedNodes.size + resolution.missingNodes.length,
        resolution.snapshotNodeCount);
});

test('conflict groups deduplicate shared relation references while preserving opposite directions', () => {
    const nodes = [
        { path: 'Old/A.md', fileId: 'File00000001' },
        { path: 'A.md' },
        { path: 'C.md' },
    ];
    const { snapshot, resolution } = fixture({
        nodes, relations: { 0: [1], 1: [0], 2: [0] },
        resolved: [2], conflictingNodes: [{ path: 'A.md', nodeIndices: [0, 1] }],
        skippedRelations: [edge(0, 1), edge(1, 0), edge(2, 0)],
    });
    assert.deepEqual(buildGraphResolutionReport(snapshot, resolution).conflictDetails, [{
        path: 'A.md', identities: nodes.slice(0, 2),
        affectedRelations: [detail(nodes, 0, 1), detail(nodes, 1, 0), detail(nodes, 2, 0)],
    }]);
    assert.equal(resolution.skippedRelations.length, 3);
});

test('relations crossing conflict groups or missing nodes appear once in each affected group', () => {
    const nodes = [
        { path: 'Old/A.md', fileId: 'File00000001' }, { path: 'A.md' },
        { path: 'Old/B.md', fileId: 'File00000002' }, { path: 'B.md' },
        { path: 'Missing.md' }, { path: 'C.md' }, { path: 'D.md' },
    ];
    const { snapshot, resolution } = fixture({
        nodes, relations: { 0: [2, 4], 1: [0], 2: [3], 4: [3], 5: [6] },
        resolved: [5, 6], missingNodes: [4],
        conflictingNodes: [
            { path: 'A.md', nodeIndices: [0, 1] },
            { path: 'B.md', nodeIndices: [2, 3] },
        ],
        skippedRelations: [edge(0, 2), edge(0, 4), edge(1, 0), edge(2, 3), edge(4, 3)],
        restorableRelations: [edge(5, 6)],
    });
    const report = buildGraphResolutionReport(snapshot, resolution);
    assert.deepEqual(report.missingDetails, [
        { identity: nodes[4], affectedRelations: [detail(nodes, 0, 4), detail(nodes, 4, 3)] },
    ]);
    assert.deepEqual(report.conflictDetails, [
        { path: 'A.md', identities: nodes.slice(0, 2),
            affectedRelations: [detail(nodes, 0, 2), detail(nodes, 0, 4), detail(nodes, 1, 0)] },
        { path: 'B.md', identities: nodes.slice(2, 4),
            affectedRelations: [detail(nodes, 0, 2), detail(nodes, 2, 3), detail(nodes, 4, 3)] },
    ]);
    assert.equal(resolution.totalRelationCount, 6);
    assert.equal(resolution.skippedRelations.length, 5);
    assert.strictEqual(report.conflictDetails[0].affectedRelations[0], report.conflictDetails[1].affectedRelations[0]);
    assert.strictEqual(report.conflictDetails[0].affectedRelations[1], report.missingDetails[0].affectedRelations[0]);
});

test('location resolution adds out-of-scope notes while full Vault resolution counts only extra notes', () => {
    for (const outsideScopeCount of [0, 40]) {
        const { snapshot, resolution } = fixture({
            nodes: [{ path: 'Project.md' }, { path: 'Missing.md' }],
            resolved: [0], missingNodes: [1],
            extraNotePaths: ['Extra.md', 'Isolated.md'], outsideScopeCount,
        });
        assert.equal(buildGraphResolutionReport(snapshot, resolution).unmatchedVaultNoteCount, 2 + outsideScopeCount);
    }
});

test('invalid internal node indices fail instead of generating misleading identities', () => {
    for (const invalid of [
        { missingNodes: [2] },
        { conflictingNodes: [{ path: 'A.md', nodeIndices: [0, 2] }] },
        { skippedRelations: [edge(2, 0)] },
        { skippedRelations: [edge(0, 2)] },
    ]) {
        const { snapshot, resolution } = fixture({ nodes: [{ path: 'A.md' }], ...invalid });
        assert.throws(() => buildGraphResolutionReport(snapshot, resolution), /Invalid graph report node index: 2/);
    }
});

test('report conversion leaves snapshot and resolution unchanged and preserves original identity references', () => {
    const nodes = [
        { path: 'Old/A.md', fileId: 'File00000001' }, { path: 'A.md' }, { path: 'Missing.md' },
    ];
    const { snapshot, resolution } = fixture({
        nodes, relations: { 0: [1, 2] },
        missingNodes: [2], conflictingNodes: [{ path: 'A.md', nodeIndices: [0, 1] }],
        skippedRelations: [edge(0, 1), edge(0, 2)], extraNotePaths: ['Extra.md'],
    });
    const beforeSnapshot = structuredClone(snapshot);
    const beforeResolution = structuredClone(resolution);
    const report = buildGraphResolutionReport(snapshot, resolution);
    assert.deepEqual(snapshot, beforeSnapshot);
    assert.deepEqual(resolution, beforeResolution);
    assert.strictEqual(report.missingDetails[0].identity, nodes[2]);
    assert.strictEqual(report.conflictDetails[0].identities[0], nodes[0]);
    assert.deepEqual(buildGraphResolutionReport(snapshot, resolution), report);
});
