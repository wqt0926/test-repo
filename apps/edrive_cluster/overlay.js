'use strict';
/**
 * overlay.js - drives the eDrive range layers on cluster-render ('panel' and optional 'hud').
 *
 * Works in both background() (autostart with the car) and start() (when the user opens the
 * configuration screen): a single instance is shared so there is never a duplicate socket.
 *
 * Safety rules (matching apps/redline/hud.js):
 *   - Never throws an uncaught error (MainApp's CorruptAppsHandler uninstalls crashing apps).
 *   - Drops layers when VehicleCondition reports the car is off (<= 5) or switching off (12),
 *     and never creates new layers while starting (8) or off, so cluster-render's mapping guard
 *     never strikes at switch-off.
 *   - Only uploads RGBA pixels when the rendered content actually changes.
 */
const fs = require('fs');
const { Canvas } = require('./kit/canvas');
const Car = require('./kit/car');
const Draw = require('./draw');

let ClusterRender = null;
try { ClusterRender = require('./cluster_render_client').ClusterRender; } catch (e) { /* logged at start */ }

const SHARED = '/tmp/mgu-edrive.json';
const WANTED = '/tmp/mgu-edrive-wanted.json';
const STALE_MS = 25000;      // eDrive background polls every 10 s; keep reading valid for 25 s
const WANTED_MS = 2000;      // refresh wanted heartbeat every 2 s (eDrive checks < 5 s)
const TICK_MS = 500;         // 2 Hz check (pixels only sent when content changes)

const isNum = (v) => typeof v === 'number' && isFinite(v);
const asBuffer = (u8) => Buffer.from(u8.buffer, u8.byteOffset, u8.length);
const rectKey = (r) => (r ? r.x + ',' + r.y + ',' + r.w + ',' + r.h : '');

/** Sample reading used while "Preview on cluster" is active so the user can align the cover easily. */
function demoSample() {
    const s = (Date.now() / 1000) % 60;
    return {
        rangeKm: Math.round(46 - (s % 6) * 0.4),
        soc: Math.round((82 - (s % 6) * 0.3) * 10) / 10,
        kw: +(3.8 + Math.sin(s / 3) * 6.5).toFixed(1),
        learned: true,
        demo: true,
        t: Date.now(),
    };
}

