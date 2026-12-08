import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createJiti } from 'jiti';
import { JSDOM } from 'jsdom';
import { Component, Modal, Notice } from '../fakes/obsidian-plugin.mjs';
import { setLanguage } from '../fakes/obsidian.mjs';
import { makePluginData } from '../factories/plugin-data.mjs';
import { createFakeDataAdapter } from '../fakes/index.mjs';

const jiti = createJiti(import.meta.url, {
    alias: { obsidian: fileURLToPath(new URL('../fakes/obsidian-plugin.mjs', import.meta.url)) },
});
const { FileGraphStatusBars } = await jiti.import('../../src/ui/file-graph-status-bar.ts');
const { FileGraphProgressModal } = await jiti.import('../../src/ui/file-graph-progress-modal.ts');
const { FileGraphResultPanel } = await jiti.import('../../src/ui/file-graph-result-panel.ts');
const { PluginStateService } = await jiti.import('../../src/data/plugin-state-service.ts');
const { en } = await jiti.import('../../src/i18n/locales/en.ts');

const overlay = '.file-pilot-graph-interaction-overlay';
const panelSelector = '.file-pilot-graph-result-panel';
const context = {
    kind: 'switch', activeName: 'Source',
    allowedActions: ['overwrite', 'save-as', 'discard', 'cancel'],
};
const snapshot = { version: 1, nodes: [], relations: {} };
function resolution() {
    return {
        resolvedNodes: new Map(), missingNodes: [], conflictingNodes: [], extraNotePaths: [],
        restorableRelations: [], skippedRelations: [], snapshotNodeCount: 0,
        vaultNoteCount: 0, scopeNoteCount: 0, totalRelationCount: 0,
    };
}
function success(targetName = 'Target') {
    return {
        status: 'success', sourceName: 'Source', targetName, snapshot,
        finalState: { activeGraphName: targetName, graphDirty: false },
        application: { status: 'success', resolution: resolution(), updatedNoteCount: 0, unchangedNoteCount: 0 },
    };
}
function cancelled(targetName = 'Target') {
    return { status: 'cancelled', sourceName: 'Source', targetName, finalState: { activeGraphName: 'Source', graphDirty: true } };
}
function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}
async function until(predicate, message = 'Expected UI state did not appear') {
    const deadline = Date.now() + 2000;
    while (!predicate()) {
        assert.ok(Date.now() < deadline, message);
        await nextTurn();
    }
}

function descendants(el, predicate) {
    return el.children.flatMap(child => [
        ...(predicate(child) ? [child] : []), ...descendants(child, predicate),
    ]);
}
function control(modal, tag, text) {
    const el = descendants(modal.contentEl, child => child.tag === tag &&
        (text === undefined || child.text === text))[0];
    assert.ok(el, 'Missing modal control: ' + tag + ' ' + (text ?? ''));
    return el;
}
function choose(modal, value) {
    const select = control(modal, 'select');
    select.value = value;
    select.dispatch('change');
}
function click(modal, text) { control(modal, 'button', text).click(); }
function input(modal, value) {
    const el = control(modal, 'input');
    el.value = value;
    el.dispatch('input');
}

