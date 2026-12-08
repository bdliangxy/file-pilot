import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { createJiti } from 'jiti';
import { JSDOM } from 'jsdom';
import { setLanguage } from '../fakes/obsidian.mjs';

const jiti = createJiti(import.meta.url, {
    alias: { obsidian: fileURLToPath(new URL('../fakes/obsidian-view.mjs', import.meta.url)) },
});
const { FileGraphProgressModal } = await jiti.import('../../src/ui/file-graph-progress-modal.ts');
const { en } = await jiti.import('../../src/i18n/locales/en.ts');
const { zh } = await jiti.import('../../src/i18n/locales/zh.ts');

// Use native DOM progress properties while retaining the shared fake modal lifecycle.
function setup(t, operation = 'switch', open = true) {
    const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>');
    t.after(() => dom.window.close());
    const { document, HTMLElement } = dom.window;
    HTMLElement.prototype.createEl = function (tag, options = {}) {
        const el = document.createElement(tag);
        if (options.cls) el.className = options.cls;
        if (options.text !== undefined) el.textContent = options.text;
        for (const [key, value] of Object.entries(options.attr ?? {})) el.setAttribute(key, value);
        this.appendChild(el);
        return el;
    };
    HTMLElement.prototype.createDiv = function (options) { return this.createEl('div', options); };
    HTMLElement.prototype.setText = function (text) { this.textContent = text; };
    HTMLElement.prototype.empty = function () { this.replaceChildren(); };
    HTMLElement.prototype.addClass = function (name) { this.classList.add(name); };
    const app = { openModals: new Set() };
    const modal = new FileGraphProgressModal(app, operation);
    // The existing fake owns open/close state; its content is a real DOM element for rendering tests.
    modal.contentEl = document.createElement('div');
    document.body.appendChild(modal.contentEl);
    if (open) modal.open();
    const get = name => modal.contentEl.querySelector('.file-pilot-graph-progress-' + name);
    return { app, modal, dom, get };
}

function assertIndeterminate(f, stage, locale = en) {
    assert.equal(f.get('stage').textContent, stage);
    assert.equal(f.get('bar').hidden, false);
    assert.equal(f.get('bar').hasAttribute('value'), false);
    assert.equal(f.get('bar').position, -1);
    assert.equal(f.get('bar').getAttribute('aria-label'), stage);
    assert.equal(f.get('count').textContent, locale.graphProcessing);
}

const countedStages = [
    ['plan', 'graphProgressPlan', 'graphProgressPlanCount'],
    ['write', 'graphProgressWrite', 'graphProgressWriteCount'],
    ['rollback', 'graphProgressRollback', 'graphProgressRollbackCount'],
];

function countText(locale, key, completed, total) {
    return locale[key].replace('{completed}', String(completed)).replace('{total}', String(total));
}

test('switch and create modals initially show localized preparation and no action controls', t => {
    setLanguage('en');
    for (const [operation, title] of [['switch', en.graphProgressSwitchTitle], ['create', en.graphProgressCreateTitle]]) {
        const f = setup(t, operation);
        assert.equal(f.modal.title, title);
        assert.equal(f.modal.modalEl.classes.has('file-pilot-graph-progress-modal'), true);
        assertIndeterminate(f, en.graphProgressPreparing);
        assert.equal(f.get('stage').getAttribute('aria-live'), 'polite');
        assert.equal(f.get('warning').textContent, en.graphProgressWarning);
        assert.equal(f.modal.contentEl.querySelectorAll('button, input, select').length, 0);
        f.modal.finish();
    }
});

