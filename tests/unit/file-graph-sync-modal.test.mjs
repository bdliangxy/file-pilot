import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createJiti } from 'jiti';
import { makePluginData } from '../factories/plugin-data.mjs';

const jiti = createJiti(import.meta.url, {
    alias: { obsidian: fileURLToPath(new URL('../fakes/obsidian-view.mjs', import.meta.url)) },
});
const { FileGraphSyncModal } = await jiti.import('../../src/ui/file-graph-sync-modal.ts');
const { PluginStateService } = await jiti.import('../../src/data/plugin-state-service.ts');
const { FilePilotError } = await jiti.import('../../src/error.ts');
const { en } = await jiti.import('../../src/i18n/locales/en.ts');
const { zh } = await jiti.import('../../src/i18n/locales/zh.ts');

function find(element, predicate) {
    if (predicate(element)) return element;
    for (const child of element.children) {
        const result = find(child, predicate);
        if (result) return result;
    }
    return null;
}

function setup(validate = async () => {}, name = 'File Location') {
    const app = { openModals: new Set() };
    const decisions = [];
    let resolve;
    const decision = new Promise(r => { resolve = r; });
    const modal = new FileGraphSyncModal(app, name, validate, result => {
        decisions.push(result);
        resolve(result);
    });
    modal.open();
    const button = text => {
        const result = find(modal.contentEl, el => el.tag === 'button' && el.text === text);
        assert.ok(result);
        return result;
    };
    const input = find(modal.contentEl, el => el.tag === 'input');
    const mode = find(modal.contentEl, el => el.tag === 'select');
    return {
        app, modal, decisions, decision, input, mode,
        confirm: button(en.graphSyncContinue),
        cancel: button(en.graphCancel),
        feedback: modal.contentEl.querySelector('.file-pilot-graph-action-feedback'),
        warning: modal.contentEl.querySelector('.file-pilot-graph-sync-discard-warning'),
        fields: find(modal.contentEl, el => el.tag === 'fieldset'),
        name(value) { input.value = value; input.dispatch('input'); },
        choose(value) { mode.value = value; mode.dispatch('change'); },
    };
}

test('sync decision defaults to save-as and returns a trimmed validated name once', async () => {
    const validated = [];
    const f = setup(async name => { validated.push(name); });
    assert.equal(f.modal.title, en.graphSyncUnsavedTitle);
    assert.equal(f.mode.value, 'save-as');
    assert.equal(f.warning.hidden, true);
    f.name('  My graph  ');
    f.confirm.click();
    f.confirm.click();
    assert.deepEqual(await f.decision, { action: 'save-as', name: 'My graph' });
    assert.deepEqual(validated, ['My graph']);
    assert.equal(f.app.openModals.size, 0);
    f.modal.close();
    assert.deepEqual(f.decisions, [{ action: 'save-as', name: 'My graph' }]);
});

test('discard hides the name field, shows warning and bypasses validation', async () => {
    const f = setup(async () => assert.fail('Discard does not validate names'));
    f.choose('discard');
    assert.equal(f.input.parent.parent.hidden, true);
    assert.equal(f.warning.hidden, false);
    f.choose('save-as');
    assert.equal(f.input.parent.parent.hidden, false);
    assert.equal(f.warning.hidden, true);
    f.choose('discard');
    f.confirm.click();
    assert.deepEqual(await f.decision, { action: 'discard' });
    assert.equal(f.modal.isOpen, false);
});

test('cancel button and native modal close each return cancel exactly once', async () => {
    for (const close of [f => f.cancel.click(), f => f.modal.close()]) {
        const f = setup(async () => assert.fail('Cancelled dialog must not validate'));
        close(f);
        assert.deepEqual(await f.decision, { action: 'cancel' });
        f.modal.close();
        f.confirm.click();
        assert.deepEqual(f.decisions, [{ action: 'cancel' }]);
        assert.equal(f.app.openModals.size, 0);
    }
});

test('invalid, duplicate and protected names keep the dialog open and permit retry', async () => {
    const codes = new Map([
        ['', 'FILE_GRAPH_NAME_INVALID'],
        ['Existing', 'FILE_GRAPH_NAME_EXISTS'],
        ['file location', 'FILE_GRAPH_DEFAULT_PROTECTED'],
    ]);
    const f = setup(async name => {
        if (codes.has(name)) throw new FilePilotError(codes.get(name));
    });
    for (const [name, message] of [
        ['', en.graphNameInvalid],
        ['Existing', en.graphNameExists],
        ['file location', en.graphDefaultProtected],
    ]) {
        f.name(name);
        f.confirm.click();
        await nextTurn();
        assert.equal(f.feedback.text, message);
        assert.equal(f.feedback.classes.has('is-error'), true);
        assert.equal(f.fields.disabled, false);
        assert.equal(f.modal.isOpen, true);
        assert.deepEqual(f.decisions, []);
    }
    f.name('New');
    f.confirm.click();
    assert.deepEqual(await f.decision, { action: 'save-as', name: 'New' });
});

test('cancel during pending validation releases sync lock and ignores late success or failure', async () => {
    for (const fail of [false, true]) {
        let complete;
        let validationCalls = 0;
        const pending = new Promise((resolve, reject) => {
            complete = () => fail ? reject(new Error('late failure')) : resolve();
        });
        const state = new PluginStateService({
            loadData: async () => makePluginData(),
            saveData: async () => assert.fail('Decision collection must not persist data'),
        });
        await state.load();
        let f;
        const running = state.runExclusive('sync', async () => {
            f = setup(() => {
                validationCalls++;
                return pending;
            });
            return f.decision;
        });
        assert.equal(state.activeOperation, 'sync');
        f.name('Pending');
        f.confirm.click();
        f.confirm.click();
        assert.equal(validationCalls, 1);
        assert.equal(f.fields.disabled, true);
        await assert.rejects(state.runExclusive('save', async () => assert.fail('Conflicting save')), {
            code: 'PLUGIN_OPERATION_IN_PROGRESS',
        });
        f.cancel.click();
        assert.deepEqual(await running, { action: 'cancel' });
        assert.equal(state.activeOperation, null);
        complete();
        await nextTurn();
        assert.deepEqual(f.decisions, [{ action: 'cancel' }]);
        assert.equal(f.modal.isOpen, false);
    }
});

test('initialization uses its own description and locale templates interpolate scan button names', () => {
    const f = setup(undefined, null);
    assert.equal(find(f.modal.contentEl, el => el.tag === 'p').text, en.graphSyncInitialDescription);
    f.modal.close();
    for (const locale of [en, zh]) {
        assert.ok(locale.graphSyncUnsavedDescription.includes(locale.sync));
        assert.ok(!locale.graphSyncUnsavedDescription.includes('${syncButtonName}'));
    }
});