async function setup(t, { switchGraph, createGraph, validate, names = ['Source', 'Target'], graphLeaves = false } = {}) {
    setLanguage('en');
    Notice.messages.length = 0;
    const logs = t.mock.method(console, 'error', () => {});
    const doms = [];
    const leaves = [];
    const listeners = new Map();
    const opens = [];
    const calls = [];
    const state = new PluginStateService(createFakeDataAdapter(makePluginData({ activeGraphName: 'Source', graphDirty: true })));
    await state.load();
    const lock = t.mock.method(state, 'runExclusive');
    function makeWindow(type = 'markdown') {
        const dom = new JSDOM('<!doctype html><html><head><style>.test-graph-container { position: relative; }</style></head><body><textarea></textarea></body></html>');
        doms.push(dom);
        const win = dom.window;
        const doc = win.document;
        const proto = win.HTMLElement.prototype;
        proto.createEl = function (tag, options = {}) {
            const el = doc.createElement(tag);
            if (options.cls) el.className = options.cls;
            if (options.text !== undefined) el.textContent = options.text;
            for (const [key, value] of Object.entries(options.attr ?? {})) el.setAttribute(key, value);
            this.appendChild(el);
            return el;
        };
        proto.createDiv = function (options) { return this.createEl('div', options); };
        proto.createSpan = function (options) { return this.createEl('span', options); };
        proto.addClass = function (name) { this.classList.add(name); };
        proto.removeClass = function (name) { this.classList.remove(name); };
        proto.setText = function (text) { this.textContent = text; };
        proto.empty = function () { this.replaceChildren(); };
        const container = doc.body.createDiv();
        container.addClass('test-graph-container');
        const leaf = { view: { containerEl: container }, getViewState: () => ({ type }) };
        leaves.push(leaf);
        return { win, doc, leaf, editor: doc.querySelector('textarea') };
    }
    const main = makeWindow(graphLeaves ? 'graph' : 'markdown');
    const popout = makeWindow(graphLeaves ? 'graph' : 'markdown');
    const workspace = {
        rootSplit: { win: main.win },
        iterateAllLeaves(callback) { leaves.forEach(callback); },
        onLayoutReady(callback) { callback(); },
        on(name, callback) {
            const ref = { callback, off: () => listeners.get(name).delete(ref) };
            if (!listeners.has(name)) listeners.set(name, new Set());
            listeners.get(name).add(ref);
            return ref;
        },
        offref(ref) { ref.off(); },
        emit(name, ...args) { for (const ref of [...listeners.get(name) ?? []]) ref.callback(...args); },
    };
    const app = { workspace, openModals: new Set(), activeWindow: main.win, beforeOpen: null };
    // The shared modal fake handles choices; attach a real container in the active DOM realm.
    const originalOpen = Modal.prototype.open;
    const originalClose = Modal.prototype.close;
    t.mock.method(Modal.prototype, 'open', function () {
        const doc = this.app.activeWindow.document;
        this.containerEl = doc.body.createDiv({ cls: 'modal-container' });
        if (this instanceof FileGraphProgressModal) {
            this.contentEl = this.containerEl.createDiv();
        }
        opens.push(this);
        originalOpen.call(this);
        this.app.beforeOpen?.(this);
    });
    t.mock.method(Modal.prototype, 'close', function () {
        this.containerEl?.remove();
        originalClose.call(this);
    });
    const storage = {
        async listGraphs() { return names.slice(); },
        async assertGraphNameAvailable(name) { await validate?.(name); },
    };
    const workflow = {
        async switchGraph(target, decide, progress) {
            calls.push(['switch', target]);
            return switchGraph ? switchGraph(target, decide, progress, state) : success(target);
        },
        async createGraph(mode, decide, progress) {
            calls.push(['create', mode]);
            return createGraph ? createGraph(mode, decide, progress, state) : {
                status: 'success', mode, sourceName: 'Source', finalState: { activeGraphName: null, graphDirty: true },
                ...(mode === 'empty' ? { snapshot, application: success().application } : {}),
            };
        },
    };
    const parent = new Component();
    const bars = parent.addChild(new FileGraphStatusBars(app, workflow, storage, state));
    const refresh = t.mock.method(bars, 'refresh');
    const current = () => [...app.openModals][0];
    const f = { app, bars, state, main, popout, calls, opens, lock, refresh, logs, current, workspace, parent,
        makeWindow,
        closeWindow(w) {
            const i = leaves.indexOf(w.leaf);
            if (i >= 0) leaves.splice(i, 1);
            workspace.emit('window-close', {}, w.win);
        },
        startSwitch(target = 'Target', win = main.win) { return bars.requestSwitch(target, win); },
        startCreate(win = main.win) { return bars.requestCreate(win); },
    };
    t.after(() => { parent.unload(); for (const dom of doms) dom.window.close(); });
    await nextTurn();
    Notice.messages.length = 0;
    return f;
}
function blocked(win, el) {
    const event = new win.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'a' });
    return !el.dispatchEvent(event);
}
function guarded(f) {
    assert.equal(blocked(f.main.win, f.main.editor), true);
    assert.equal(blocked(f.popout.win, f.popout.editor), true);
}
function clean(f) {
    assert.equal(f.state.activeOperation, null);
    assert.equal(f.app.openModals.size, 0);
    for (const w of [f.main, f.popout]) {
        assert.equal(w.doc.querySelector(overlay), null);
        assert.equal(blocked(w.win, w.editor), false);
    }
    assert.equal(f.bars.actionState.modalOpen, false);
    assert.equal(f.bars.activeTransition, null);
}