test('all counted stages display native progress bounds and localized counts without rebuilding elements', t => {
    setLanguage('en');
    const f = setup(t);
    const elements = ['stage', 'bar', 'count'].map(f.get);
    for (const [stage, labelKey, countKey] of countedStages) {
        for (const completed of [0, 3, 10]) {
            f.modal.updateProgress({ stage, completed, total: 10 });
            assert.equal(f.get('stage').textContent, en[labelKey]);
            assert.equal(f.get('bar').hidden, false);
            assert.equal(f.get('bar').max, 10);
            assert.equal(f.get('bar').value, completed);
            assert.equal(f.get('bar').position, completed / 10);
            assert.equal(f.get('bar').getAttribute('aria-label'), en[labelKey]);
            assert.equal(f.get('count').textContent, countText(en, countKey, completed, 10));
            assert.deepEqual(['stage', 'bar', 'count'].map(f.get), elements);
            assert.equal(f.modal.isOpen, true);
        }
    }
    f.modal.finish();
});

test('all uncounted stages remove a previous determinate value and restore indeterminate progress', t => {
    setLanguage('en');
    const f = setup(t);
    for (const [stage, label] of [
        ['resolve', en.graphProgressResolve],
        ['commit-state', en.graphProgressCommitState],
        ['recover-state', en.graphProgressRecoverState],
    ]) {
        f.modal.updateProgress({ stage: 'write', completed: 5, total: 5 });
        f.modal.updateProgress({ stage });
        assertIndeterminate(f, label);
    }
    f.modal.finish();
});

test('zero work hides the progress bar and later counted or uncounted stages restore it', t => {
    setLanguage('en');
    const f = setup(t);
    for (const [stage, labelKey] of countedStages) {
        f.modal.updateProgress({ stage, completed: 1, total: 1 });
        f.modal.updateProgress({ stage, completed: 0, total: 0 });
        assert.equal(f.get('stage').textContent, en[labelKey]);
        assert.equal(f.get('bar').hidden, true);
        assert.equal(f.get('bar').hasAttribute('value'), false);
        assert.equal(f.get('count').textContent, en.graphProgressNoWork);
        f.modal.updateProgress({ stage, completed: 1, total: 4 });
        assert.equal(f.get('bar').hidden, false);
        assert.equal(f.get('bar').position, 0.25);
        f.modal.updateProgress({ stage, completed: 0, total: 0 });
        f.modal.updateProgress({ stage: 'commit-state' });
        assertIndeterminate(f, en.graphProgressCommitState);
    }
    f.modal.finish();
});

test('same-stage count updates do not rewrite the live stage text', t => {
    setLanguage('en');
    const f = setup(t);
    f.modal.updateProgress({ stage: 'write', completed: 1, total: 3 });
    const stage = f.get('stage');
    const text = stage.firstChild;
    f.modal.updateProgress({ stage: 'write', completed: 2, total: 3 });
    assert.strictEqual(stage.firstChild, text);
    assert.equal(f.get('count').textContent, countText(en, 'graphProgressWriteCount', 2, 3));
    f.modal.updateProgress({ stage: 'rollback', completed: 0, total: 2 });
    assert.notStrictEqual(stage.firstChild, text);
    f.modal.finish();
});

test('full write progress does not finish the modal and rollback counts restoration attempts', t => {
    setLanguage('en');
    const f = setup(t);
    f.modal.updateProgress({ stage: 'write', completed: 5, total: 5 });
    assert.equal(f.modal.isOpen, true);
    f.modal.updateProgress({ stage: 'commit-state' });
    f.modal.updateProgress({ stage: 'rollback', completed: 2, total: 5 });
    assert.equal(f.get('bar').position, 0.4);
    assert.equal(f.get('count').textContent, countText(en, 'graphProgressRollbackCount', 2, 5));
    f.modal.updateProgress({ stage: 'rollback', completed: 5, total: 5 });
    f.modal.updateProgress({ stage: 'recover-state' });
    assertIndeterminate(f, en.graphProgressRecoverState);
    assert.equal(f.modal.isOpen, true);
    f.modal.finish();
    assert.equal(f.modal.isOpen, false);
});

test('ordinary close and history back are ignored in preparation, writing and recovery', t => {
    setLanguage('en');
    const f = setup(t);
    for (const event of [null, { stage: 'write', completed: 1, total: 3 }, { stage: 'recover-state' }]) {
        if (event) f.modal.updateProgress(event);
        f.modal.close();
        f.modal.onHistoryBack();
        assert.equal(f.modal.isOpen, true);
        assert.equal(f.app.openModals.has(f.modal), true);
        assert.ok(f.get('bar'));
    }
    f.modal.finish();
    assert.equal(f.app.openModals.size, 0);
});

