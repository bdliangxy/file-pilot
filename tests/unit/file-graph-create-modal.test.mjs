import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
import { setLanguage } from '../fakes/obsidian.mjs';

const jiti = createJiti(import.meta.url, {
    alias: { obsidian: fileURLToPath(new URL('../fakes/obsidian-view.mjs', import.meta.url)) },
});
const { FileGraphCreateModal } = await jiti.import('../../src/ui/file-graph-create-modal.ts');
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

function setup(locale = en) {
    const app = { openModals: new Set() };
    const decisions = [];
    const observations = [];
    let resolve;
    const decision = new Promise(r => { resolve = r; });
    const modal = new FileGraphCreateModal(app, result => {
        decisions.push(result);
        observations.push({
            isOpen: modal.isOpen,
            openModalCount: app.openModals.size,
            contentCount: modal.contentEl.children.length,
        });
        resolve(result);
    });
    modal.open();
    const button = text => {
        const result = find(modal.contentEl, el => el.tag === 'button' && el.text === text);
        assert.ok(result);
        return result;
    };
    const mode = find(modal.contentEl, el => el.tag === 'select');
    assert.ok(mode);
    return {
        app, modal, decisions, observations, decision, mode,
        description: modal.contentEl.querySelector('.setting-item-description'),
        confirm: button(locale.graphNew),
        cancel: button(locale.graphCancel),
        choose(value) { mode.value = value; mode.dispatch('change'); },
    };
}

function assertClosed(f, result) {
    assert.deepEqual(f.decisions, [result]);
    assert.deepEqual(f.observations, [{ isOpen: false, openModalCount: 0, contentCount: 0 }]);
    assert.equal(f.modal.isOpen, false);
    assert.equal(f.app.openModals.size, 0);
    assert.equal(f.modal.contentEl.children.length, 0);
}

test('creation dialog opens with empty mode and describes both supported choices', () => {
    setLanguage('en');
    const f = setup();
    assert.equal(f.modal.title, en.graphCreateTitle);
    assert.equal(f.modal.modalEl.classes.has('file-pilot-graph-action-modal'), true);
    assert.equal(f.mode.value, 'empty');
    assert.deepEqual([...f.mode.options], [
        ['empty', en.graphCreateEmpty], ['inherit', en.graphCreateInherit],
    ]);
    assert.equal(f.modal.contentEl.querySelector('.setting-item-name').text, en.graphCreateMode);
    assert.equal(f.description.text, en.graphCreateEmptyDescription);
    assert.equal(find(f.modal.contentEl, el => el.tag === 'p').text, en.graphCreateUnsavedDescription);
    assert.equal(f.confirm.classes.has('mod-cta'), true);
    assert.deepEqual(f.decisions, []);
    f.modal.close();
    assertClosed(f, null);
});

test('changing modes updates the description without resolving or closing the dialog', () => {
    setLanguage('en');
    const f = setup();
    f.choose('inherit');
    assert.equal(f.description.text, en.graphCreateInheritDescription);
    f.choose('empty');
    assert.equal(f.description.text, en.graphCreateEmptyDescription);
    assert.equal(f.modal.isOpen, true);
    assert.deepEqual(f.decisions, []);
    f.modal.close();
    assertClosed(f, null);
});

test('confirming empty creation closes and cleans up before returning empty exactly once', async () => {
    setLanguage('en');
    const f = setup();
    f.confirm.click();
    assert.equal(await f.decision, 'empty');
    f.confirm.click();
    f.modal.close();
    f.modal.onClose();
    assertClosed(f, 'empty');
});

test('confirming inherited creation returns inherit only after the modal has closed', async () => {
    setLanguage('en');
    const f = setup();
    f.choose('inherit');
    f.confirm.click();
    assert.equal(await f.decision, 'inherit');
    f.modal.close();
    f.confirm.click();
    assertClosed(f, 'inherit');
});

test('confirming after switching back to empty returns the latest selection', async () => {
    setLanguage('en');
    const f = setup();
    f.choose('inherit');
    f.choose('empty');
    f.confirm.click();
    assert.equal(await f.decision, 'empty');
    assertClosed(f, 'empty');
});

test('cancel button returns null regardless of the selected mode and ignores stale confirmation', async () => {
    setLanguage('en');
    for (const mode of ['empty', 'inherit']) {
        const f = setup();
        f.choose(mode);
        f.cancel.click();
        assert.equal(await f.decision, null);
        f.confirm.click();
        f.cancel.click();
        f.modal.close();
        assertClosed(f, null);
    }
});

test('native modal close returns null exactly once and cleans content before callback', async () => {
    setLanguage('en');
    const f = setup();
    f.choose('inherit');
    f.modal.close();
    assert.equal(await f.decision, null);
    f.modal.close();
    f.modal.onClose();
    f.confirm.click();
    assertClosed(f, null);
});

test('each new modal instance starts with empty mode independently of the previous selection', async () => {
    setLanguage('en');
    const first = setup();
    first.choose('inherit');
    first.confirm.click();
    assert.equal(await first.decision, 'inherit');
    const second = setup();
    assert.equal(second.mode.value, 'empty');
    assert.equal(second.description.text, en.graphCreateEmptyDescription);
    second.cancel.click();
    assert.equal(await second.decision, null);
    assertClosed(first, 'inherit');
    assertClosed(second, null);
});

test('creation dialog uses Chinese locale labels, descriptions and buttons', async t => {
    setLanguage('zh');
    t.after(() => setLanguage('en'));
    const f = setup(zh);
    assert.equal(f.modal.title, zh.graphCreateTitle);
    assert.equal(f.modal.contentEl.querySelector('.setting-item-name').text, zh.graphCreateMode);
    assert.deepEqual([...f.mode.options], [
        ['empty', zh.graphCreateEmpty], ['inherit', zh.graphCreateInherit],
    ]);
    assert.equal(f.description.text, zh.graphCreateEmptyDescription);
    assert.equal(find(f.modal.contentEl, el => el.tag === 'p').text, zh.graphCreateUnsavedDescription);
    f.choose('inherit');
    assert.equal(f.description.text, zh.graphCreateInheritDescription);
    f.confirm.click();
    assert.equal(await f.decision, 'inherit');
    assertClosed(f, 'inherit');
});
