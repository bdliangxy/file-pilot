import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createJiti } from 'jiti';
import { JSDOM } from 'jsdom';
import { setLanguage } from '../fakes/obsidian.mjs';
import { Component, Notice } from '../fakes/obsidian-plugin.mjs';

const jiti = createJiti(import.meta.url, {
    alias: { obsidian: fileURLToPath(new URL('../fakes/obsidian-plugin.mjs', import.meta.url)) },
});
const { FileGraphResultPanel } = await jiti.import('../../src/ui/file-graph-result-panel.ts');
const { FilePilotError } = await jiti.import('../../src/error.ts');
const { en } = await jiti.import('../../src/i18n/locales/en.ts');
const { zh } = await jiti.import('../../src/i18n/locales/zh.ts');

function edge(sourceIndex, targetIndex) {
    return { sourceIndex, targetIndex };
}

function state(activeGraphName = 'Target', graphDirty = false) {
    return { activeGraphName, graphDirty };
}

function complete() {
    const nodes = [{ path: 'A.md' }, { path: 'B.md', fileId: 'File00000001' }];
    return {
        status: 'success', sourceName: 'Source', targetName: 'Target', finalState: state(),
        snapshot: { version: 1, nodes, relations: { 0: [1], 1: [0] } },
        application: {
            status: 'success', updatedNoteCount: 1, unchangedNoteCount: 3,
            resolution: {
                resolvedNodes: new Map([[0, { path: 'A.md' }], [1, { path: 'B.md' }]]),
                missingNodes: [], conflictingNodes: [], extraNotePaths: ['Extra.md'],
                restorableRelations: [edge(0, 1), edge(1, 0)], skippedRelations: [],
                snapshotNodeCount: 2, vaultNoteCount: 4, scopeNoteCount: 3, totalRelationCount: 2,
            },
        },
    };
}

function partial() {
    const nodes = [
        { path: 'A.md' }, { path: 'B.md' },
        { path: 'Old/Missing.md', fileId: 'File00000001' },
        { path: 'Deleted.md' },
        { path: 'Old/Conflict.md', fileId: 'File00000002' },
        { path: 'Other/Conflict.md', fileId: 'File00000003' },
    ];
    return {
        status: 'partial', sourceName: null, targetName: 'File Location', finalState: state('File Location', true),
        snapshot: { version: 1, nodes, relations: { 0: [1, 2], 2: [4], 3: [1], 4: [5], 5: [0] } },
        application: {
            status: 'success', updatedNoteCount: 2, unchangedNoteCount: 5,
            resolution: {
                resolvedNodes: new Map([[0, { path: 'A.md' }], [1, { path: 'B.md' }]]),
                missingNodes: [2, 3], conflictingNodes: [{ path: 'Actual/Conflict.md', nodeIndices: [4, 5] }],
                extraNotePaths: ['Extra.md'], restorableRelations: [edge(0, 1)],
                skippedRelations: [edge(0, 2), edge(2, 4), edge(3, 1), edge(4, 5), edge(5, 0)],
                snapshotNodeCount: 6, vaultNoteCount: 7, scopeNoteCount: 4, totalRelationCount: 6,
            },
        },
    };
}

function applicationFailure(stage, extra = {}, base = partial()) {
    return {
        ...base, status: 'failure', stage: 'apply', finalState: state('Source', true),
        application: {
            status: 'failure', stage, error: new Error('Application failure'),
            resolution: base.application.resolution, rollbackFailures: [], ...extra,
        },
    };
}