test('switch acquires one real operation lock, protects both windows and presents result only after cleanup', async t => {
    const gate = deferred();
    const f = await setup(t, { switchGraph: async (target, decide, progress, state) => {
        assert.equal(state.activeOperation, 'switch');
        guarded(f);
        assert.equal(f.current().title, en.graphProgressSwitchTitle);
        progress({ stage: 'write', completed: 1, total: 2 });
        assert.equal(f.current().contentEl.querySelector('progress').value, 1);
        await gate.promise;
        return success(target);
    } });
    const original = FileGraphResultPanel.prototype.onload;
    t.mock.method(FileGraphResultPanel.prototype, 'onload', function () {
        clean(f);
        original.call(this);
    });
    const running = f.startSwitch();
    assert.equal(f.state.activeOperation, 'switch');
    assert.equal(f.main.doc.querySelector(panelSelector), null);
    await assert.rejects(f.state.runExclusive('sync', async () => {}), { code: 'PLUGIN_OPERATION_IN_PROGRESS' });
    gate.resolve();
    await running;
    clean(f);
    assert.equal(f.lock.mock.calls.filter(c => c.arguments[0] === 'switch').length, 1);
    assert.ok(f.main.doc.querySelector(panelSelector));
    assert.deepEqual(Notice.messages, [en.graphResultComplete]);
    assert.ok(f.refresh.mock.callCount() >= 1);
});

test('create picker reserves shared UI state without a business lock and cancellation never executes', async t => {
    const f = await setup(t);
    const running = f.startCreate();
    assert.equal(f.state.activeOperation, null);
    assert.equal(f.main.doc.querySelector(overlay), null);
    await f.startSwitch('Target', f.popout.win);
    assert.deepEqual(Notice.messages, [en.graphActionAlreadyOpen]);
    click(f.current(), en.graphCancel);
    await running;
    clean(f);
    assert.deepEqual(f.calls, []);
    assert.equal(f.lock.mock.callCount(), 0);
    assert.equal(f.main.doc.querySelector(panelSelector), null);
});

test('both creation modes execute only after confirmation with a single create lock', async t => {
    const f = await setup(t);
    for (const mode of ['empty', 'inherit']) {
        const running = f.startCreate();
        choose(f.current(), mode);
        click(f.current(), en.graphNew);
        await running;
        clean(f);
        assert.ok(f.main.doc.querySelector(panelSelector));
    }
    assert.deepEqual(f.calls, [['create', 'empty'], ['create', 'inherit']]);
    assert.deepEqual(f.lock.mock.calls.map(c => c.arguments[0]), ['create', 'create']);
});

test('business lock is rechecked after mode selection and competing clear or sync blocks entry', async t => {
    const f = await setup(t);
    for (const operation of ['clear', 'sync']) {
        const gate = deferred();
        const held = f.state.runExclusive(operation, () => gate.promise);
        await f.startSwitch();
        assert.equal(Notice.messages.at(-1), operation === 'clear' ? en.clearInProgress : en.pluginOperationInProgress);
        gate.resolve();
        await held;
    }
    const running = f.startCreate();
    const gate = deferred();
    const held = f.state.runExclusive('sync', () => gate.promise);
    click(f.current(), en.graphNew);
    await running;
    assert.equal(f.state.activeOperation, 'sync');
    assert.equal(Notice.messages.at(-1), en.pluginOperationInProgress);
    assert.deepEqual(f.calls, []);
    gate.resolve();
    await held;
    clean(f);
});

