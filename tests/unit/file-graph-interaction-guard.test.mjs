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
const { FileGraphInteractionGuard } = await jiti.import('../../src/ui/file-graph-interaction-guard.ts');
const { en } = await jiti.import('../../src/i18n/locales/en.ts');
const { zh } = await jiti.import('../../src/i18n/locales/zh.ts');

const overlaySelector = '.file-pilot-graph-interaction-overlay';
const interactionEvents = [
    'keydown', 'keypress', 'keyup', 'beforeinput',
    'compositionstart', 'compositionupdate', 'compositionend',
    'pointerdown', 'pointermove', 'pointerup', 'pointercancel',
    'mousedown', 'mousemove', 'mouseup', 'click', 'dblclick', 'auxclick',
    'contextmenu', 'touchstart', 'touchmove', 'touchend', 'wheel',
    'paste', 'cut', 'copy', 'dragstart', 'dragenter', 'dragover', 'drop',
];

function setup(t) {
    setLanguage('en');
    const doms = [];
    const leaves = [];
    const listeners = new Set();

    function makeWindow(type = 'markdown', includeLeaf = true) {
        const dom = new JSDOM('<!doctype html><html><body></body></html>');
        doms.push(dom);
        const win = dom.window;
        const doc = win.document;
        win.HTMLElement.prototype.createDiv = function (options = {}) {
            const el = doc.createElement('div');
            if (options.cls) el.className = options.cls;
            if (options.text !== undefined) el.textContent = options.text;
            this.appendChild(el);
            return el;
        };
        const editor = doc.createElement('textarea');
        doc.body.appendChild(editor);
        const leaf = {
            view: { containerEl: editor },
            getViewState: () => ({ type }),
        };
        if (includeLeaf) leaves.push(leaf);
        return {
            win, doc, editor, leaf,
            overlay: () => doc.querySelector(overlaySelector),
        };
    }

    const main = makeWindow('graph', false);
    const popout = makeWindow();
    const workspace = {
        rootSplit: { win: main.win },
        iterateAllLeaves(callback) { leaves.forEach(callback); },
        on(name, callback) {
            const ref = { name, callback };
            listeners.add(ref);
            return ref;
        },
        offref(ref) { listeners.delete(ref); },
    };
    const guard = new FileGraphInteractionGuard({ workspace });
    function emit(name, win) {
        for (const ref of [...listeners]) {
            if (ref.name === name) ref.callback({}, win);
        }
    }
    t.after(() => {
        guard.dispose();
        for (const dom of doms) dom.window.close();
        setLanguage('en');
    });
    return { main, popout, guard, workspace, leaves, listeners, makeWindow, emit };
}

function presentation(win) {
    const container = win.doc.createElement('div');
    const backdrop = win.doc.createElement('div');
    const input = win.doc.createElement('input');
    const button = win.doc.createElement('button');
    container.append(backdrop, input, button);
    win.doc.body.appendChild(container);
    return { container, backdrop, input, button };
}

function assertInteraction(target, type, blocked, cancelable = true) {
    const win = target.ownerDocument.defaultView;
    let reached = 0;
    const handler = () => { reached++; };
    target.addEventListener(type, handler);
    const event = new win.Event(type, { bubbles: true, composed: true, cancelable });
    const result = target.dispatchEvent(event);
    target.removeEventListener(type, handler);
    assert.equal(reached, blocked ? 0 : 1, type + ' target delivery');
    assert.equal(event.defaultPrevented, blocked && cancelable, type + ' default action');
    assert.equal(result, !(blocked && cancelable), type + ' dispatch result');
}

test('start protects the main window without a leaf and all live popouts once per window', t => {
    const f = setup(t);
    const graph = f.makeWindow('graph');
    f.leaves.push(f.popout.leaf, graph.leaf);
    const closed = f.makeWindow();
    Object.defineProperty(closed.win, 'closed', { value: true });
    f.guard.start();
    f.guard.start();
    assert.equal(f.listeners.size, 2);
    for (const w of [f.main, f.popout, graph]) {
        assert.equal(w.doc.querySelectorAll(overlaySelector).length, 1);
        assert.equal(w.overlay().hidden, false);
        assert.equal(w.overlay().querySelector('.file-pilot-graph-interaction-title').textContent, en.graphInteractionBlockedTitle);
        assert.equal(w.overlay().querySelector('.file-pilot-graph-interaction-description').textContent, en.graphInteractionBlockedDescription);
        assertInteraction(w.editor, 'click', true);
    }
    assert.equal(closed.overlay(), null);
    assertInteraction(closed.editor, 'click', false);
});

test('capture listeners prevent all supported input events in each protected window', t => {
    const f = setup(t);
    f.guard.start();
    for (const w of [f.main, f.popout]) {
        for (const type of interactionEvents) assertInteraction(w.editor, type, true);
        assertInteraction(w.editor, 'compositionend', true, false);
        assertInteraction(w.editor, 'custom-event', false);
    }
});

