/**
 * VM-sandbox test harness for the Nest Data Viewer app.
 *
 * Loads the real committed `presenceUtils.js` + `app.js` inside a Node `vm`
 * context with a permissive DOM/localStorage/fetch stub so tests can build
 * `NestDataViewer` instances without a browser. CommonJS, `node:test`
 * friendly, no external dependencies.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

/* ------------------------------------------------------------------ */
/* DOM stub                                                            */
/* ------------------------------------------------------------------ */

function makeCanvas2DStub() {
    const ctx = {
        canvas: null,
        measureText: () => ({ width: 10 }),
        fillText: () => {},
        strokeText: () => {},
        save: () => {},
        restore: () => {},
        beginPath: () => {},
        closePath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        arc: () => {},
        rect: () => {},
        fill: () => {},
        stroke: () => {},
        clearRect: () => {},
        fillRect: () => {},
        strokeRect: () => {},
        translate: () => {},
        rotate: () => {},
        scale: () => {},
        setTransform: () => {},
        resetTransform: () => {},
        clip: () => {},
        quadraticCurveTo: () => {},
        bezierCurveTo: () => {},
        createLinearGradient: () => ({ addColorStop: () => {} }),
        createRadialGradient: () => ({ addColorStop: () => {} }),
        createPattern: () => ({}),
        drawImage: () => {},
        getImageData: () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 }),
        putImageData: () => {},
        setLineDash: () => {},
        getLineDash: () => [],
        isPointInPath: () => false,
    };
    return ctx;
}

/**
 * Proxy-based stub element. Every property access yields a working stub:
 * event handler registration (remembered in `_handlers` so tests can invoke
 * them), classList/style/attribute/child helpers, canvas context, etc.
 * Mutable properties (innerHTML/textContent/value/checked/disabled/hidden/
 * dataset/children) are stored on the target and round-trip normally.
 */
function makeStubElement(tagName = 'div') {
    const target = {
        tagName: String(tagName).toUpperCase(),
        nodeName: String(tagName).toUpperCase(),
        innerHTML: '',
        textContent: '',
        value: '',
        checked: false,
        disabled: false,
        hidden: false,
        style: {},
        dataset: {},
        children: [],
        childNodes: [],
        parentNode: null,
        parentElement: null,
        files: [],
        _handlers: new Map(),
        _attrs: new Map(),
    };

    const proxy = new Proxy(target, {
        get(t, prop) {
            if (prop in t) return t[prop];
            switch (prop) {
                case 'addEventListener':
                    return (type, fn) => {
                        if (!t._handlers.has(type)) t._handlers.set(type, []);
                        t._handlers.get(type).push(fn);
                    };
                case 'removeEventListener':
                    return (type, fn) => {
                        const list = t._handlers.get(type);
                        if (!list) return;
                        const idx = list.indexOf(fn);
                        if (idx !== -1) list.splice(idx, 1);
                    };
                case 'dispatchEvent':
                    return (event) => {
                        const type = event && event.type;
                        const list = (type && t._handlers.get(type)) || [];
                        for (const fn of list.slice()) fn.call(t, event);
                        return true;
                    };
                case 'classList':
                    return {
                        add: () => {},
                        remove: () => {},
                        toggle: () => false,
                        contains: () => false,
                    };
                case 'setAttribute':
                    return (name, value) => { t._attrs.set(name, String(value)); };
                case 'getAttribute':
                    return (name) => (t._attrs.has(name) ? t._attrs.get(name) : null);
                case 'removeAttribute':
                    return (name) => { t._attrs.delete(name); };
                case 'hasAttribute':
                    return (name) => t._attrs.has(name);
                case 'appendChild':
                    return (child) => { t.children.push(child); return child; };
                case 'removeChild':
                    return (child) => {
                        const idx = t.children.indexOf(child);
                        if (idx !== -1) t.children.splice(idx, 1);
                        return child;
                    };
                case 'insertBefore':
                    return (child) => { t.children.push(child); return child; };
                case 'replaceChildren':
                    return (...kids) => { t.children = kids.slice(); };
                case 'querySelector':
                    return () => makeStubElement();
                case 'querySelectorAll':
                    return () => [];
                case 'getElementsByTagName':
                    return () => [];
                case 'getElementsByClassName':
                    return () => [];
                case 'getContext':
                    return () => makeCanvas2DStub();
                case 'getBoundingClientRect':
                    return () => ({ width: 100, height: 40, top: 0, left: 0, right: 100, bottom: 40 });
                case 'focus':
                case 'blur':
                case 'click':
                case 'remove':
                case 'scrollIntoView':
                    return () => {};
                case 'closest':
                    return () => null;
                case 'contains':
                    return () => false;
                case 'cloneNode':
                    return () => makeStubElement(t.tagName);
                default:
                    return undefined;
            }
        },
        set(t, prop, value) {
            t[prop] = value;
            return true;
        },
    });

    return proxy;
}

