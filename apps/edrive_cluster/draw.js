'use strict';
/**
 * draw.js - renders the real eDrive range overlay for:
 *   1. The factory instrument cluster (cluster-render target 'panel', 1920x720 on ID7)
 *      - 'oem' style: opaque dark backing covering the pessimistic factory readout
 *      - 'pill' style: floating dark rounded pill with accent border
 *      - 'minimal' style: transparent background with crisp shadowed numerals
 *   2. The windscreen HUD (cluster-render target 'hud', 800x480 on ID7 / 353x203 on ID8)
 *      - transparent background (dark = see-through on the glass), high-contrast numerals
 *
 * Pure Canvas drawing (kit/canvas), Node 8 compatible, no I/O.
 */
const { withAlpha } = require('./kit/canvas');

const PW = 260, PH = 72;   // instrument cluster image buffer size (px)
const HW = 220, HH = 56;   // HUD image buffer size (px)
const KM_MI = 0.621371;

const ID7_PANEL = { w: 1920, h: 720 };
const ID7_HUD = { w: 800, h: 480, baseX: 400, baseY: 240 };

const PALETTES = {
    oem_blue: { accent: '#36b6ff', bright: '#ffffff', dim: '#9eb4c8', regen: '#2fd27a', warn: '#ff9d2e', low: '#ff4b4b' },
    white:    { accent: '#e6eef8', bright: '#ffffff', dim: '#a4b0be', regen: '#2fd27a', warn: '#ff9d2e', low: '#ff4b4b' },
    green:    { accent: '#2fd27a', bright: '#ffffff', dim: '#9ec4b0', regen: '#52f09a', warn: '#ff9d2e', low: '#ff4b4b' },
    amber:    { accent: '#ff9d2e', bright: '#fff2dd', dim: '#c8a378', regen: '#2fd27a', warn: '#ffbe3d', low: '#ff4b4b' },
};

const isNum = (v) => typeof v === 'number' && isFinite(v);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const numOf = (settings, k, d) => {
    const v = Number(settings && settings.get ? settings.get(k) : settings && settings[k]);
    return isFinite(v) ? v : d;
};
const strOf = (settings, k, d) => {
    const v = settings && settings.get ? settings.get(k) : settings && settings[k];
    return v != null ? String(v) : d;
};
const boolOf = (settings, k, d) => {
    const v = settings && settings.get ? settings.get(k) : settings && settings[k];
    return typeof v === 'boolean' ? v : d;
};

/** Parse cluster-render hello targets string (e.g. "panel:1920x720,hud:800x480") -> { panel, hud }. */
function parseTargets(targetsStr) {
    const s = String(targetsStr || '');
    const pm = /(?:^|,)\s*panel:(\d+)x(\d+)/.exec(s);
    const hm = /(?:^|,)\s*hud:(\d+)x(\d+)/.exec(s);
    const panel = pm && Number(pm[1]) >= 200 && Number(pm[2]) >= 100
        ? { w: Number(pm[1]), h: Number(pm[2]) }
        : ID7_PANEL;
    let hud = ID7_HUD;
    if (hm && Number(hm[1]) >= 80 && Number(hm[2]) >= 40) {
        const w = Number(hm[1]), h = Number(hm[2]);
        hud = { w: w, h: h, baseX: Math.round(w / 2), baseY: Math.round(h / 2) };
    }
    return { panel: panel, hud: hud };
}

/** Cluster layer placement in panel scene coordinates, clamped inside the screen. */
function placePanel(settings, scene) {
    const sc = scene || ID7_PANEL;
    const scale = clamp(numOf(settings, 'panelScale', 100), 60, 160) / 100;
    const w = Math.min(sc.w, Math.round(PW * scale));
    const h = Math.min(sc.h, Math.round(PH * scale));
    const x = clamp(Math.round(numOf(settings, 'panelX', 1540) + numOf(settings, 'panelXFine', 0)), 0, Math.max(0, sc.w - w));
    const y = clamp(Math.round(numOf(settings, 'panelY', 580) + numOf(settings, 'panelYFine', 0)), 0, Math.max(0, sc.h - h));
    return { x: x, y: y, w: w, h: h };
}

/** HUD layer placement in HUD scene coordinates, clamped inside the scene. */
function placeHud(settings, scene) {
    const sc = scene || ID7_HUD;
    const fit = Math.min(1, sc.w / HW, sc.h / HH);
    const scale = clamp(numOf(settings, 'hudScale', 100), 60, 140) / 100 * fit;
    const w = Math.min(sc.w, Math.round(HW * scale));
    const h = Math.min(sc.h, Math.round(HH * scale));
    const x = clamp(Math.round(sc.baseX - w / 2 + numOf(settings, 'hudX', 140)), 0, Math.max(0, sc.w - w));
    const y = clamp(Math.round(sc.baseY - h / 2 + numOf(settings, 'hudY', 60)), 0, Math.max(0, sc.h - h));
    return { x: x, y: y, w: w, h: h };
}