test('progress presentation hides only its own overlay and still blocks input inside it', t => {
    const f = setup(t);
    const modal = presentation(f.popout);
    f.guard.start();
    f.guard.setPresentation(modal.container, false);
    assert.equal(f.main.overlay().hidden, false);
    assert.equal(f.popout.overlay().hidden, true);
    for (const target of [modal.input, modal.button, modal.backdrop, f.main.editor, f.popout.editor]) {
        assertInteraction(target, 'click', true);
        assertInteraction(target, 'keydown', true);
    }
});

test('interactive presentation permits only events in the specified modal including its backdrop', t => {
    const f = setup(t);
    const modal = presentation(f.main);
    const unrelated = presentation(f.main);
    f.guard.start();
    f.guard.setPresentation(modal.container, true);
    assert.equal(f.main.overlay().hidden, true);
    assert.equal(f.popout.overlay().hidden, false);
    for (const type of interactionEvents) assertInteraction(modal.input, type, false);
    assertInteraction(modal.button, 'click', false);
    assertInteraction(modal.backdrop, 'click', false);
    assertInteraction(unrelated.input, 'keydown', true);
    assertInteraction(f.main.editor, 'paste', true);
    assertInteraction(f.popout.editor, 'click', true);
});

test('presentation handoffs keep all input blocked between modals and revoke the previous exception', t => {
    const f = setup(t);
    const first = presentation(f.main);
    const decision = presentation(f.popout);
    const next = presentation(f.main);
    f.guard.start();
    f.guard.setPresentation(first.container, false);
    f.guard.setPresentation(null, false);
    assert.equal(f.main.overlay().hidden, false);
    assert.equal(f.popout.overlay().hidden, false);
    assertInteraction(first.input, 'click', true);
    first.container.remove();
    f.guard.setPresentation(decision.container, true);
    assertInteraction(decision.button, 'click', false);
    f.guard.setPresentation(null, false);
    assertInteraction(decision.button, 'click', true);
    assert.equal(f.popout.overlay().hidden, false);
    decision.container.remove();
    f.guard.setPresentation(next.container, false);
    assert.equal(f.main.overlay().hidden, true);
    assert.equal(f.popout.overlay().hidden, false);
    assertInteraction(next.input, 'keydown', true);
    assertInteraction(f.popout.editor, 'beforeinput', true);
});

test('invalid or detached presentation is rejected and existing protection remains active', t => {
    const f = setup(t);
    f.guard.start();
    const detached = f.main.doc.createElement('div');
    assert.throws(() => f.guard.setPresentation(detached, true), /not attached to a live window/);
    const modal = presentation(f.main);
    f.guard.setPresentation(modal.container, true);
    modal.container.remove();
    assertInteraction(f.main.editor, 'keydown', true);
    assertInteraction(f.popout.editor, 'click', true);
    f.guard.setPresentation(null, false);
    assert.equal(f.main.overlay().hidden, false);
});

test('presentation windows without leaves are protected both before and after starting', t => {
    const f = setup(t);
    const before = f.makeWindow('markdown', false);
    const initial = presentation(before);
    f.guard.setPresentation(initial.container, true);
    assert.equal(before.overlay(), null);
    f.guard.start();
    assert.equal(before.overlay().hidden, true);
    assertInteraction(initial.input, 'keydown', false);
    assertInteraction(before.editor, 'keydown', true);
    const after = f.makeWindow('markdown', false);
    const next = presentation(after);
    f.guard.setPresentation(next.container, false);
    assert.equal(after.overlay().hidden, true);
    assert.equal(before.overlay().hidden, false);
    assertInteraction(next.input, 'keydown', true);
});

test('new windows are protected immediately and repeated open events do not duplicate overlays', t => {
    const f = setup(t);
    f.guard.start();
    const w = f.makeWindow('markdown', false);
    f.emit('window-open', w.win);
    const overlay = w.overlay();
    assert.ok(overlay);
    assert.equal(overlay.hidden, false);
    assertInteraction(w.editor, 'click', true);
    f.emit('window-open', w.win);
    assert.strictEqual(w.overlay(), overlay);
    assert.equal(w.doc.querySelectorAll(overlaySelector).length, 1);
});

test('closing one window removes only its protection and closing the presentation clears the exception', t => {
    const f = setup(t);
    const w = f.makeWindow();
    const modal = presentation(f.popout);
    f.guard.start();
    f.guard.setPresentation(modal.container, true);
    f.emit('window-close', w.win);
    assert.equal(w.overlay(), null);
    assertInteraction(w.editor, 'click', false);
    assert.equal(f.popout.overlay().hidden, true);
    assertInteraction(modal.input, 'keydown', false);
    f.emit('window-close', f.popout.win);
    assert.equal(f.popout.overlay(), null);
    assertInteraction(f.popout.editor, 'click', false);
    assert.equal(f.main.overlay().hidden, false);
    assertInteraction(f.main.editor, 'keydown', true);
    f.emit('window-close', f.popout.win);
    assertInteraction(f.main.editor, 'click', true);
});