test('finish is idempotent, clears elements and ignores late progress and reopening', t => {
    setLanguage('en');
    const f = setup(t);
    f.modal.updateProgress({ stage: 'plan', completed: 2, total: 4 });
    const bar = f.get('bar');
    const count = f.get('count');
    f.modal.finish();
    f.modal.finish();
    assert.equal(f.modal.isOpen, false);
    assert.equal(f.app.openModals.size, 0);
    assert.equal(f.modal.contentEl.childElementCount, 0);
    f.modal.updateProgress({ stage: 'write', completed: 5, total: 5 });
    assert.equal(bar.value, 2);
    assert.equal(count.textContent, countText(en, 'graphProgressPlanCount', 2, 4));
    f.modal.open();
    assert.equal(f.modal.isOpen, false);
    assert.equal(f.modal.contentEl.childElementCount, 0);
});

test('progress before opening is ignored and finishing before opening prevents later use', t => {
    setLanguage('en');
    const f = setup(t, 'create', false);
    f.modal.updateProgress({ stage: 'write', completed: 5, total: 5 });
    assert.equal(f.modal.contentEl.childElementCount, 0);
    f.modal.open();
    assertIndeterminate(f, en.graphProgressPreparing);
    f.modal.finish();
    const other = setup(t, 'switch', false);
    other.modal.finish();
    other.modal.open();
    assert.equal(other.modal.isOpen, false);
    assert.equal(other.app.openModals.size, 0);
});

test('Chinese locale renders both titles and all progress stages and counts', t => {
    setLanguage('zh');
    t.after(() => setLanguage('en'));
    const f = setup(t, 'create');
    assert.equal(f.modal.title, zh.graphProgressCreateTitle);
    assertIndeterminate(f, zh.graphProgressPreparing, zh);
    assert.equal(f.get('warning').textContent, zh.graphProgressWarning);
    for (const [stage, labelKey, countKey] of countedStages) {
        f.modal.updateProgress({ stage, completed: 2, total: 7 });
        assert.equal(f.get('stage').textContent, zh[labelKey]);
        assert.equal(f.get('count').textContent, countText(zh, countKey, 2, 7));
    }
    for (const [stage, key] of [
        ['resolve', 'graphProgressResolve'],
        ['commit-state', 'graphProgressCommitState'],
        ['recover-state', 'graphProgressRecoverState'],
    ]) {
        f.modal.updateProgress({ stage });
        assertIndeterminate(f, zh[key], zh);
    }
    f.modal.updateProgress({ stage: 'plan', completed: 0, total: 0 });
    assert.equal(f.get('count').textContent, zh.graphProgressNoWork);
    f.modal.finish();
    const other = setup(t);
    assert.equal(other.modal.title, zh.graphProgressSwitchTitle);
    other.modal.finish();
});

test('progress CSS hides only the progress modal close button and hides zero-work bars', t => {
    const css = readFileSync(new URL('../../styles.css', import.meta.url), 'utf8');
    const progressCss = css.slice(css.indexOf('/* File graph progress modal */'));
    const dom = new JSDOM(`<!doctype html><html><head><style>${progressCss}</style></head><body>
        <div class="file-pilot-graph-progress-modal">
            <button class="modal-close-button"></button>
            <progress class="file-pilot-graph-progress-bar" hidden></progress>
        </div>
        <div class="modal"><button class="modal-close-button"></button></div>
        </body></html>`);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const [progressClose, ordinaryClose] = document.querySelectorAll('.modal-close-button');
    assert.equal(dom.window.getComputedStyle(progressClose).display, 'none');
    assert.notEqual(dom.window.getComputedStyle(ordinaryClose).display, 'none');
    assert.equal(dom.window.getComputedStyle(document.querySelector('progress')).display, 'none');
});