function setup(t, result, { locale = 'en', clipboard } = {}) {
    setLanguage(locale);
    Notice.messages.length = 0;
    const dom = new JSDOM('<!doctype html><html><body><textarea></textarea></body></html>');
    const { document, HTMLElement, navigator } = dom.window;
    HTMLElement.prototype.createEl = function (tag, options = {}) {
        const el = document.createElement(tag);
        if (options.cls) el.className = options.cls;
        if (options.text !== undefined) el.textContent = options.text;
        for (const [key, value] of Object.entries(options.attr ?? {})) el.setAttribute(key, value);
        this.appendChild(el);
        return el;
    };
    HTMLElement.prototype.createDiv = function (options) { return this.createEl('div', options); };
    HTMLElement.prototype.addClass = function (name) { this.classList.add(name); };
    HTMLElement.prototype.removeClass = function (name) { this.classList.remove(name); };
    const captures = new WeakMap();
    HTMLElement.prototype.setPointerCapture = function (id) {
        if (!captures.has(this)) captures.set(this, new Set());
        captures.get(this).add(id);
    };
    HTMLElement.prototype.hasPointerCapture = function (id) { return captures.get(this)?.has(id) ?? false; };
    HTMLElement.prototype.releasePointerCapture = function (id) { captures.get(this)?.delete(id); };
    const copied = [];
    if (clipboard !== null) {
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: clipboard ?? { async writeText(text) { copied.push(text); } },
        });
    }
    const parent = new Component();
    let closes = 0;
    const panel = new FileGraphResultPanel(document, result, () => {
        closes++;
        parent.removeChild(panel);
    });
    parent.addChild(panel);
    t.after(() => { parent.unload(); dom.window.close(); setLanguage('en'); });
    const root = () => document.querySelector('.file-pilot-graph-result-panel');
    const get = name => root()?.querySelector('.file-pilot-graph-result-' + name);
    const sections = () => [...root()?.querySelectorAll('.file-pilot-graph-result-section') ?? []];
    const section = title => sections().find(el => el.firstElementChild.textContent === title);
    const blocks = title => [...section(title).querySelectorAll('.file-pilot-graph-result-block')].map(el => el.textContent);
    const button = label => [...root().querySelectorAll('button')].find(el => el.textContent === label);
    return { dom, document, parent, panel, root, get, sections, section, blocks, button, copied, closes: () => closes };
}

function field(label, value, locale = en) {
    return locale.graphResultField.replace('{label}', label).replace('{value}', String(value));
}

test('complete restoration displays exact basic, node, relationship, write and final-state fields', t => {
    const f = setup(t, complete());
    assert.equal(f.get('title').textContent, en.graphResultSwitchTitle);
    assert.equal(f.get('status').textContent, en.graphResultComplete);
    assert.equal(f.get('status').classList.contains('is-success'), true);
    assert.deepEqual(f.blocks(en.graphResultBasic), [
        field(en.graphResultSource, 'Source'), field(en.graphResultTarget, 'Target'),
        field(en.graphResultStatus, en.graphResultComplete),
    ]);
    assert.deepEqual(f.blocks(en.graphResultNodeStats), [
        field(en.graphResultTargetNodes, 2), field(en.graphResultMatchedNodes, 2),
        field(en.graphResultMissingNodes, 0), field(en.graphResultConflictNodes, 0),
        field(en.graphResultUnmatchedNotes, 2),
    ]);
    assert.deepEqual(f.blocks(en.graphResultRelationStats), [
        field(en.graphResultTargetRelations, 2), field(en.graphResultRestoredRelations, 2),
        field(en.graphResultSkippedRelations, 0), field(en.graphResultUpdatedNotes, 1),
        field(en.graphResultUnchangedNotes, 3),
    ]);
    assert.deepEqual(f.blocks(en.graphResultFinalState), [
        field(en.graphResultFinalBinding, 'Target'), field(en.graphResultDirty, en.graphResultNo),
    ]);
    assert.equal(f.root().querySelectorAll('details').length, 0);
});