/**
 * Build a `document` stub. `getElementById` returns a stable per-id stub
 * (cached by id); `createElement` returns a fresh stub; `body` and
 * `documentElement` are stubs. `addEventListener` only RECORDS handlers —
 * DOMContentLoaded is never auto-invoked, so app boot does not run.
 */
function makeStubDocument() {
    const byId = new Map();
    const doc = {
        _handlers: new Map(),
        getElementById(id) {
            if (!byId.has(id)) byId.set(id, makeStubElement('div'));
            return byId.get(id);
        },
        createElement(tag) {
            return makeStubElement(tag);
        },
        createElementNS(ns, tag) {
            return makeStubElement(tag);
        },
        createTextNode(text) {
            const node = makeStubElement('#text');
            node.textContent = String(text);
            return node;
        },
        createDocumentFragment() {
            return makeStubElement('#fragment');
        },
        querySelector() {
            return makeStubElement();
        },
        querySelectorAll() {
            return [];
        },
        getElementsByTagName() {
            return [];
        },
        getElementsByClassName() {
            return [];
        },
        addEventListener(type, fn) {
            if (!doc._handlers.has(type)) doc._handlers.set(type, []);
            doc._handlers.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const list = doc._handlers.get(type);
            if (!list) return;
            const idx = list.indexOf(fn);
            if (idx !== -1) list.splice(idx, 1);
        },
        dispatchEvent(event) {
            const list = (event && event.type && doc._handlers.get(event.type)) || [];
            for (const fn of list.slice()) fn.call(doc, event);
            return true;
        },
        readyState: 'complete',
        title: '',
    };
    doc.body = makeStubElement('body');
    doc.documentElement = makeStubElement('html');
    doc.head = makeStubElement('head');
    return doc;
}

/* ------------------------------------------------------------------ */
/* Storage stubs                                                       */
/* ------------------------------------------------------------------ */

function makeStorageStub() {
    const map = new Map();
    const storage = {
        getItem(key) {
            const k = String(key);
            return map.has(k) ? map.get(k) : null;
        },
        setItem(key, value) {
            map.set(String(key), String(value));
        },
        removeItem(key) {
            map.delete(String(key));
        },
        clear() {
            map.clear();
        },
        key(index) {
            const keys = Array.from(map.keys());
            return index >= 0 && index < keys.length ? keys[index] : null;
        },
        get length() {
            return map.size;
        },
    };
    return storage;
}

/* ------------------------------------------------------------------ */
/* File / FileReader stubs                                             */
/* ------------------------------------------------------------------ */

/**
 * makeFile(name, content, { webkitRelativePath } = {})
 * Implements `name`, `webkitRelativePath` (default ''), `size`,
 * `type: 'application/jsonl'`, `_text`, `text()`, `arrayBuffer()`,
 * `slice(...)`, and `lastModified`.
 */
function makeFile(name, content, { webkitRelativePath = '' } = {}) {
    const text = typeof content === 'string' ? content : String(content);
    const encoder = new TextEncoder();
    return {
        name,
        webkitRelativePath,
        size: text.length,
        type: 'application/jsonl',
        _text: text,
        lastModified: Date.now(),
        text: async () => text,
        arrayBuffer: async () => encoder.encode(text).buffer,
        slice(start = 0, end = text.length, type = 'application/jsonl') {
            return makeFile(name, text.slice(start, end), { webkitRelativePath });
        },
    };
}

/**
 * makeFileList(files) — array-like with numeric indices, `length`,
 * `item(i)`, and `[Symbol.iterator]` so both FileList and array
 * consumption work.
 */
function makeFileList(files) {
    const list = Array.isArray(files) ? files.slice() : Array.from(files || []);
    const arr = [];
    list.forEach((file, i) => { arr[i] = file; });
    Object.defineProperty(arr, 'item', {
        value: (i) => (i >= 0 && i < arr.length ? arr[i] : null),
        enumerable: false,
    });
    Object.defineProperty(arr, Symbol.iterator, {
        value: Array.prototype[Symbol.iterator].bind(arr),
        enumerable: false,
    });
    return arr;
}

