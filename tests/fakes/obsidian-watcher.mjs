// Minimal Obsidian event and component primitives for lifecycle tests.
export class Component {
    constructor() {
        this.eventRefs = [];
        this.children = [];
        this.domCleanups = [];
    }
    registerEvent(ref) {
        this.eventRefs.push(ref);
    }
    registerDomEvent(target, type, callback, options) {
        target.addEventListener(type, callback, options);
        this.domCleanups.push(() => target.removeEventListener(type, callback, options));
    }
    addChild(child) {
        this.children.push(child);
        child.onload?.();
        return child;
    }
    removeChild(child) {
        const index = this.children.indexOf(child);
        if (index >= 0) {
            this.children.splice(index, 1);
            child.unload();
        }
        return child;
    }
    unload() {
        for (const child of [...this.children]) this.removeChild(child);
        for (const ref of this.eventRefs) ref.off();
        for (const cleanup of this.domCleanups) cleanup();
        this.eventRefs = [];
        this.domCleanups = [];
        this.onunload?.();
    }
}
export class TFile {
    constructor(path) {
        this.path = path;
    }

    get name() { return this.path.split('/').at(-1); }
    get extension() {
        const index = this.name.lastIndexOf('.');
        return index > 0 ? this.name.slice(index + 1) : '';
    }
    get basename() {
        return this.extension ? this.name.slice(0, -this.extension.length - 1) : this.name;
    }
}
export class TFolder {
    constructor(path) {
        this.path = path;
    }
}
