import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createJiti } from 'jiti';
import { setLanguage } from '../fakes/obsidian.mjs';

const jiti = createJiti(import.meta.url, {
    alias: { obsidian: fileURLToPath(new URL('../fakes/obsidian-view.mjs', import.meta.url)) },
});
const { FileGraphTransitionModal } = await jiti.import('../../src/ui/file-graph-transition-modal.ts');
const { FilePilotError } = await jiti.import('../../src/error.ts');
const { PluginStateService } = await jiti.import('../../src/data/plugin-state-service.ts');
const { en } = await jiti.import('../../src/i18n/locales/en.ts');
const { zh } = await jiti.import('../../src/i18n/locales/zh.ts');
const { makePluginData } = await import('../factories/plugin-data.mjs');

function find(element, predicate) {
    if (predicate(element)) return element;
    for (const child of element.children) {
        const result = find(child, predicate);
        if (result) return result;
    }
    return null;
}

const customContext = {
    kind: 'switch', activeName: 'Project A',
    allowedActions: ['overwrite', 'save-as', 'discard', 'cancel'],
};

function setup(context = customContext, validate = async () => {}, locale = en) {
    const app = { openModals: new Set() };
    const decisions = [];
    const observations = [];
    let resolve;
    const decision = new Promise(r => { resolve = r; });
    const modal = new FileGraphTransitionModal(app, context, validate, result => {
        decisions.push(result);
        observations.push({
            isOpen: modal.isOpen,
            openModalCount: app.openModals.size,
            contentCount: modal.contentEl.children.length,
        });
        resolve(result);
    });
    modal.open();
    const button = text => find(modal.contentEl, el => el.tag === 'button' && el.text === text);
    const mode = find(modal.contentEl, el => el.tag === 'select');
    const input = find(modal.contentEl, el => el.tag === 'input');
    return {
        app, modal, decision, decisions, observations, mode, input,
        fields: find(modal.contentEl, el => el.tag === 'fieldset'),
        description: find(modal.contentEl, el => el.tag === 'p' && el.text === locale.graphTransitionDescription),
        source: find(modal.contentEl, el => el.tag === 'p'),
        hint: find(modal.contentEl, el => el.tag === 'p' &&
            [locale.graphTransitionDiscardWarning, locale.graphTransitionInheritHint].includes(el.text)),
        feedback: modal.contentEl.querySelector('.file-pilot-graph-action-feedback'),
        confirm: button(locale.graphTransitionContinue),
        cancel: button(locale.graphCancel),
        choose(value) { mode.value = value; mode.dispatch('change'); },
        name(value) { input.value = value; input.dispatch('input'); },
    };
}

function assertClosed(f, result) {
    assert.deepEqual(f.decisions, [result]);
    assert.deepEqual(f.observations, [{ isOpen: false, openModalCount: 0, contentCount: 0 }]);
    assert.equal(f.modal.isOpen, false);
    assert.equal(f.app.openModals.size, 0);
    assert.equal(f.modal.contentEl.children.length, 0);
}

test('all nine transition scenarios render only the supplied actions in order and use the first non-cancel action', () => {
    setLanguage('en');
    const cases = [
        ['switch', 'Project A', ['overwrite', 'save-as', 'discard', 'cancel']],
        ['switch', 'File Location', ['save-as', 'discard', 'cancel']],
        ['switch', null, ['save-as', 'discard', 'cancel']],
        ['create-empty', 'Project A', ['overwrite', 'save-as', 'discard', 'cancel']],
        ['create-empty', 'File Location', ['save-as', 'discard', 'cancel']],
        ['create-empty', null, ['save-as', 'discard', 'cancel']],
        ['create-inherit', 'Project A', ['overwrite', 'discard', 'cancel']],
        ['create-inherit', 'File Location', ['discard', 'cancel']],
        ['create-inherit', null, ['discard', 'cancel']],
    ];
    for (const [kind, activeName, allowedActions] of cases) {
        const f = setup({ kind, activeName, allowedActions });
        const expected = allowedActions.filter(action => action !== 'cancel');
        const inherited = kind === 'create-inherit';
        const labels = {
            overwrite: en.graphOverwrite.replace('{name}', activeName ?? ''),
            'save-as': en.graphSaveAs,
            discard: inherited ? en.graphTransitionInheritDirect :
                kind === 'switch' ? en.graphTransitionDiscardSwitch : en.graphTransitionDiscardEmpty,
        };
        assert.equal(f.modal.title, en.graphSyncUnsavedTitle);
        assert.equal(f.modal.modalEl.classes.has('file-pilot-graph-action-modal'), true);
        assert.deepEqual([...f.mode.options], expected.map(action => [action, labels[action]]));
        assert.equal(f.mode.value, expected[0]);
        assert.equal(Boolean(f.input), expected.includes('save-as'));
        if (f.input) assert.equal(f.input.parent.parent.hidden, expected[0] !== 'save-as');
        assert.equal(f.source.text, activeName === null ? en.graphUnsaved :
            en.graphCurrentGraph.replace('{name}', activeName));
        assert.equal(f.description.text, en.graphTransitionDescription);
        assert.equal(f.hint.hidden, expected[0] !== 'discard');
        assert.equal(f.hint.text, inherited ? en.graphTransitionInheritHint : en.graphTransitionDiscardWarning);
        assert.equal(f.hint.classes.has('file-pilot-graph-sync-discard-warning'), !inherited);
        assert.equal(f.confirm.classes.has('mod-cta'), true);
        assert.deepEqual(f.decisions, []);
        f.cancel.click();
        assertClosed(f, { action: 'cancel' });
    }
});