/**
 * FileReader stub whose readAsText resolves synchronously (via
 * queueMicrotask) and calls onload/onloadend with { target: { result } }.
 * readAsArrayBuffer uses TextEncoder. app.js uses `new FileReader()` with
 * `onload`/`onerror` + `readAsText`/`readAsArrayBuffer` (see readFile /
 * readFileAsArrayBuffer), which this supports exactly.
 */
function makeFileReaderStub() {
    return class FileReaderStub {
        constructor() {
            this.onload = null;
            this.onerror = null;
            this.onloadend = null;
            this.onloadstart = null;
            this.onprogress = null;
            this.result = null;
            this.error = null;
            this.readyState = 0;
        }

        _finish(result) {
            this.result = result;
            this.readyState = 2;
            const event = { target: { result }, type: 'load' };
            if (typeof this.onload === 'function') this.onload.call(this, event);
            if (typeof this.onloadend === 'function') this.onloadend.call(this, event);
        }

        readAsText(file) {
            const text = file && typeof file._text === 'string'
                ? file._text
                : (file && typeof file.text === 'function' ? null : String(file));
            queueMicrotask(() => {
                if (text !== null) {
                    this._finish(text);
                } else {
                    Promise.resolve(file.text()).then((t) => this._finish(t));
                }
            });
        }

        readAsArrayBuffer(file) {
            const text = file && typeof file._text === 'string' ? file._text : String(file);
            queueMicrotask(() => {
                this._finish(new TextEncoder().encode(text).buffer);
            });
        }

        readAsDataURL(file) {
            const text = file && typeof file._text === 'string' ? file._text : String(file);
            queueMicrotask(() => {
                this._finish('data:application/jsonl;base64,' + Buffer.from(text).toString('base64'));
            });
        }

        abort() {
            this.readyState = 0;
        }
    };
}

/* ------------------------------------------------------------------ */
/* Console capture                                                     */
/* ------------------------------------------------------------------ */

function makeConsoleStub(logs) {
    const record = (level) => (...args) => {
        logs.push({ level, args });
    };
    return {
        log: record('log'),
        info: record('info'),
        warn: record('warn'),
        error: record('error'),
        debug: record('debug'),
        trace: record('trace'),
    };
}

/* ------------------------------------------------------------------ */
/* createAppContext                                                    */
/* ------------------------------------------------------------------ */

/**
 * createAppContext(options = {})
 *
 * Reads presenceUtils.js and app.js from the repo root, creates one vm
 * context with the DOM/storage/timer stubs, runs presenceUtils.js first
 * (so globalThis.PresenceUtils exists), then runs app.js inside a
 * try/catch (capturing boot errors as `bootError`), then captures the
 * class via a second runInContext call.
 *
 * Options:
 *   - fetch: override the default fetch stub.
 *   - withCompressionStreams: opt in to CompressionStream/DecompressionStream
 *     (Node's web streams) so persistence uses the gzip path. Deliberately
 *     OFF by default so persistence uses the deterministic 'json' encoding.
 *
 * Returns { context, sandbox, logs, bootError, PresenceUtils,
 *           createViewer, ... }
 */