test('overwrite, save-as and discard hand off between progress and decision with uninterrupted guard', async t => {
    const decisions = [];
    const validated = [];
    const f = await setup(t, {
        validate: async name => { validated.push(name); },
        switchGraph: async (target, decide, progress, state) => {
            const first = f.current();
            guarded(f);
            const decision = await decide(context);
            decisions.push(decision);
            assert.equal(state.activeOperation, 'switch');
            guarded(f);
            assert.notEqual(f.current(), first);
            assert.equal(f.current().title, en.graphProgressSwitchTitle);
            progress({ stage: 'rollback', completed: 1, total: 3 });
            assert.equal(f.current().contentEl.querySelector('progress').value, 1);
            progress({ stage: 'recover-state' });
            assert.equal(f.current().contentEl.querySelector('progress').position, -1);
            return success(target);
        },
    });
    for (const action of ['overwrite', 'save-as', 'discard']) {
        const running = f.startSwitch();
        const decision = f.current();
        assert.equal(decision.title, en.graphSyncUnsavedTitle);
        guarded(f);
        assert.equal(blocked(f.main.win, decision.containerEl), false);
        assert.equal(f.main.doc.querySelector(overlay).hidden, true);
        assert.equal(f.popout.doc.querySelector(overlay).hidden, false);
        choose(decision, action);
        if (action === 'save-as') input(decision, '  Saved copy  ');
        click(decision, en.graphTransitionContinue);
        await running;
        clean(f);
    }
    assert.deepEqual(decisions, [{ action: 'overwrite' }, { action: 'save-as', name: 'Saved copy' }, { action: 'discard' }]);
    assert.deepEqual(validated, ['Saved copy']);
    assert.equal(f.opens.length, 9);
});

test('decision cancellation does not reopen progress or replace an earlier report', async t => {
    let ask = false;
    const f = await setup(t, { switchGraph: async (target, decide) => {
        if (!ask) return success(target);
        assert.deepEqual(await decide(context), { action: 'cancel' });
        return cancelled(target);
    } });
    await f.startSwitch();
    const report = f.main.doc.querySelector(panelSelector);
    ask = true;
    const running = f.startSwitch('Other');
    click(f.current(), en.graphCancel);
    await running;
    clean(f);
    assert.equal(f.opens.length, 3);
    assert.strictEqual(f.main.doc.querySelector(panelSelector), report);
});

test('closing actual decision window settles cancellation even if native close never calls onClose', async t => {
    const f = await setup(t, { switchGraph: async (target, decide) => {
        f.app.activeWindow = f.popout.win;
        assert.deepEqual(await decide(context), { action: 'cancel' });
        return cancelled(target);
    } });
    const running = f.startSwitch();
    const modal = f.current();
    assert.equal(modal.containerEl.ownerDocument, f.popout.doc);
    t.mock.method(modal, 'close', function () {
        this.containerEl.remove();
        this.app.openModals.delete(this);
        this.isOpen = false;
    });
    f.closeWindow(f.popout);
    await running;
    clean(f);
    assert.equal(f.main.doc.querySelector(panelSelector), null);
});

test('closing creation picker settles cancellation without business execution', async t => {
    const f = await setup(t);
    f.app.activeWindow = f.popout.win;
    const running = f.startCreate(f.popout.win);
    f.closeWindow(f.popout);
    await running;
    clean(f);
    assert.deepEqual(f.calls, []);
});