test('dialog respects supplied action order and subset rather than deriving permissions from graph name', async () => {
    setLanguage('en');
    const f = setup({
        kind: 'switch', activeName: 'Project A',
        allowedActions: ['cancel', 'discard', 'save-as'],
    });
    assert.deepEqual([...f.mode.options.keys()], ['discard', 'save-as']);
    assert.equal(f.mode.value, 'discard');
    assert.equal(f.input.parent.parent.hidden, true);
    f.confirm.click();
    assert.deepEqual(await f.decision, { action: 'discard' });
    assertClosed(f, { action: 'discard' });
});

test('overwrite returns immediately without name validation and settles once after cleanup', async () => {
    setLanguage('en');
    const f = setup(customContext, async () => assert.fail('Overwrite must not validate a new name'));
    f.confirm.click();
    assert.deepEqual(await f.decision, { action: 'overwrite' });
    f.confirm.click();
    f.modal.close();
    f.modal.onClose();
    assertClosed(f, { action: 'overwrite' });
});

test('save-as displays the name field, trims the name and returns only after successful validation', async () => {
    setLanguage('en');
    const validated = [];
    const f = setup(customContext, async name => { validated.push(name); });
    f.choose('save-as');
    assert.equal(f.input.parent.parent.hidden, false);
    assert.equal(f.hint.hidden, true);
    f.name('  New graph  ');
    f.confirm.click();
    assert.deepEqual(await f.decision, { action: 'save-as', name: 'New graph' });
    assert.deepEqual(validated, ['New graph']);
    assertClosed(f, { action: 'save-as', name: 'New graph' });
});

test('invalid, duplicate and reserved names display localized errors and allow retry', async () => {
    setLanguage('en');
    const codes = new Map([
        ['', 'FILE_GRAPH_NAME_INVALID'],
        ['Existing', 'FILE_GRAPH_NAME_EXISTS'],
        ['File Location', 'FILE_GRAPH_DEFAULT_PROTECTED'],
    ]);
    const f = setup(customContext, async name => {
        if (codes.has(name)) throw new FilePilotError(codes.get(name));
    });
    f.choose('save-as');
    for (const [name, message] of [
        ['   ', en.graphNameInvalid],
        ['Existing', en.graphNameExists],
        ['File Location', en.graphDefaultProtected],
    ]) {
        f.name(name);
        f.confirm.click();
        await nextTurn();
        assert.equal(f.feedback.text, message);
        assert.equal(f.feedback.classes.has('is-error'), true);
        assert.equal(f.fields.disabled, false);
        assert.equal(f.confirm.disabled, false);
        assert.equal(f.modal.isOpen, true);
        assert.deepEqual(f.decisions, []);
    }
    f.name('Available');
    f.confirm.click();
    assert.deepEqual(await f.decision, { action: 'save-as', name: 'Available' });
    assertClosed(f, { action: 'save-as', name: 'Available' });
});

test('changing action clears validation errors and updates field and warning visibility', async () => {
    setLanguage('en');
    const f = setup(customContext, async () => { throw new FilePilotError('FILE_GRAPH_NAME_EXISTS'); });
    f.choose('save-as');
    f.name('Existing');
    f.confirm.click();
    await nextTurn();
    assert.equal(f.feedback.classes.has('is-error'), true);
    f.choose('discard');
    assert.equal(f.input.parent.parent.hidden, true);
    assert.equal(f.hint.hidden, false);
    assert.equal(f.feedback.classes.has('is-error'), false);
    assert.equal(f.feedback.text, '');
    f.choose('overwrite');
    assert.equal(f.hint.hidden, true);
    f.choose('save-as');
    assert.equal(f.input.parent.parent.hidden, false);
    assert.equal(f.input.value, 'Existing');
    assert.deepEqual(f.decisions, []);
    f.cancel.click();
    assertClosed(f, { action: 'cancel' });
});

test('discard in each transition kind bypasses validation and inherited creation uses a non-warning hint', async () => {
    setLanguage('en');
    for (const kind of ['switch', 'create-empty', 'create-inherit']) {
        const f = setup({
            kind, activeName: 'Project A',
            allowedActions: ['overwrite', 'discard', 'cancel'],
        }, async () => assert.fail('Discard must not validate a new name'));
        f.choose('discard');
        assert.equal(f.hint.hidden, false);
        assert.equal(f.hint.classes.has('file-pilot-graph-sync-discard-warning'), kind !== 'create-inherit');
        assert.equal(f.hint.text, kind === 'create-inherit' ? en.graphTransitionInheritHint : en.graphTransitionDiscardWarning);
        f.confirm.click();
        assert.deepEqual(await f.decision, { action: 'discard' });
        assertClosed(f, { action: 'discard' });
    }
});