test('partial restoration reports missing identities and conflicts with full paths and counts skipped edges once', t => {
    const f = setup(t, partial());
    assert.equal(f.get('status').textContent, en.graphResultPartial);
    assert.equal(f.get('status').classList.contains('is-partial'), true);
    assert.equal(f.blocks(en.graphResultBasic)[0], field(en.graphResultSource, en.graphUnsaved));
    assert.deepEqual(f.blocks(en.graphResultNodeStats), [
        field(en.graphResultTargetNodes, 6), field(en.graphResultMatchedNodes, 2),
        field(en.graphResultMissingNodes, 2), field(en.graphResultConflictNodes, 2),
        field(en.graphResultUnmatchedNotes, 4),
    ]);
    assert.deepEqual(f.blocks(en.graphResultRelationStats), [
        field(en.graphResultTargetRelations, 6), field(en.graphResultRestoredRelations, 1),
        field(en.graphResultSkippedRelations, 5), field(en.graphResultUpdatedNotes, 2),
        field(en.graphResultUnchangedNotes, 5),
    ]);
    const [missing, conflict] = f.root().querySelectorAll('details');
    assert.equal(missing.open, false);
    assert.equal(conflict.open, false);
    assert.equal(missing.firstElementChild.textContent, en.graphResultMissingDetails.replace('{count}', '2'));
    const missingBlocks = [...missing.querySelectorAll('.file-pilot-graph-result-block')].map(el => el.textContent);
    assert.deepEqual(missingBlocks, [
        [field(en.graphResultOriginalPath, 'Old/Missing.md'), field(en.graphResultFileId, 'File00000001'),
            field(en.graphResultAffectedRelations, 2), 'A.md \u2192 Old/Missing.md (FileRecord ID: File00000001)',
            'Old/Missing.md (FileRecord ID: File00000001) \u2192 Old/Conflict.md (FileRecord ID: File00000002)'].join('\n'),
        [field(en.graphResultOriginalPath, 'Deleted.md'), field(en.graphResultAffectedRelations, 1),
            'Deleted.md \u2192 B.md'].join('\n'),
    ]);
    assert.equal(conflict.firstElementChild.textContent, en.graphResultConflictDetails.replace('{count}', '2').replace('{groups}', '1'));
    assert.deepEqual([...conflict.querySelectorAll('.file-pilot-graph-result-block')].map(el => el.textContent), [[
        field(en.graphResultActualPath, 'Actual/Conflict.md'), field(en.graphResultConflictIdentities, 2),
        field(en.graphResultOriginalPath, 'Old/Conflict.md'), field(en.graphResultFileId, 'File00000002'),
        field(en.graphResultOriginalPath, 'Other/Conflict.md'), field(en.graphResultFileId, 'File00000003'),
        field(en.graphResultAffectedRelations, 3),
        'Old/Missing.md (FileRecord ID: File00000001) \u2192 Old/Conflict.md (FileRecord ID: File00000002)',
        'Old/Conflict.md (FileRecord ID: File00000002) \u2192 Other/Conflict.md (FileRecord ID: File00000003)',
        'Other/Conflict.md (FileRecord ID: File00000003) \u2192 A.md',
    ].join('\n')]);
});

test('early switch failures show each stage and final state without inventing statistics or rollback', t => {
    for (const [stage, label] of [
        ['load-target', en.graphResultLoadTarget], ['reload-target', en.graphResultReloadTarget],
        ['check', en.graphResultCheck], ['decision', en.graphResultDecision],
        ['save', en.graphResultSave], ['save-state', en.graphResultSaveState],
    ]) {
        const f = setup(t, {
            status: 'failure', sourceName: 'Source', targetName: 'Target',
            stage, error: new Error('Read failed'), finalState: state('Saved source', true),
        });
        assert.equal(f.get('status').textContent, en.graphResultSwitchFailed);
        assert.equal(f.get('status').classList.contains('is-failure'), true);
        assert.deepEqual(f.blocks(en.graphResultFailureDetails), [
            field(en.graphResultFailureStage, label),
            field(en.graphResultFailureReason, en.graphOperationFailed.replace('{error}', 'Read failed')),
        ]);
        assert.equal(f.section(en.graphResultNodeStats), undefined);
        assert.equal(f.section(en.graphResultRelationStats), undefined);
        assert.equal(f.section(en.graphResultRollback), undefined);
        assert.equal(f.section(en.graphResultStateRecovery), undefined);
        assert.equal(f.blocks(en.graphResultFinalState)[0], field(en.graphResultFinalBinding, 'Saved source'));
    }
});

test('prepare failure without resolution reports only snapshot totals and no rollback requirement', t => {
    const f = setup(t, applicationFailure('prepare', { resolution: undefined }));
    assert.deepEqual(f.blocks(en.graphResultNodeStats), [field(en.graphResultTargetNodes, 6)]);
    assert.deepEqual(f.blocks(en.graphResultRelationStats), [field(en.graphResultTargetRelations, 6)]);
    assert.deepEqual(f.blocks(en.graphResultRollback), [en.graphResultRollbackNotRequired]);
    assert.equal(f.section(en.graphResultStateRecovery), undefined);
    assert.equal(f.blocks(en.graphResultFailureDetails)[0], field(en.graphResultFailureStage, en.graphResultPrepare));
});