function failDuringRegistration(t, win) {
    const original = win.addEventListener.bind(win);
    let signal;
    const error = new Error('listener installation failed');
    t.mock.method(win, 'addEventListener', (name, handler, options) => {
        if (name === 'keypress') throw error;
        if (name === 'keydown') signal = options.signal;
        return original(name, handler, options);
    });
    return { error, signal: () => signal };
}

test('initial installation failure cleans the partially protected window and every previous window', t => {
    const f = setup(t);
    const failure = failDuringRegistration(t, f.popout.win);
    assert.throws(() => f.guard.start(), error => error === failure.error);
    assert.equal(failure.signal().aborted, true);
    assert.equal(f.listeners.size, 0);
    for (const w of [f.main, f.popout]) {
        assert.equal(w.overlay(), null);
        assertInteraction(w.editor, 'keydown', false);
    }
    f.guard.start();
    assert.equal(f.main.overlay(), null);
});

test('new-window installation failure logs the original error without releasing other windows', t => {
    const f = setup(t);
    const log = t.mock.method(console, 'error', () => {});
    f.guard.start();
    const w = f.makeWindow('markdown', false);
    const failure = failDuringRegistration(t, w.win);
    f.emit('window-open', w.win);
    assert.equal(log.mock.callCount(), 1);
    assert.strictEqual(log.mock.calls[0].arguments[1], failure.error);
    assert.equal(failure.signal().aborted, true);
    assert.equal(w.overlay(), null);
    assertInteraction(w.editor, 'keydown', false);
    assertInteraction(f.main.editor, 'keydown', true);
    assertInteraction(f.popout.editor, 'click', true);
    assert.equal(f.listeners.size, 2);
});

test('dispose removes overlays, aborts the target realm signals and unregisters workspace events', t => {
    const f = setup(t);
    const signals = [];
    for (const w of [f.main, f.popout]) {
        const original = w.win.addEventListener.bind(w.win);
        t.mock.method(w.win, 'addEventListener', (name, handler, options) => {
            if (name === 'keydown') {
                assert.ok(options.signal instanceof w.win.AbortSignal);
                signals.push(options.signal);
            }
            return original(name, handler, options);
        });
    }
    f.guard.start();
    assert.equal(signals.length, 2);
    assert.ok(signals.every(signal => !signal.aborted));
    const stale = [...f.listeners];
    f.guard.dispose();
    f.guard.dispose();
    f.guard.start();
    assert.ok(signals.every(signal => signal.aborted));
    assert.equal(f.listeners.size, 0);
    for (const w of [f.main, f.popout]) {
        assert.equal(w.overlay(), null);
        for (const type of interactionEvents) assertInteraction(w.editor, type, false);
    }
    const later = f.makeWindow('markdown', false);
    for (const ref of stale) ref.callback({}, later.win);
    f.guard.setPresentation(presentation(later).container, true);
    assert.equal(later.overlay(), null);
    assertInteraction(later.editor, 'keydown', false);
});

test('cleanup continues with remaining windows even if removal of one overlay throws', t => {
    const f = setup(t);
    const log = t.mock.method(console, 'error', () => {});
    f.guard.start();
    const stuckOverlay = f.main.overlay();
    const originalRemove = stuckOverlay.remove.bind(stuckOverlay);
    const error = new Error('overlay removal failed');
    t.mock.method(stuckOverlay, 'remove', () => { throw error; });
    f.guard.dispose();
    assert.equal(log.mock.callCount(), 1);
    assert.strictEqual(log.mock.calls[0].arguments[1], error);
    assert.equal(f.listeners.size, 0);
    assert.equal(f.popout.overlay(), null);
    assertInteraction(f.main.editor, 'keydown', false);
    assertInteraction(f.popout.editor, 'keydown', false);
    originalRemove();
});

test('Chinese locale renders the blocking message in all protected windows', t => {
    const f = setup(t);
    setLanguage('zh');
    f.guard.start();
    for (const w of [f.main, f.popout]) {
        assert.equal(w.overlay().querySelector('.file-pilot-graph-interaction-title').textContent, zh.graphInteractionBlockedTitle);
        assert.equal(w.overlay().querySelector('.file-pilot-graph-interaction-description').textContent, zh.graphInteractionBlockedDescription);
    }
});

test('guard CSS uses fixed positioning and honors hidden without affecting unrelated elements', t => {
    const css = readFileSync(new URL('../../styles.css', import.meta.url), 'utf8');
    const guardCss = css.slice(css.indexOf('/* File graph interaction guard */'));
    const dom = new JSDOM(`<!doctype html><html><head><style>${guardCss}</style></head><body>
        <div class="file-pilot-graph-interaction-overlay"></div>
        <div class="file-pilot-graph-interaction-overlay" hidden></div>
        <div class="ordinary"></div>
        </body></html>`);
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const [visible, hidden] = document.querySelectorAll(overlaySelector);
    const style = dom.window.getComputedStyle(visible);
    assert.equal(style.position, 'fixed');
    assert.equal(style.zIndex, '10000');
    assert.equal(style.display, 'flex');
    assert.equal(dom.window.getComputedStyle(hidden).display, 'none');
    assert.notEqual(dom.window.getComputedStyle(document.querySelector('.ordinary')).display, 'none');
});