function createOverlay(opts) {
    const settings = opts.settings;
    const log = opts.log || { info: () => {}, warn: () => {}, error: () => {} };
    const signals = opts.signals;
    const CR = opts.ClusterRender || ClusterRender;
    const sharedPath = opts.sharedPath || SHARED;
    const wantedPath = opts.wantedPath || WANTED;
    const socketPath = opts.socketPath;

    let cr = null;
    let scenes = Draw.parseTargets('');
    let condition = null;
    let conditionKnown = true;
    let preview = false;
    let stopped = false;
    let lastWantedAt = 0;

    // Live eDrive reading
    const source = { data: null, ageMs: null, fresh: false, error: null };

    // Per-target state ('panel' and 'hud')
    const targets = {
        panel: { ref: 0, state: '', holder: '', disabled: false, rect: '', key: '', cv: new Canvas(Draw.PW, Draw.PH) },
        hud:   { ref: 0, state: '', holder: '', disabled: false, rect: '', key: '', cv: new Canvas(Draw.HW, Draw.HH) },
    };

    const safe = (name, fn) => function () {
        try { return fn.apply(this, arguments); }
        catch (e) { log.warn('overlay ' + name + ': ' + (e && e.message || e)); return undefined; }
    };

    const holdOff = () => !conditionKnown || (isNum(condition) && (condition <= 5 || condition === 8 || condition === 12));
    const switchingOff = () => isNum(condition) && (condition <= 5 || condition === 12);
    const targetPaused = (t) => t.disabled || t.state === 'parked' || t.state === 'waiting' || t.state === 'unavailable';

    function dropLayer(which) {
        const t = targets[which];
        if (!t.ref) return;
        if (cr) { try { cr.drop(t.ref); } catch (e) { /* closing */ } }
        t.ref = 0;
        t.rect = '';
        t.key = '';
    }

    function readSource() {
        const now = Date.now();
        try {
            const raw = fs.readFileSync(sharedPath, 'utf8');
            const d = JSON.parse(raw);
            if (d && isNum(d.t)) {
                source.data = d;
                source.ageMs = Math.max(0, now - d.t);
                source.fresh = source.ageMs < STALE_MS && (isNum(d.rangeKm) || isNum(d.soc));
                source.error = null;
                return;
            }
        } catch (e) {
            source.error = e && e.code === 'ENOENT' ? 'waiting for eDrive' : (e && e.message || 'read error');
        }
        if (source.data && isNum(source.data.t)) {
            source.ageMs = Math.max(0, now - source.data.t);
            source.fresh = source.ageMs < STALE_MS && (isNum(source.data.rangeKm) || isNum(source.data.soc));
        } else {
            source.ageMs = null;
            source.fresh = false;
        }
    }

    function writeWanted(o) {
        const now = Date.now();
        if (now - lastWantedAt < WANTED_MS) return;
        lastWantedAt = now;
        const wantsPower = (o.panelEnabled && o.panelContent === 'full') || (o.hudEnabled && o.hudContent === 'full');
        const payload = JSON.stringify({ t: now, soc: true, range: true, power: wantsPower });
        try {
            fs.writeFileSync(wantedPath + '.tmp', payload, { mode: 0o644 });
            try { fs.chmodSync(wantedPath + '.tmp', 0o644); } catch (e) { /* windows */ }
            fs.renameSync(wantedPath + '.tmp', wantedPath);
        } catch (e) { /* /tmp unavailable on dev host */ }
    }

    function syncTarget(which, enabled, o, dataToShow) {
        const t = targets[which];
        const off = switchingOff();
        const shouldShow = enabled && !off && (dataToShow !== null || o.staleAction === 'dash');
        if (!shouldShow) {
            dropLayer(which);
            return;
        }
        if (!cr || !cr.ready) return;
        if (targetPaused(t)) {
            t.key = '';
            return;
        }
        const rect = which === 'panel' ? Draw.placePanel(settings, scenes.panel) : Draw.placeHud(settings, scenes.hud);
        const rk = rectKey(rect);

        if (!t.ref) {
            if (holdOff()) return;
            const iw = which === 'panel' ? Draw.PW : Draw.HW;
            const ih = which === 'panel' ? Draw.PH : Draw.HH;
            t.ref = cr.image({
                target: which,
                klass: 'overlay',
                z: which === 'panel' ? 20 : 10,
                x: rect.x, y: rect.y, w: rect.w, h: rect.h,
                iw: iw, ih: ih,
                fps: 2,
            });
            t.rect = rk;
            t.key = '';
            log.info(which + ': layer created at ' + rect.x + ',' + rect.y + ' ' + rect.w + 'x' + rect.h);
        } else if (rk !== t.rect) {
            cr.set(t.ref, rect);
            t.rect = rk;
        }

        const key = Draw.frameKey(dataToShow, o, rect, which);
        if (key === t.key) return;
        if (which === 'panel') Draw.drawCluster(t.cv, dataToShow, o, rect);
        else Draw.drawHud(t.cv, dataToShow, o);
        if (cr.pixels(t.ref, null, asBuffer(t.cv.d))) t.key = key;
    }

    const tick = safe('tick', () => {
        if (stopped) return;
        const o = Draw.optsFrom(settings);
        const anyOn = o.panelEnabled || o.hudEnabled;
        if (anyOn && !switchingOff()) writeWanted(o);
        readSource();

        const dataToShow = preview ? demoSample() : (source.fresh ? source.data : null);
        syncTarget('panel', o.panelEnabled, o, dataToShow);
        syncTarget('hud', o.hudEnabled, o, dataToShow);
    });

    function connect() {
        if (!CR) {
            log.warn('cluster_render_client not available');
            return;
        }
        cr = new CR('edrive_cluster', socketPath);
        cr.on('ready', safe('ready', () => {
            scenes = Draw.parseTargets(cr.targets);
            log.info('connected to cluster-render (' + (cr.backend || '?') + ', targets: ' + (cr.targets || 'default') + ')');
            targets.panel.key = '';
            targets.hud.key = '';
            tick();
        }));
        cr.on('disconnected', safe('disconnected', () => {
            log.warn('cluster-render disconnected, reconnecting');
            targets.panel.key = '';
            targets.hud.key = '';
        }));
        cr.on('target', safe('target', (name, state, holder, reason, guideDisabled, disabled) => {
            const t = targets[name];
            if (!t) return;
            t.state = state || '';
            t.holder = holder || '';
            t.disabled = !!disabled;
            if (disabled) log.warn(name + ': disabled by cluster-render guard (' + (reason || '') + ')');
        }));
        cr.on('refused', safe('refused', (op, ref, reason) => {
            log.warn('cluster-render refused ' + op + ' ref=' + ref + ': ' + reason);
        }));
        cr.connect();
    }

    if (signals && signals.watch) {
        Promise.resolve(signals.watch('de.bmw.infrastructure.VehicleCondition', '1', {
            VehicleCondition: safe('condition', (v) => {
                const raw = v && v.statusConditionVehicle;
                const n = Car.conditionOf(raw);
                if (n !== undefined) {
                    condition = n;
                    conditionKnown = true;
                    if (switchingOff()) {
                        dropLayer('panel');
                        dropLayer('hud');
                    }
                } else if (raw !== undefined && raw !== null) {
                    conditionKnown = false;
                }
            }),
        }, log)).catch(() => { /* optional signal */ });
    }

    connect();
    const timer = setInterval(tick, TICK_MS);
    if (settings && settings.onChange) settings.onChange(() => tick());

    function stop() {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        dropLayer('panel');
        dropLayer('hud');
        if (cr) { try { cr.close(); } catch (e) { /* ok */ } cr = null; }
    }
    process.on('exit', () => { try { dropLayer('panel'); dropLayer('hud'); } catch (e) { /* ok */ } });

    return {
        tick: tick,
        stop: stop,
        setPreview(on) { preview = !!on; tick(); },
        isPreview() { return preview; },
        status() {
            return {
                connected: !!(cr && cr.ready),
                backend: cr ? cr.backend : '',
                scenes: scenes,
                source: Object.assign({}, source),
                data: preview ? demoSample() : (source.fresh ? source.data : null),
                preview: preview,
                condition: condition,
                panel: { active: !!targets.panel.ref, state: targets.panel.state, disabled: targets.panel.disabled, rect: Draw.placePanel(settings, scenes.panel) },
                hud:   { active: !!targets.hud.ref, state: targets.hud.state, disabled: targets.hud.disabled, rect: Draw.placeHud(settings, scenes.hud) },
            };
        },
    };
}

module.exports = { createOverlay, demoSample, SHARED, WANTED };