test('prepare failure after resolution reports restorable not restored relations and retains anomaly details', t => {
    const f = setup(t, applicationFailure('prepare'));
    assert.deepEqual(f.blocks(en.graphResultRelationStats), [
        field(en.graphResultTargetRelations, 6), field(en.graphResultRestorableRelations, 1),
        field(en.graphResultSkippedRelations, 5),
    ]);
    assert.equal(f.root().querySelectorAll('details').length, 3);
    assert.deepEqual(f.blocks(en.graphResultRollback), [en.graphResultRollbackNotRequired]);
});

test('write failure includes failed note, raw error and successful recovery without claiming restored counts', t => {
    const f = setup(t, applicationFailure('write', {
        failedNotePath: 'A.md', error: new Error('Permission denied'),
    }));
    assert.deepEqual(f.blocks(en.graphResultFailureDetails), [
        field(en.graphResultFailureStage, en.graphProgressWrite),
        field(en.graphResultFailureReason, en.graphOperationFailed.replace('{error}', 'Permission denied')),
        field(en.graphResultFailedNote, 'A.md'),
    ]);
    assert.deepEqual(f.blocks(en.graphResultRollback), [en.graphResultRollbackNoFailures]);
    assert.deepEqual(f.blocks(en.graphResultStateRecovery), [en.graphResultStateRecoverySucceeded]);
    assert.deepEqual(f.blocks(en.graphResultRelationStats), [
        field(en.graphResultTargetRelations, 6), field(en.graphResultRestorableRelations, 1),
        field(en.graphResultSkippedRelations, 5),
    ]);
});

test('state commit failure reports rollback and recovery without a fabricated failed note', t => {
    const f = setup(t, applicationFailure('state'));
    assert.equal(f.blocks(en.graphResultFailureDetails)[0], field(en.graphResultFailureStage, en.graphProgressCommitState));
    assert.equal(f.blocks(en.graphResultFailureDetails).length, 2);
    assert.deepEqual(f.blocks(en.graphResultRollback), [en.graphResultRollbackNoFailures]);
    assert.deepEqual(f.blocks(en.graphResultStateRecovery), [en.graphResultStateRecoverySucceeded]);
});

test('rollback and state recovery failures are reported independently with all failed paths and reasons', t => {
    const result = applicationFailure('write', {
        failedNotePath: 'A.md',
        rollbackFailures: [
            { path: 'A.md', error: new Error('Rollback A failed') },
            { path: 'B.md', error: 'Rollback B failed' },
        ],
        stateRecoveryError: new Error('State recovery failed'),
    });
    result.finalState = state(null, true);
    const f = setup(t, result);
    assert.deepEqual(f.blocks(en.graphResultRollback), [
        en.graphRollbackIncomplete,
        [field(en.graphResultFailedNote, 'A.md'), field(en.graphResultFailureReason, en.graphOperationFailed.replace('{error}', 'Rollback A failed'))].join('\n'),
        [field(en.graphResultFailedNote, 'B.md'), field(en.graphResultFailureReason, en.graphOperationFailed.replace('{error}', 'Rollback B failed'))].join('\n'),
    ]);
    assert.equal(f.section(en.graphResultRollback).tagName, 'DETAILS');
    assert.deepEqual(f.blocks(en.graphResultStateRecovery), [
        en.graphStateRecoveryFailed,
        field(en.graphResultFailureReason, en.graphOperationFailed.replace('{error}', 'State recovery failed')),
    ]);
    assert.deepEqual(f.blocks(en.graphResultFinalState), [
        field(en.graphResultFinalBinding, en.graphResultUnbound), field(en.graphResultDirty, en.graphResultYes),
    ]);
});