/** Extract drawing options from settings. */
function optsFrom(settings) {
    return {
        panelEnabled: boolOf(settings, 'panelEnabled', true),
        panelStyle: strOf(settings, 'panelStyle', 'oem'),
        panelContent: strOf(settings, 'panelContent', 'range_soc'),
        panelColor: strOf(settings, 'panelColor', 'oem_blue'),
        panelBg: strOf(settings, 'panelBg', 'black'),
        socBar: boolOf(settings, 'socBar', true),
        showEdriveTag: boolOf(settings, 'showEdriveTag', true),
        panelAlignGrid: boolOf(settings, 'panelAlignGrid', false),
        hudEnabled: boolOf(settings, 'hudEnabled', false),
        hudContent: strOf(settings, 'hudContent', 'range_soc'),
        mi: strOf(settings, 'distUnit', 'km') === 'mi',
        staleAction: strOf(settings, 'staleAction', 'hide'),
    };
}

/** Format display strings from raw eDrive data { rangeKm, soc, kw, learned }. */
function formatData(data, opts) {
    const mi = !!(opts && opts.mi);
    const hasRange = data && isNum(data.rangeKm);
    const hasSoc = data && isNum(data.soc);
    const hasKw = data && isNum(data.kw);
    const dist = hasRange ? Math.max(0, Math.round(mi ? data.rangeKm * KM_MI : data.rangeKm)) : null;
    const soc = hasSoc ? clamp(Math.round(data.soc), 0, 100) : null;
    const kw = hasKw ? Math.round(data.kw * 10) / 10 : null;
    return {
        hasAny: hasRange || hasSoc,
        dist: dist,
        distStr: dist !== null ? String(dist) : '--',
        unit: mi ? 'mi' : 'km',
        soc: soc,
        socStr: soc !== null ? soc + '%' : '--%',
        kw: kw,
        kwStr: kw !== null ? (kw > 0 ? '+' : '') + kw.toFixed(1) + ' kW' : '',
        learned: !!(data && data.learned),
        demo: !!(data && data.demo),
    };
}

/** Draw a small electric lightning bolt icon at (x, y) with height h. */
function drawBolt(cv, x, y, h, color) {
    const w = h * 0.62;
    cv.triangle([
        [x + w * 0.62, y],
        [x, y + h * 0.56],
        [x + w * 0.48, y + h * 0.56],
    ], color);
    cv.triangle([
        [x + w * 0.38, y + h],
        [x + w, y + h * 0.44],
        [x + w * 0.52, y + h * 0.44],
    ], color);
}

/** Pick accent colour for current SOC (turns amber <= 15%, red <= 8%). */
function socTone(pal, soc) {
    if (soc === null) return pal.dim;
    if (soc <= 8) return pal.low;
    if (soc <= 15) return pal.warn;
    return pal.accent;
}

/**
 * Draw the instrument cluster overlay onto a PW x PH Canvas.
 *   state: { rangeKm, soc, kw, learned, demo }
 *   opts:  optsFrom(settings)
 *   pos:   optional { x, y } shown when alignGrid is on
 */
