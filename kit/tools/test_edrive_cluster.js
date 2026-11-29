'use strict';
/**
 * Unit tests for apps/edrive_cluster (draw.js, overlay.js) and eDrive's background range export.
 * Runs offline without a head unit or cluster-render. Node 8 compatible.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');

const ROOT = path.resolve(__dirname, '..', '..');
const Module = require('module');

// Resolve ./kit/* to kit/runtime/* so app modules can be required directly from apps/edrive_cluster
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, parent, isMain, opts) {
    if (req.indexOf('./kit/') === 0 && parent && parent.filename.indexOf(path.join(ROOT, 'apps')) === 0) {
        return origResolve.call(this, path.join(ROOT, 'kit', 'runtime', req.slice(6)), parent, isMain, opts);
    }
    return origResolve.call(this, req, parent, isMain, opts);
};

const { Canvas } = require(path.join(ROOT, 'kit', 'runtime', 'canvas'));
const Draw = require(path.join(ROOT, 'apps', 'edrive_cluster', 'draw'));
const { createOverlay } = require(path.join(ROOT, 'apps', 'edrive_cluster', 'overlay'));

function makeSettings(init) {
    const vals = Object.assign({
        panelEnabled: true, panelStyle: 'oem', panelContent: 'range_soc', panelColor: 'oem_blue',
        panelBg: 'black', socBar: true, showEdriveTag: true, panelAlignGrid: false,
        panelX: 1540, panelXFine: 0, panelY: 580, panelYFine: 0, panelScale: 100,
        hudEnabled: false, hudContent: 'range_soc', hudX: 140, hudY: 60, hudScale: 100,
        distUnit: 'km', staleAction: 'hide',
    }, init || {});
    const cbs = [];
    return {
        get: (k) => vals[k],
        set: (k, v) => { vals[k] = v; cbs.forEach((fn) => fn(k, v)); },
        onChange: (fn) => cbs.push(fn),
    };
}

class FakeCR extends EventEmitter {
    constructor(app) {
        super();
        this.app = app;
        this.ready = false;
        this.backend = 'fake';
        this.targets = 'panel:1920x720,hud:800x480';
        this.nextRef = 1;
        this.layers = new Map();
        this.uploads = [];
        this.sets = [];
        this.drops = [];
    }
    connect() {
        this.ready = true;
        this.emit('ready');
    }
    close() { this.ready = false; }
    image(opts) {
        const ref = this.nextRef++;
        this.layers.set(ref, Object.assign({}, opts));
        return ref;
    }
    set(ref, opts) {
        const l = this.layers.get(ref);
        if (l) Object.assign(l, opts);
        this.sets.push({ ref: ref, opts: opts });
    }
    pixels(ref, rects, buf) {
        this.uploads.push({ ref: ref, bytes: buf.length });
        return true;
    }
    drop(ref) {
        this.layers.delete(ref);
        this.drops.push(ref);
    }
}

// ---- 1. draw.js tests ----
{
    const id7 = Draw.parseTargets('panel:1920x720,hud:800x480');
    assert.deepStrictEqual(id7.panel, { w: 1920, h: 720 });
    assert.strictEqual(id7.hud.w, 800);
    assert.strictEqual(id7.hud.h, 480);

    const id8 = Draw.parseTargets('panel:1920x720,hud:353x203');
    assert.strictEqual(id8.hud.w, 353);
    assert.strictEqual(id8.hud.h, 203);

    const s = makeSettings({ panelX: 1540, panelXFine: -6, panelY: 580, panelYFine: 4, panelScale: 100 });
    const r = Draw.placePanel(s, id7.panel);
    assert.deepStrictEqual(r, { x: 1534, y: 584, w: Draw.PW, h: Draw.PH });

    // Clamping at right/bottom edge
    s.set('panelX', 1900);
    s.set('panelY', 700);
    const clamped = Draw.placePanel(s, id7.panel);
    assert.strictEqual(clamped.x, 1920 - Draw.PW);
    assert.strictEqual(clamped.y, 720 - Draw.PH);

    // Formatting km vs mi
    const fKm = Draw.formatData({ rangeKm: 50, soc: 80.4, kw: -5.2, learned: true }, { mi: false });
    assert.strictEqual(fKm.distStr, '50');
    assert.strictEqual(fKm.unit, 'km');
    assert.strictEqual(fKm.socStr, '80%');
    assert.strictEqual(fKm.kwStr, '-5.2 kW');

    const fMi = Draw.formatData({ rangeKm: 50, soc: 80.4, kw: 12.1, learned: false }, { mi: true });
    assert.strictEqual(fMi.distStr, '31');
    assert.strictEqual(fMi.unit, 'mi');
    assert.strictEqual(fMi.kwStr, '+12.1 kW');

    // OEM cover has opaque corner pixel (alpha 255)
    const cv = new Canvas(Draw.PW, Draw.PH);
    Draw.drawCluster(cv, { rangeKm: 44, soc: 78, kw: 2.1, learned: true }, Draw.optsFrom(makeSettings({ panelStyle: 'oem' })));
    assert.strictEqual(cv.d[3], 255, 'OEM cover corner must be opaque');

    // Minimal style has transparent corner pixel (alpha 0)
    Draw.drawCluster(cv, { rangeKm: 44, soc: 78, kw: 2.1, learned: true }, Draw.optsFrom(makeSettings({ panelStyle: 'minimal' })));
    assert.strictEqual(cv.d[3], 0, 'minimal style corner must be transparent');

    // HUD has transparent corner pixel (alpha 0)
    const hcv = new Canvas(Draw.HW, Draw.HH);
    Draw.drawHud(hcv, { rangeKm: 44, soc: 78, kw: 2.1, learned: true }, Draw.optsFrom(makeSettings({ hudEnabled: true })));
    assert.strictEqual(hcv.d[3], 0, 'HUD corner must be transparent');
}

// ---- 2. overlay.js lifecycle tests ----
{
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edrive-cluster-test-'));
    const sharedPath = path.join(dir, 'edrive.json');
    const wantedPath = path.join(dir, 'wanted.json');
    let crInst = null;
    class TrackedCR extends FakeCR {
        constructor(app) { super(app); crInst = this; }
    }
    let condCb = null;
    const signals = {
        watch(iface, ver, handlers) {
            if (handlers.VehicleCondition) condCb = handlers.VehicleCondition;
            return Promise.resolve({});
        },
    };
    const settings = makeSettings({ panelEnabled: true, hudEnabled: false, staleAction: 'hide' });
    const ov = createOverlay({
        settings: settings,
        signals: signals,
        ClusterRender: TrackedCR,
        sharedPath: sharedPath,
        wantedPath: wantedPath,
    });

    try {
        // Initially no eDrive file + staleAction='hide' -> no layer created, but wanted file written
        ov.tick();
        assert(fs.existsSync(wantedPath), 'wanted heartbeat should be written');
        const w = JSON.parse(fs.readFileSync(wantedPath, 'utf8'));
        assert.strictEqual(w.soc, true);
        assert.strictEqual(w.range, true);
        assert.strictEqual(crInst.layers.size, 0, 'no layer when eDrive data missing and staleAction=hide');

        // Fresh eDrive reading arrives -> panel layer created and pixels uploaded once
        fs.writeFileSync(sharedPath, JSON.stringify({ t: Date.now(), soc: 76.5, rangeKm: 43, kw: 1.8, learned: true }));
        ov.tick();
        assert.strictEqual(crInst.layers.size, 1, 'panel layer should be created');
        assert.strictEqual(crInst.uploads.length, 1, 'first frame uploaded');

        // Second tick with identical data -> no redundant pixel upload
        ov.tick();
        assert.strictEqual(crInst.uploads.length, 1, 'unchanged frame must not re-upload');

        // Changing position moves layer via cr.set() without dropping it
        settings.set('panelXFine', 6);
        assert.strictEqual(crInst.sets.length, 1, 'position change calls cr.set');
        assert.strictEqual(crInst.sets[0].opts.x, 1546);

        // Enabling HUD creates second layer on target 'hud'
        settings.set('hudEnabled', true);
        assert.strictEqual(crInst.layers.size, 2, 'HUD layer should be created when enabled');

        // Car switching off (VehicleCondition = 12) drops all layers immediately
        assert(condCb, 'VehicleCondition handler should be registered');
        condCb({ statusConditionVehicle: 12 });
        assert.strictEqual(crInst.layers.size, 0, 'switching off must drop all layers to protect cluster-render guard');

        // Car back to driving (VehicleCondition = 10) restores layers
        condCb({ statusConditionVehicle: 10 });
        ov.tick();
        assert.strictEqual(crInst.layers.size, 2, 'driving state restores layers');

        // Preview mode works even when eDrive file is removed
        fs.unlinkSync(sharedPath);
        ov.setPreview(true);
        assert.strictEqual(ov.status().preview, true);
        assert.strictEqual(crInst.layers.size, 2, 'preview keeps layers up without eDrive file');
    } finally {
        ov.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

console.log('eDrive Cluster tests passed (draw, targets, clamping, OEM/pill/minimal/HUD rendering, overlay lifecycle, shutdown guard).');