test('state recovery success after incomplete rollback does not imply restoration of original graph', t => {
    const result = applicationFailure('write', { rollbackFailures: [{ path: 'A.md', error: 'Failed' }] });
    result.finalState = state(null, true);
    const f = setup(t, result);
    assert.equal(f.blocks(en.graphResultRollback)[0], en.graphRollbackIncomplete);
    assert.deepEqual(f.blocks(en.graphResultStateRecovery), [en.graphResultStateRecoverySucceeded]);
    assert.equal(f.blocks(en.graphResultFinalState)[0], field(en.graphResultFinalBinding, en.graphResultUnbound));
});

test('localized known errors retain the original diagnostic message and render it as plain text', t => {
    const raw = '<img src=x onerror=alert(1)>';
    const f = setup(t, {
        status: 'failure', stage: 'load-target', sourceName: '<b>Source</b>', targetName: 'Target',
        error: new FilePilotError('FILE_GRAPH_SNAPSHOT_INVALID', raw), finalState: state('Source'),
    });
    assert.equal(f.blocks(en.graphResultFailureDetails)[1], field(en.graphResultFailureReason, en.graphSnapshotInvalid + '\n' + raw));
    assert.equal(f.root().querySelector('img, b'), null);
    assert.equal(f.blocks(en.graphResultBasic)[0], field(en.graphResultSource, '<b>Source</b>'));
});

function emptyCreation() {
    return {
        status: 'success', mode: 'empty', sourceName: 'Source', finalState: state(null, true),
        snapshot: { version: 1, nodes: [], relations: {} },
        application: {
            status: 'success', updatedNoteCount: 2, unchangedNoteCount: 5,
            resolution: {
                resolvedNodes: new Map(), missingNodes: [], conflictingNodes: [],
                extraNotePaths: ['A.md', 'B.md'], restorableRelations: [], skippedRelations: [],
                snapshotNodeCount: 0, vaultNoteCount: 7, scopeNoteCount: 7, totalRelationCount: 0,
            },
        },
    };
}

test('empty creation success shows clearing and write statistics without meaningless target node counts', t => {
    const f = setup(t, emptyCreation());
    assert.equal(f.get('title').textContent, en.graphResultCreateTitle);
    assert.equal(f.get('status').textContent, en.graphResultCreated);
    assert.deepEqual(f.blocks(en.graphResultBasic), [
        field(en.graphResultSource, 'Source'), field(en.graphCreateMode, en.graphCreateEmpty),
        field(en.graphResultStatus, en.graphResultCreated),
    ]);
    assert.deepEqual(f.blocks(en.graphResultClearStats), [
        en.graphResultCleared, field(en.graphResultUpdatedNotes, 2), field(en.graphResultUnchangedNotes, 5),
    ]);
    assert.equal(f.section(en.graphResultNodeStats), undefined);
    assert.equal(f.section(en.graphResultRelationStats), undefined);
    assert.deepEqual(f.blocks(en.graphResultFinalState), [
        field(en.graphResultFinalBinding, en.graphResultUnbound), field(en.graphResultDirty, en.graphResultYes),
        en.graphCreateUnsavedDescription,
    ]);
});

test('inherited creation success preserves relationships and omits all application statistics', t => {
    const f = setup(t, { status: 'success', mode: 'inherit', sourceName: 'Source', finalState: state(null, true) });
    assert.equal(f.get('status').textContent, en.graphResultCreated);
    assert.equal(f.blocks(en.graphResultBasic)[1], field(en.graphCreateMode, en.graphCreateInherit));
    assert.deepEqual(f.blocks(en.graphResultOutcome), [en.graphCreateInheritDescription]);
    assert.equal(f.section(en.graphResultNodeStats), undefined);
    assert.equal(f.section(en.graphResultRelationStats), undefined);
    assert.equal(f.section(en.graphResultClearStats), undefined);
});