test('cancel button and native close return cancel once and ignore stale confirmation', async () => {
    setLanguage('en');
    for (const close of [f => f.cancel.click(), f => f.modal.close()]) {
        const f = setup(customContext, async () => assert.fail('Cancellation must not validate'));
        f.choose('save-as');
        close(f);
        assert.deepEqual(await f.decision, { action: 'cancel' });
        f.confirm.click();
        f.cancel.click();
        f.modal.close();
        assertClosed(f, { action: 'cancel' });
    }
});

test('pending name validation disables input fields and continue, prevents duplicate submissions and keeps cancel available', async () => {
    setLanguage('en');
    let complete;
    const pending = new Promise(resolve => { complete = resolve; });
    const validated = [];
    const f = setup(customContext, name => {
        validated.push(name);
        return pending;
    });
    f.choose('save-as');
    f.name('Pending');
    f.confirm.click();
    f.confirm.click();
    assert.deepEqual(validated, ['Pending']);
    assert.equal(f.fields.disabled, true);
    assert.equal(f.confirm.disabled, true);
    assert.notEqual(f.cancel.disabled, true);
    assert.equal(f.feedback.text, en.graphProcessing);
    assert.equal(f.feedback.attributes['aria-live'], 'polite');
    assert.equal(f.modal.isOpen, true);
    assert.deepEqual(f.decisions, []);
    complete();
    assert.deepEqual(await f.decision, { action: 'save-as', name: 'Pending' });
    assertClosed(f, { action: 'save-as', name: 'Pending' });
});

test('cancelling pending validation ignores late success or failure and releases the caller-owned operation lock', async () => {
    setLanguage('en');
    for (const kind of ['switch', 'create-empty']) {
        for (const fail of [false, true]) {
            let complete;
            const pending = new Promise((resolve, reject) => {
                complete = () => fail ? reject(new Error('late failure')) : resolve();
            });
            const state = new PluginStateService({
                loadData: async () => makePluginData(),
                saveData: async () => assert.fail('Decision collection must not persist data'),
            });
            await state.load();
            const operation = kind === 'switch' ? 'switch' : 'create';
            let f;
            const running = state.runExclusive(operation, async () => {
                f = setup({ ...customContext, kind }, () => pending);
                return f.decision;
            });
            assert.equal(state.activeOperation, operation);
            f.choose('save-as');
            f.name('Pending');
            f.confirm.click();
            assert.equal(f.confirm.disabled, true);
            await assert.rejects(state.runExclusive('save', async () => assert.fail('Conflicting operation')), {
                code: 'PLUGIN_OPERATION_IN_PROGRESS',
            });
            if (fail) f.modal.close();
            else f.cancel.click();
            assert.deepEqual(await running, { action: 'cancel' });
            assert.equal(state.activeOperation, null);
            assertClosed(f, { action: 'cancel' });
            complete();
            await nextTurn();
            assertClosed(f, { action: 'cancel' });
            assert.equal(f.feedback.text, en.graphProcessing);
            assert.equal(f.feedback.classes.has('is-error'), false);
            assert.equal(state.activeOperation, null);
        }
    }
});

test('Chinese locale renders transition labels, warnings, hints and buttons', async t => {
    setLanguage('zh');
    t.after(() => setLanguage('en'));
    for (const [kind, discardLabel] of [
        ['switch', zh.graphTransitionDiscardSwitch],
        ['create-empty', zh.graphTransitionDiscardEmpty],
        ['create-inherit', zh.graphTransitionInheritDirect],
    ]) {
        const allowedActions = kind === 'create-inherit'
            ? ['overwrite', 'discard', 'cancel']
            : customContext.allowedActions;
        const f = setup({ ...customContext, kind, allowedActions }, undefined, zh);
        assert.equal(f.modal.title, zh.graphSyncUnsavedTitle);
        assert.equal(f.mode.options.get('overwrite'), zh.graphOverwrite.replace('{name}', 'Project A'));
        assert.equal(f.mode.options.get('discard'), discardLabel);
        if (kind !== 'create-inherit') assert.equal(f.mode.options.get('save-as'), zh.graphSaveAs);
        assert.equal(f.description.text, zh.graphTransitionDescription);
        assert.equal(f.source.text, zh.graphCurrentGraph.replace('{name}', 'Project A'));
        f.choose('discard');
        assert.equal(f.hint.text, kind === 'create-inherit' ? zh.graphTransitionInheritHint : zh.graphTransitionDiscardWarning);
        f.confirm.click();
        assert.deepEqual(await f.decision, { action: 'discard' });
        assertClosed(f, { action: 'discard' });
    }
});