test('closing progress window retains lock and remaining guard, then falls back to main report', async t => {
    const gate = deferred();
    const f = await setup(t, { switchGraph: async (target, decide, progress) => {
        await gate.promise;
        progress({ stage: 'rollback', completed: 1, total: 2 });
        return success(target);
    } });
    f.app.activeWindow = f.popout.win;
    const running = f.startSwitch('Target', f.popout.win);
    f.closeWindow(f.popout);
    assert.equal(f.state.activeOperation, 'switch');
    assert.equal(f.app.openModals.size, 0);
    assert.equal(blocked(f.main.win, f.main.editor), true);
    gate.resolve();
    await running;
    clean(f);
    assert.ok(f.main.doc.querySelector(panelSelector));
    assert.equal(f.popout.doc.querySelector(panelSelector), null);
});

test('initial guard installation failure prevents workflow and cleans resources', async t => {
    const f = await setup(t);
    t.mock.method(f.popout.win, 'addEventListener', () => { throw new Error('Guard failed'); });
    await f.startSwitch();
    clean(f);
    assert.deepEqual(f.calls, []);
    assert.equal(f.opens.length, 0);
    assert.match(Notice.messages.at(-1), /Guard failed/);
});

test('initial progress open failure cleans guard and never starts the workflow', async t => {
    const f = await setup(t);
    f.app.beforeOpen = modal => {
        if (modal instanceof FileGraphProgressModal) throw new Error('Progress failed');
    };
    await f.startSwitch();
    clean(f);
    assert.deepEqual(f.calls, []);
    assert.match(Notice.messages.at(-1), /Progress failed/);
});

for (const failAt of ['decision', 'resume']) {
    test(failAt + ' opening failure rejects the decision instead of proceeding', async t => {
        const f = await setup(t, { switchGraph: async (target, decide) => {
            try {
                await decide(context);
                assert.fail('Decision must reject');
            } catch (error) {
                assert.match(error.message, /Presentation failed/);
                return { ...cancelled(target), status: 'failure', stage: 'decision', error };
            }
        } });
        f.app.beforeOpen = modal => {
            if ((failAt === 'decision' && !(modal instanceof FileGraphProgressModal)) ||
                (failAt === 'resume' && f.opens.length === 3)) {
                throw new Error('Presentation failed');
            }
        };
        const running = f.startSwitch();
        if (failAt === 'resume') click(f.current(), en.graphTransitionContinue);
        await running;
        clean(f);
        assert.ok(f.main.doc.querySelector(panelSelector));
    });
}

test('unexpected workflow rejection releases protection without inventing a report', async t => {
    const f = await setup(t, { switchGraph: async () => { throw new Error('Unexpected workflow error'); } });
    await f.startSwitch();
    clean(f);
    assert.equal(f.main.doc.querySelector(panelSelector), null);
    assert.match(Notice.messages.at(-1), /Unexpected workflow error/);
});

test('unload cancels pending decisions and suppresses late callbacks without premature lock release', async t => {
    const gate = deferred();
    const f = await setup(t, { switchGraph: async (target, decide, progress) => {
        assert.deepEqual(await decide(context), { action: 'cancel' });
        await gate.promise;
        progress({ stage: 'recover-state' });
        return cancelled(target);
    } });
    const running = f.startSwitch();
    f.parent.unload();
    assert.equal(f.state.activeOperation, 'switch');
    assert.equal(f.main.doc.querySelector(overlay), null);
    assert.equal(f.app.openModals.size, 0);
    gate.resolve();
    await running;
    clean(f);
    assert.equal(f.main.doc.querySelector(panelSelector), null);
});

test('unload during writes removes UI but leaves operation lock held until workflow settles', async t => {
    const gate = deferred();
    const f = await setup(t, { switchGraph: async (target, decide, progress) => {
        await gate.promise;
        progress({ stage: 'rollback', completed: 1, total: 1 });
        return success(target);
    } });
    const running = f.startSwitch();
    f.parent.unload();
    assert.equal(f.state.activeOperation, 'switch');
    assert.equal(f.app.openModals.size, 0);
    assert.equal(blocked(f.main.win, f.main.editor), false);
    gate.resolve();
    await running;
    clean(f);
    assert.equal(f.main.doc.querySelector(panelSelector), null);
    await f.startSwitch();
    assert.equal(f.calls.length, 1);
});