test('creation failures show the correct failure status and never claim clearing or inheritance succeeded', t => {
    for (const mode of ['empty', 'inherit']) {
        for (const stage of ['check', 'decision', 'save', 'save-state']) {
            const f = setup(t, { status: 'failure', mode, stage, error: 'Failed', sourceName: 'Source', finalState: state('Source') });
            assert.equal(f.get('status').textContent, en.graphResultCreateFailed);
            assert.ok(f.section(en.graphResultFailureDetails));
            assert.equal(f.section(en.graphResultClearStats), undefined);
            assert.equal(f.section(en.graphResultOutcome), undefined);
            assert.equal(f.section(en.graphResultRollback), undefined);
        }
    }
    const empty = setup(t, applicationFailure('write', { failedNotePath: 'A.md' }, emptyCreation()));
    assert.equal(empty.get('status').textContent, en.graphResultCreateFailed);
    assert.equal(empty.section(en.graphResultClearStats), undefined);
    assert.ok(empty.section(en.graphResultRollback));
    const inherit = setup(t, { status: 'failure', mode: 'inherit', stage: 'state', error: 'Failed', sourceName: 'Source', finalState: state('Source') });
    assert.equal(inherit.blocks(en.graphResultFailureDetails)[0], field(en.graphResultFailureStage, en.graphProgressCommitState));
    assert.equal(inherit.section(en.graphResultStateRecovery), undefined);
    assert.equal(inherit.section(en.graphResultOutcome), undefined);
});

test('cancelled and unchanged results create no panel', t => {
    for (const status of ['cancelled', 'unchanged']) {
        const f = setup(t, { status, sourceName: 'Source', targetName: 'Target', finalState: state('Source') });
        assert.equal(f.root(), null);
        assert.equal(f.panel.domCleanups.length, 0);
    }
    const f = setup(t, { status: 'cancelled', sourceName: 'Source', mode: 'inherit', finalState: state('Source') });
    assert.equal(f.root(), null);
});

test('copy uses the original report sections including all collapsed details and historical state', async t => {
    const result = applicationFailure('write', { rollbackFailures: [{ path: 'A.md', error: 'Rollback failed' }] });
    const f = setup(t, result);
    const expected = [en.graphResultSwitchTitle, ...f.sections().map(el => [
        el.firstElementChild.textContent,
        ...[...el.querySelectorAll('.file-pilot-graph-result-block')].map(block => block.textContent),
    ].join('\n'))].join('\n\n');
    assert.ok([...f.root().querySelectorAll('details')].every(el => !el.open));
    result.finalState.activeGraphName = 'Later graph';
    result.finalState.graphDirty = false;
    result.snapshot.nodes[2].path = 'Later path.md';
    f.button(en.graphResultCopy).click();
    await nextTurn();
    assert.deepEqual(f.copied, [expected]);
    assert.ok(f.copied[0].includes('Old/Missing.md'));
    assert.ok(f.copied[0].includes('Actual/Conflict.md'));
    assert.ok(f.copied[0].includes('Rollback failed'));
    assert.ok(!f.copied[0].includes('Later graph'));
    assert.ok(!f.copied[0].includes('Later path.md'));
    assert.deepEqual(Notice.messages, [en.graphResultCopied]);
});

test('clipboard rejection and missing API report failure without false success', async t => {
    const log = t.mock.method(console, 'error', () => {});
    for (const clipboard of [null, { async writeText() { throw new Error('Denied'); } }]) {
        const f = setup(t, complete(), { clipboard });
        f.button(en.graphResultCopy).click();
        await nextTurn();
        assert.deepEqual(Notice.messages, [en.graphResultCopyFailed]);
        assert.ok(f.root());
    }
    assert.equal(log.mock.callCount(), 2);
});

test('close delegates to the parent, unload removes listeners and pending clipboard results do not notify', async t => {
    const log = t.mock.method(console, 'error', () => {});
    for (const fail of [false, true]) {
        let settle;
        const pending = new Promise((resolve, reject) => { settle = () => fail ? reject(new Error('Late failure')) : resolve(); });
        let calls = 0;
        const f = setup(t, complete(), { clipboard: { writeText() { calls++; return pending; } } });
        const copy = f.button(en.graphResultCopy);
        const close = f.button(en.graphResultClose);
        copy.click();
        close.click();
        assert.equal(f.closes(), 1);
        assert.equal(f.parent.children.length, 0);
        assert.equal(f.root(), null);
        assert.equal(f.panel.domCleanups.length, 0);
        copy.click();
        close.click();
        assert.equal(calls, 1);
        assert.equal(f.closes(), 1);
        settle();
        await nextTurn();
        assert.deepEqual(Notice.messages, []);
    }
    assert.equal(log.mock.callCount(), 1);
});