function drawCluster(cv, state, opts, pos) {
    const o = opts || {};
    const pal = PALETTES[o.panelColor] || PALETTES.oem_blue;
    const f = formatData(state, o);
    const tone = socTone(pal, f.soc);
    const bgHex = o.panelBg === 'kombi' ? '#080b10' : '#000000';
    const style = o.panelStyle || 'oem';
    const content = o.panelContent || 'range_soc';

    // 1. Background
    if (style === 'oem') {
        cv.clear(bgHex);
    } else if (style === 'pill') {
        cv.clear(withAlpha('#000000', 0));
        cv.roundRect(2, 2, PW - 4, PH - 4, 12, withAlpha(bgHex, 0.90));
        cv.strokeRoundRect(2, 2, PW - 4, PH - 4, 12, 1.5, withAlpha(tone, 0.55));
    } else {
        // minimal: fully transparent background
        cv.clear(withAlpha('#000000', 0));
    }

    // 2. Layout: optional bolt icon, primary range figure + unit, optional SOC %, optional kW
    const showBar = o.socBar !== false && style !== 'minimal' && f.soc !== null;
    const baseY = content === 'full' ? 38 : (showBar ? 45 : 49);
    let x = style === 'minimal' ? 8 : 14;

    if (o.showEdriveTag !== false) {
        drawBolt(cv, x, baseY - 27, 26, tone);
        x += 22;
    }

    // Primary range value (shadowed in minimal style for contrast over cluster graphics)
    const rangeSize = content === 'range' ? 40 : 36;
    const unitSize = content === 'range' ? 21 : 19;
    if (style === 'minimal') {
        cv.text(f.distStr, x + 2, baseY + 2, rangeSize, withAlpha('#000000', 0.85), { font: 'bold' });
    }
    const rw = cv.text(f.distStr, x, baseY, rangeSize, pal.bright, { font: 'bold' });
    const ux = x + rw + 5;
    if (style === 'minimal') {
        cv.text(f.unit, ux + 1, baseY + 1, unitSize, withAlpha('#000000', 0.85), { font: 'label' });
    }
    cv.text(f.unit, ux, baseY, unitSize, pal.dim, { font: 'label' });

    // SOC % on the right
    if (content === 'range_soc' || content === 'full') {
        const rx = PW - (style === 'minimal' ? 8 : 14);
        const socSize = content === 'full' ? 24 : 26;
        if (style === 'minimal') {
            cv.text(f.socStr, rx + 1, baseY + 1, socSize, withAlpha('#000000', 0.85), { font: 'bold', align: 'right' });
        }
        cv.text(f.socStr, rx, baseY, socSize, tone, { font: 'bold', align: 'right' });
    }

    // Optional live kW sub-row when content === 'full'
    if (content === 'full') {
        const subY = showBar ? 58 : 63;
        const kwColor = f.kw === null ? pal.dim : (f.kw < -0.2 ? pal.regen : pal.dim);
        const leftTxt = f.kwStr || (f.learned ? 'REAL RANGE' : 'ESTIMATED');
        cv.text(leftTxt, style === 'minimal' ? 8 : 14, subY, 15, kwColor, { font: 'bold' });
        const tag = f.demo ? 'PREVIEW' : (f.learned ? 'LEARNED' : 'CURVE');
        cv.text(tag, PW - (style === 'minimal' ? 8 : 14), subY, 13, withAlpha(pal.dim, 0.8), { font: 'label', align: 'right' });
    }

    // Thin battery bar along the bottom (in oem / pill styles)
    if (showBar) {
        const bx = 14, bw = PW - 28, by = PH - 10, bh = 4;
        cv.roundRect(bx, by, bw, bh, 2, withAlpha('#ffffff', 0.16));
        const fillW = Math.max(4, Math.round(bw * f.soc / 100));
        cv.roundRect(bx, by, fillW, bh, 2, tone);
    }

    // Alignment border & coordinates helper for lining up over the factory reading
    if (o.panelAlignGrid) {
        const c = '#00f0ff';
        cv.strokeRoundRect(1, 1, PW - 2, PH - 2, 2, 2, c);
        cv.line(PW / 2 - 6, 0, PW / 2 + 6, 0, 2, c);
        cv.line(PW / 2 - 6, PH - 1, PW / 2 + 6, PH - 1, 2, c);
        if (pos && isNum(pos.x) && isNum(pos.y)) {
            cv.text(pos.x + ',' + pos.y, PW - 6, 13, 12, c, { font: 'label', align: 'right' });
        }
    }
    return cv;
}

/**
 * Draw the windscreen HUD overlay onto a HW x HH Canvas.
 * Dark/black pixels are see-through on the BMW HUD glass, so background is alpha 0.
 */
function drawHud(cv, state, opts, bg) {
    const o = opts || {};
    const pal = PALETTES[o.panelColor] || PALETTES.oem_blue;
    const f = formatData(state, o);
    const tone = socTone(pal, f.soc);
    const content = o.hudContent || 'range_soc';

    cv.clear(bg || withAlpha('#000000', 0));

    const baseY = content === 'full' ? 32 : 39;
    let x = 8;
    drawBolt(cv, x, baseY - 24, 23, tone);
    x += 20;

    const rw = cv.text(f.distStr, x, baseY, 32, '#ffffff', { font: 'bold' });
    cv.text(f.unit, x + rw + 4, baseY, 17, '#c8d6e5', { font: 'label' });

    if (content === 'range_soc' || content === 'full') {
        cv.text(f.socStr, HW - 8, baseY, 22, tone, { font: 'bold', align: 'right' });
    }
    if (content === 'full' && f.kwStr) {
        const kwColor = f.kw < -0.2 ? pal.regen : '#c8d6e5';
        cv.text(f.kwStr, x, 51, 14, kwColor, { font: 'bold' });
    }
    return cv;
}

/** Content key for skipping redundant pixel uploads when nothing visible changed. */
function frameKey(state, opts, pos, which) {
    const f = formatData(state, opts);
    const parts = [
        which, f.distStr, f.unit, f.socStr, f.kwStr, f.learned ? 1 : 0, f.demo ? 1 : 0,
        opts.panelColor, opts.mi ? 1 : 0,
    ];
    if (which === 'panel') {
        parts.push(opts.panelStyle, opts.panelContent, opts.panelBg, opts.socBar ? 1 : 0, opts.showEdriveTag ? 1 : 0, opts.panelAlignGrid ? 1 : 0);
        if (opts.panelAlignGrid && pos) parts.push(pos.x, pos.y);
    } else {
        parts.push(opts.hudContent);
    }
    return parts.join('|');
}

module.exports = {
    PW, PH, HW, HH, PALETTES,
    parseTargets, placePanel, placeHud, optsFrom, formatData,
    drawCluster, drawHud, frameKey,
};
