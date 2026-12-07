import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
import { Notice } from '../fakes/obsidian-settings.mjs';
import { setLanguage } from '../fakes/obsidian.mjs';

const jiti = createJiti(import.meta.url, {
    alias: {
        obsidian: fileURLToPath(
            new URL('../fakes/obsidian-settings.mjs', import.meta.url),
        ),
    },
});
const { showFileGraphFeedback, showLocationGraphSyncFeedback, getGraphOperationErrorMessage } = await jiti.import('../../src/utils/file-graph-utils.ts');
const { FilePilotError } = await jiti.import('../../src/error.ts');
const { en } = await jiti.import('../../src/i18n/locales/en.ts');
const { zh } = await jiti.import('../../src/i18n/locales/zh.ts');

test('graph edit errors produce localized notices and log the original error', t => {
    const log = t.mock.method(console, 'error', () => {});
    const cases = [
        ['FILE_GRAPH_SELF_LINK', 'fileGraphSelfLink', false],
        ['FILE_GRAPH_NOTE_NOT_FOUND', 'fileGraphNoteNotFound', true],
        ['FILE_GRAPH_INVALID_NOTE_TYPE', 'fileGraphInvalidNoteType', false],
        ['FILE_GRAPH_FRONTMATTER_INVALID', 'fileGraphFrontmatterInvalid', true],
        ['CLEAR_IN_PROGRESS', 'clearInProgress', false],
        ['PLUGIN_OPERATION_IN_PROGRESS', 'pluginOperationInProgress', false],
    ];
    try {
        for (const [language, locale] of [['en', en], ['zh', zh]]) {
            setLanguage(language);
            for (const [code, key, detail] of cases) {
                Notice.messages.length = 0;
                const error = new FilePilotError(code, 'detail');
                showFileGraphFeedback({ status: 'failure', error });
                assert.deepEqual(Notice.messages, [
                    detail ? `${locale[key]}\ndetail` : locale[key],
                ]);
                assert.equal(log.mock.calls.at(-1).arguments[1], error);
            }
        }
    } finally {
        setLanguage('en');
        Notice.messages.length = 0;
    }
});

test('graph feedback handles success, no change and unexpected errors', t => {
    t.mock.method(console, 'error', () => {});
    try {
        Notice.messages.length = 0;
        showFileGraphFeedback({ status: 'success', changed: true });
        showFileGraphFeedback({ status: 'success', changed: false });
        showFileGraphFeedback({ status: 'failure', error: new Error('write failed') });
        assert.deepEqual(Notice.messages, [
            en.fileGraphUpdated, en.fileGraphUnchanged, en.fileGraphUpdateFailed,
        ]);
    } finally {
        Notice.messages.length = 0;
    }
});

test('location synchronization feedback reports localized snapshot updates, no change and failures', t => {
    const log = t.mock.method(console, 'error', () => {});
    try {
        for (const [language, locale] of [['en', en], ['zh', zh]]) {
            setLanguage(language);
            Notice.messages.length = 0;
            showLocationGraphSyncFeedback({ status: 'updated' });
            showLocationGraphSyncFeedback({ status: 'unchanged' });
            const error = new FilePilotError('FILE_GRAPH_SNAPSHOT_INVALID');
            showLocationGraphSyncFeedback({ status: 'failure', error });
            assert.deepEqual(Notice.messages, [
                locale.graphDefaultApplied,
                locale.graphDefaultUnchanged,
                locale.graphDefaultSyncFailed + '\n' + locale.graphSnapshotInvalid,
            ]);
            assert.equal(log.mock.calls.at(-1).arguments[1], error);
        }
    } finally {
        setLanguage('en');
        Notice.messages.length = 0;
    }
});

test('partial synchronization shows only a localized summary notice', () => {
    const application = {
        status: 'success',
        resolution: {
            missingNodes: [1, 2],
            conflictingNodes: [{ path: 'A.md', nodeIndices: [3, 4] }],
            skippedRelations: [{ sourceIndex: 1, targetIndex: 2 }],
        },
        updatedNoteCount: 1,
        unchangedNoteCount: 2,
    };
    try {
        for (const [language, expected] of [
            ['en', 'File Location graph partially restored.'],
            ['zh', 'File Location图谱部分恢复'],
        ]) {
            setLanguage(language);
            Notice.messages.length = 0;
            showLocationGraphSyncFeedback({ status: 'partial', application });
            assert.deepEqual(Notice.messages, [expected]);
        }
    } finally {
        setLanguage('en');
        Notice.messages.length = 0;
    }
});

test('synchronization failure warns about incomplete rollback and state recovery and logs full application details', t => {
    const log = t.mock.method(console, 'error', () => {});
    const error = new FilePilotError('FILE_GRAPH_SNAPSHOT_INVALID');
    try {
        for (const [language, locale] of [['en', en], ['zh', zh]]) {
            setLanguage(language);
            for (const [incomplete, recoveryFailed] of [[false, false], [true, false], [false, true], [true, true]]) {
                Notice.messages.length = 0;
                const application = {
                    status: 'failure', stage: 'write', error, failedNotePath: 'A.md',
                    rollbackFailures: incomplete ? [{ path: 'A.md', error: new Error('rollback failed') }] : [],
                    ...(recoveryFailed ? { stateRecoveryError: new Error('state recovery failed') } : {}),
                };
                showLocationGraphSyncFeedback({ status: 'failure', error, application });
                assert.deepEqual(Notice.messages, [[
                    locale.graphDefaultSyncFailed,
                    locale.graphSnapshotInvalid,
                    ...(incomplete ? [locale.graphRollbackIncomplete] : []),
                    ...(recoveryFailed ? [locale.graphStateRecoveryFailed] : []),
                ].join('\n')]);
                assert.strictEqual(log.mock.calls.at(-1).arguments[1], error);
                assert.strictEqual(log.mock.calls.at(-1).arguments[2], application);
            }
        }
    } finally {
        setLanguage('en');
        Notice.messages.length = 0;
    }
});

test('save target errors use existing localized management messages', () => {
    try {
        for (const [language, locale] of [['en', en], ['zh', zh]]) {
            setLanguage(language);
            assert.equal(
                getGraphOperationErrorMessage(new FilePilotError('FILE_GRAPH_ACTIVE_CHANGED')),
                locale.graphActiveNameChanged,
            );
            const name = 'Missing graph';
            assert.equal(
                getGraphOperationErrorMessage(new FilePilotError('FILE_GRAPH_NOT_FOUND', name)),
                locale.graphMissing.replace('{name}', name),
            );
        }
    } finally {
        setLanguage('en');
    }
});