test('panel is non-modal, allows workspace input and removes itself on parent unload', t => {
    const f = setup(t, complete());
    assert.equal(f.root().getAttribute('role'), 'region');
    assert.equal(f.root().hasAttribute('aria-label'), false);
    assert.equal(f.root().hasAttribute('title'), false);
    assert.equal(f.get('title').textContent, en.graphResultSwitchTitle);
    assert.equal(f.root().hasAttribute('aria-modal'), false);
    assert.equal(f.document.querySelector('.modal, .modal-bg, .file-pilot-graph-interaction-overlay'), null);
    const editor = f.document.querySelector('textarea');
    let received = 0;
    editor.addEventListener('keydown', () => received++);
    const event = new f.dom.window.KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
    assert.equal(editor.dispatchEvent(event), true);
    assert.equal(received, 1);
    f.parent.unload();
    assert.equal(f.root(), null);
});

test('Chinese report includes translated labels, anomaly sections, failure and recovery text and copy feedback', async t => {
    const f = setup(t, applicationFailure('state', {
        rollbackFailures: [{ path: 'A.md', error: 'Failed' }], stateRecoveryError: 'Recovery failed',
    }), { locale: 'zh' });
    assert.equal(f.get('title').textContent, zh.graphResultSwitchTitle);
    assert.equal(f.get('status').textContent, zh.graphResultSwitchFailed);
    assert.equal(f.blocks(zh.graphResultBasic)[0], field(zh.graphResultSource, zh.graphUnsaved, zh));
    assert.equal(f.blocks(zh.graphResultNodeStats)[3], field(zh.graphResultConflictNodes, 2, zh));
    assert.equal(f.blocks(zh.graphResultFailureDetails)[0], field(zh.graphResultFailureStage, zh.graphProgressCommitState, zh));
    assert.equal(f.blocks(zh.graphResultRollback)[0], zh.graphRollbackIncomplete);
    assert.equal(f.blocks(zh.graphResultStateRecovery)[0], zh.graphStateRecoveryFailed);
    f.button(zh.graphResultCopy).click();
    await nextTurn();
    assert.deepEqual(Notice.messages, [zh.graphResultCopied]);
    assert.ok(f.copied[0].includes(zh.graphResultMissingDetails.replace('{count}', '2')));
    assert.ok(f.copied[0].includes(zh.graphResultConflictDetails.replace('{count}', '2').replace('{groups}', '1')));
});

test('result panel CSS is local, fixed and scrollable with a lower layer than the guard', t => {
    const css = readFileSync(new URL('../../styles.css', import.meta.url), 'utf8');
    const localCss = css.slice(css.indexOf('/* File graph interaction guard */'));
    const dom = new JSDOM(`<!doctype html><html><head><style>${localCss}</style></head><body>
        <div class="file-pilot-graph-result-panel"><div class="file-pilot-graph-result-content"><div class="file-pilot-graph-result-block"></div></div></div>
        <div class="file-pilot-graph-interaction-overlay"></div><div id="ordinary"></div>
        </body></html>`);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const style = selector => dom.window.getComputedStyle(document.querySelector(selector));
    const panel = style('.file-pilot-graph-result-panel');
    assert.equal(panel.position, 'fixed');
    assert.equal(panel.display, 'flex');
    assert.equal(style('.file-pilot-graph-result-content').overflowY, 'auto');
    assert.equal(style('.file-pilot-graph-result-block').whiteSpace, 'pre-wrap');
    assert.ok(Number(panel.zIndex) < Number(style('.file-pilot-graph-interaction-overlay').zIndex));
    assert.notEqual(style('#ordinary').position, 'fixed');
});

function dragEvent(f, el, type, x, y, id = 1, button = 0) {
    const event = new f.dom.window.MouseEvent(type, { clientX: x, clientY: y, button, bubbles: true, cancelable: true });
    Object.defineProperty(event, 'pointerId', { value: id });
    el.dispatchEvent(event);
    return event;
}
function position(el) {
    return ['--file-pilot-modal-x', '--file-pilot-modal-y'].map(name => el.style.getPropertyValue(name));
}