test('reports are independent per window, replaced locally, and removed on close or unload', async t => {
    const f = await setup(t);
    await f.startSwitch('First');
    const first = f.main.doc.querySelector(panelSelector);
    const old = f.bars.resultPanels.get(f.main.win);
    await f.startSwitch('Second', f.popout.win);
    assert.strictEqual(f.main.doc.querySelector(panelSelector), first);
    assert.ok(f.popout.doc.querySelector(panelSelector));
    await f.startSwitch('Third');
    const third = f.main.doc.querySelector(panelSelector);
    assert.notEqual(third, first);
    assert.equal(first.isConnected, false);
    old.onRequestClose();
    assert.strictEqual(f.main.doc.querySelector(panelSelector), third);
    f.closeWindow(f.popout);
    assert.equal(f.popout.doc.querySelector(panelSelector), null);
    third.querySelectorAll('button')[1].click();
    assert.equal(f.main.doc.querySelector(panelSelector), null);
    await f.startSwitch('Fourth');
    f.parent.unload();
    assert.equal(f.main.doc.querySelector(panelSelector), null);
    clean(f);
});

test('report loading failure after successful business does not retain child or rerun the operation', async t => {
    const f = await setup(t);
    const original = FileGraphResultPanel.prototype.onload;
    t.mock.method(FileGraphResultPanel.prototype, 'onload', function () {
        original.call(this);
        throw new Error('Report rendering failed');
    });
    await f.startSwitch();
    clean(f);
    assert.deepEqual(f.calls, [['switch', 'Target']]);
    assert.equal(f.main.doc.querySelector(panelSelector), null);
    assert.equal(f.bars.resultPanels.size, 0);
    assert.deepEqual(Notice.messages, [en.graphResultComplete]);
    assert.ok(f.logs.mock.calls.some(call => String(call.arguments[0]).includes('report')));
});

test('all graph toolbars refresh from final state after the lock and guard are released', async t => {
    const f = await setup(t, { graphLeaves: true, switchGraph: async (target, decide, progress, state) => {
        await state.setGraphState(target, false);
        return success(target);
    } });
    await f.startSwitch();
    await until(() => [f.main, f.popout].every(w => w.doc.querySelector('.file-pilot-graph-selector')?.textContent === en.graphCurrentGraph.replace('{name}', 'Target')));
    clean(f);
    assert.ok(f.refresh.mock.callCount() >= 1);
});

test('unchanged and partial results preserve report semantics and failure details remain structured', async t => {
    let outcome = 'partial';
    const f = await setup(t, { switchGraph: async target => {
        if (outcome === 'unchanged') return { ...cancelled(target), status: 'unchanged' };
        const result = success(target);
        result.status = 'partial';
        result.snapshot = { version: 1, nodes: [{ path: 'Missing.md' }], relations: {} };
        result.application.resolution.missingNodes = [0];
        result.application.resolution.snapshotNodeCount = 1;
        result.finalState.graphDirty = true;
        return result;
    } });
    await f.startSwitch();
    const report = f.main.doc.querySelector(panelSelector);
    assert.ok(report.textContent.includes(en.graphResultPartial));
    assert.ok(report.textContent.includes('Missing.md'));
    outcome = 'unchanged';
    await f.startSwitch();
    assert.strictEqual(f.main.doc.querySelector(panelSelector), report);
    clean(f);
});