function createAppContext(options = {}) {
    const logs = [];
    const presenceUtilsSrc = fs.readFileSync(path.join(REPO_ROOT, 'presenceUtils.js'), 'utf8');
    const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'app.js'), 'utf8');

    const document = makeStubDocument();
    const localStorageStub = makeStorageStub();
    const sessionStorageStub = makeStorageStub();

    const defaultFetch = async () => ({
        ok: true,
        status: 200,
        text: async () => '',
        json: async () => ({}),
    });

    const sandbox = {
        console: makeConsoleStub(logs),
        logs,
        document,
        localStorage: localStorageStub,
        sessionStorage: sessionStorageStub,
        navigator: { userAgent: 'node-test' },
        location: {
            href: 'http://localhost/',
            origin: 'http://localhost',
            search: '',
            hash: '',
            pathname: '/',
        },
        fetch: typeof options.fetch === 'function' ? options.fetch : defaultFetch,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        queueMicrotask,
        requestAnimationFrame: (fn) => setTimeout(() => fn(Date.now()), 0),
        cancelAnimationFrame: (id) => clearTimeout(id),
        performance: { now: () => Date.now() },
        TextEncoder,
        TextDecoder,
        URL,
        structuredClone,
        Blob: typeof Blob !== 'undefined' ? Blob : class BlobStub {
            constructor(parts) { this._parts = parts || []; this.size = 0; }
        },
        File: class FileStub {
            constructor(parts, name) {
                this._text = parts.join('');
                this.name = name;
                this.size = this._text.length;
            }
            text() { return Promise.resolve(this._text); }
            arrayBuffer() { return new TextEncoder().encode(this._text).buffer; }
        },
        FileReader: makeFileReaderStub(),
        makeFile,
        makeFileList,
        Worker: undefined,
        Promise,
        Date,
        Math,
        JSON,
        Buffer,
    };

    // Window-level event handlers (window === sandbox); recorded, never
    // auto-invoked.
    const windowHandlers = new Map();
    sandbox._windowHandlers = windowHandlers;
    sandbox.addEventListener = (type, fn) => {
        if (!windowHandlers.has(type)) windowHandlers.set(type, []);
        windowHandlers.get(type).push(fn);
    };
    sandbox.removeEventListener = (type, fn) => {
        const list = windowHandlers.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx !== -1) list.splice(idx, 1);
    };
    sandbox.dispatchEvent = (event) => {
        const list = (event && event.type && windowHandlers.get(event.type)) || [];
        for (const fn of list.slice()) fn.call(sandbox, event);
        return true;
    };
    sandbox.innerWidth = 1200;
    sandbox.innerHeight = 800;
    sandbox.scrollX = 0;
    sandbox.scrollY = 0;
    sandbox.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} });

    // Self-references.
    sandbox.window = sandbox;
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    sandbox.top = sandbox;
    sandbox.parent = sandbox;

    if (options.withCompressionStreams &&
        typeof globalThis.CompressionStream !== 'undefined' &&
        typeof globalThis.DecompressionStream !== 'undefined') {
        sandbox.CompressionStream = globalThis.CompressionStream;
        sandbox.DecompressionStream = globalThis.DecompressionStream;
        sandbox.Response = typeof Response !== 'undefined' ? Response : globalThis.Response;
    }

    const context = vm.createContext(sandbox);

    // 1) presenceUtils.js first so globalThis.PresenceUtils exists.
    vm.runInContext(presenceUtilsSrc, context, { filename: 'presenceUtils.js' });

    // 2) app.js inside try/catch — capture boot-time errors instead of
    //    failing the harness.
    let bootError = null;
    try {
        vm.runInContext(appSrc, context, { filename: 'app.js' });
    } catch (err) {
        bootError = err;
    }

    // 3) Second runInContext call to capture the class (top-level `class`
    //    declarations are lexical and not attached to globalThis).
    vm.runInContext(
        'globalThis.__appExports = { NestDataViewer: typeof NestDataViewer !== "undefined" ? NestDataViewer : null, ' +
        'getZonedParts: typeof getZonedParts !== "undefined" ? getZonedParts : null, ' +
        'getZoneOffsetMs: typeof getZoneOffsetMs !== "undefined" ? getZoneOffsetMs : null, ' +
        'computeZonedBucket: typeof computeZonedBucket !== "undefined" ? computeZonedBucket : null };',
        context,
        { filename: 'app-exports.js' }
    );

    const appExports = sandbox.__appExports || {};

    /**
     * createViewer() — build a NestDataViewer instance inside the sandbox
     * and return it. Throws if the class was not captured.
     */
    function createViewer() {
        if (!appExports.NestDataViewer) {
            throw new Error('NestDataViewer class not available in sandbox' +
                (bootError ? ' (bootError: ' + bootError.message + ')' : ''));
        }
        return vm.runInContext('new NestDataViewer()', context, { filename: 'create-viewer.js' });
    }

    return {
        context,
        sandbox,
        logs,
        bootError,
        PresenceUtils: sandbox.PresenceUtils || null,
        NestDataViewer: appExports.NestDataViewer || null,
        getZonedParts: appExports.getZonedParts || null,
        getZoneOffsetMs: appExports.getZoneOffsetMs || null,
        computeZonedBucket: appExports.computeZonedBucket || null,
        createViewer,
        document,
        localStorage: localStorageStub,
        sessionStorage: sessionStorageStub,
        makeFile,
        makeFileList,
    };
}

module.exports = {
    createAppContext,
    makeFile,
    makeFileList,
    makeStubElement,
    makeStubDocument,
    makeStorageStub,
    makeFileReaderStub,
};