test('result header uses shared dragging with cumulative offsets, pointer filtering and cancellation', t => {
    const f = setup(t, complete());
    const panel = f.root();
    const header = f.get('header');
    assert.ok(panel.classList.contains('file-pilot-graph-modal'));
    assert.ok(header.classList.contains('file-pilot-graph-modal-title'));
    assert.ok(f.panel.dragController instanceof f.dom.window.AbortController);
    dragEvent(f, f.get('content'), 'pointerdown', 10, 20);
    dragEvent(f, f.get('content'), 'pointermove', 50, 60);
    assert.deepEqual(position(panel), ['', '']);
    dragEvent(f, header, 'pointerdown', 10, 20, 1, 2);
    dragEvent(f, header, 'pointermove', 80, 80);
    assert.deepEqual(position(panel), ['', '']);
    assert.equal(dragEvent(f, header, 'pointerdown', 10, 20).defaultPrevented, true);
    assert.equal(header.hasPointerCapture(1), true);
    dragEvent(f, header, 'pointermove', 100, 100, 2);
    assert.deepEqual(position(panel), ['', '']);
    dragEvent(f, header, 'pointermove', 40, 60);
    assert.deepEqual(position(panel), ['30px', '40px']);
    dragEvent(f, header, 'pointerup', 40, 60);
    dragEvent(f, header, 'pointermove', 80, 80);
    assert.deepEqual(position(panel), ['30px', '40px']);
    dragEvent(f, header, 'pointerdown', 40, 60);
    dragEvent(f, header, 'pointermove', 35, 70);
    assert.deepEqual(position(panel), ['25px', '50px']);
    dragEvent(f, header, 'pointercancel', 35, 70);
    dragEvent(f, header, 'pointermove', 90, 90);
    assert.deepEqual(position(panel), ['25px', '50px']);
    dragEvent(f, header, 'pointerdown', 35, 70);
    dragEvent(f, header, 'lostpointercapture', 35, 70);
    dragEvent(f, header, 'pointermove', 90, 90);
    assert.deepEqual(position(panel), ['25px', '50px']);
});

test('closing a dragged report aborts listeners, releases capture and clears offsets in its own window', t => {
    const f = setup(t, complete());
    const other = setup(t, complete());
    const panel = f.root();
    const header = f.get('header');
    const controller = f.panel.dragController;
    assert.ok(controller instanceof f.dom.window.AbortController);
    assert.ok(!(controller instanceof other.dom.window.AbortController));
    dragEvent(f, header, 'pointerdown', 0, 0);
    dragEvent(f, header, 'pointermove', 20, 30);
    assert.deepEqual(position(panel), ['20px', '30px']);
    assert.deepEqual(position(other.root()), ['', '']);
    f.button(en.graphResultClose).click();
    assert.equal(controller.signal.aborted, true);
    assert.equal(header.hasPointerCapture(1), false);
    assert.equal(f.panel.dragController, null);
    assert.equal(panel.isConnected, false);
    assert.deepEqual(position(panel), ['', '']);
    assert.equal(panel.classList.contains('file-pilot-graph-modal'), false);
    assert.equal(header.classList.contains('file-pilot-graph-modal-title'), false);
    dragEvent(f, header, 'pointerdown', 0, 0);
    dragEvent(f, header, 'pointermove', 100, 100);
    assert.deepEqual(position(panel), ['', '']);
    assert.ok(other.root());
});

test('shared drag CSS adds the same indicator without changing the non-modal layout', t => {
    const css = readFileSync(new URL('../../styles.css', import.meta.url), 'utf8');
    assert.match(css, /\.file-pilot-graph-modal\s*\{\s*translate:\s*var\(--file-pilot-modal-x, 0px\) var\(--file-pilot-modal-y, 0px\)/);
    assert.match(css, /\.file-pilot-graph-modal-title\s*\{\s*cursor: move;\s*user-select: none;\s*touch-action: none;/);
    assert.match(css, /\.file-pilot-graph-result-header\.file-pilot-graph-modal-title::before\s*\{\s*content: '';\s*width: 36px;\s*height: 4px;/);
    assert.match(css, /\.file-pilot-graph-result-header\.file-pilot-graph-modal-title\s*\{\s*position: relative;\s*padding-top: 24px;/);
});