function toolbarButton(w, label) {
    const button = [...w.leaf.view.containerEl.querySelectorAll('.file-pilot-graph-toolbar-button')].find(el => el.textContent === label);
    assert.ok(button, label);
    return button;
}
async function toolbarMenu(w) {
    const root = w.leaf.view.containerEl;
    const menu = root.querySelector('.file-pilot-graph-menu');
    if (menu.hidden) root.querySelector('.file-pilot-graph-selector').click();
    await until(() => menu.querySelector('.file-pilot-graph-menu-row'));
    return menu;
}
function menuName(menu, name) {
    const button = [...menu.querySelectorAll('.file-pilot-graph-menu-name')].find(el => el.textContent === name || el.textContent === '\u2713 ' + name);
    assert.ok(button, name);
    return button;
}

test('toolbar switch in a popout executes coordinated workflow and refreshes menu permissions in both windows', async t => {
    const f = await setup(t, { graphLeaves: true, names: ['Source', 'Target', 'File Location'],
        switchGraph: async (target, decide, progress, state) => {
            assert.equal(state.activeOperation, 'switch');
            await state.setGraphState(target, false);
            return success(target);
        },
    });
    const mainMenu = await toolbarMenu(f.main);
    const popoutMenu = await toolbarMenu(f.popout);
    f.app.activeWindow = f.popout.win;
    menuName(popoutMenu, 'Target').click();
    await until(() => f.popout.doc.querySelector(panelSelector));
    clean(f);
    assert.deepEqual(f.calls, [['switch', 'Target']]);
    assert.equal(f.main.doc.querySelector(panelSelector), null);
    assert.equal(popoutMenu.hidden, true);
    await until(() => [f.main, f.popout].every(w => w.doc.querySelector('.file-pilot-graph-selector').textContent === en.graphCurrentGraph.replace('{name}', 'Target')));
    assert.equal(menuName(mainMenu, 'Target').disabled, true);
    assert.equal(menuName(mainMenu, 'Target').parentElement.querySelector('[aria-label="' + en.graphDelete + '"]'), null);
    assert.equal(menuName(mainMenu, 'Source').disabled, false);
    assert.ok(menuName(mainMenu, 'Source').parentElement.querySelector('[aria-label="' + en.graphDelete + '"]'));
    const refreshed = await toolbarMenu(f.popout);
    assert.equal(menuName(refreshed, 'Target').disabled, true);
    assert.equal(menuName(refreshed, 'File Location').disabled, false);
});

test('toolbar creation opens real mode picker and shares dialog exclusion with save', async t => {
    const f = await setup(t, { graphLeaves: true, createGraph: async (mode, decide, progress, state) => {
        assert.equal(state.activeOperation, 'create');
        await state.setGraphState(null, true);
        return { status: 'success', mode, sourceName: 'Source', finalState: state.getGraphState() };
    } });
    const menu = await toolbarMenu(f.popout);
    toolbarButton(f.main, en.graphSave).click();
    const save = f.current();
    toolbarButton(f.popout, en.graphNew).click();
    assert.equal(f.current(), save);
    assert.equal(Notice.messages.at(-1), en.graphActionAlreadyOpen);
    assert.equal(menu.hidden, true);
    save.close();
    f.app.activeWindow = f.popout.win;
    toolbarButton(f.popout, en.graphNew).click();
    const picker = f.current();
    assert.equal(f.state.activeOperation, null);
    toolbarButton(f.main, en.graphSave).click();
    assert.equal(f.current(), picker);
    assert.equal(Notice.messages.at(-1), en.graphActionAlreadyOpen);
    choose(picker, 'inherit');
    click(picker, en.graphNew);
    await until(() => f.popout.doc.querySelector(panelSelector));
    clean(f);
    assert.deepEqual(f.calls, [['create', 'inherit']]);
    assert.equal(f.main.doc.querySelector(panelSelector), null);
    await until(() => [f.main, f.popout].every(w => w.doc.querySelector('.file-pilot-graph-selector').textContent === en.graphUnsaved));
    const list = await toolbarMenu(f.popout);
    assert.ok([...list.querySelectorAll('.file-pilot-graph-menu-name')].every(el => !el.disabled));
});
