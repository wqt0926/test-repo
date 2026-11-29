'use strict';
/**
 * eDrive Cluster - brings eDrive's learned real-world electric range onto the
 * BMW factory instrument cluster (and optionally the windscreen HUD) via cluster-render.
 *
 * Autostarts with the car (background()): connects to cluster-render and requests
 * live SOC + learned range from apps/edrive (/tmp/mgu-edrive.json). Opening the app
 * on the iDrive screen shows a live cluster preview, alignment helper, and settings.
 */
const mgu = require('./kit/mgu');
const { Canvas, withAlpha } = require('./kit/canvas');
const { setImage } = require('./kit/record');
const G = require('./kit/gauges');
const Draw = require('./draw');
const { createOverlay } = require('./overlay');

const W = 1600, H = 520;
const IMG_PANEL = 1, IMG_HUD = 2;
const PAGES = ['Cluster', 'HUD & Setup'];
const GO = '#2fd27a';

function background(bg) {
    const overlay = createOverlay({
        settings: bg.settings,
        log: bg.log,
        signals: bg.signals,
    });
    return { overlay: overlay };
}

mgu.run({
    background: background,
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const overlay = (ctx.background && ctx.background.overlay)
            || createOverlay({ settings: settings, log: log, signals: ctx.signals });

        let page = 0;
        const previewPanelCv = new Canvas(Draw.PW, Draw.PH);
        const previewHudCv = new Canvas(Draw.HW, Draw.HH);

        function updateButtons() {
            ui.text('BTN_TEST', overlay.isPreview() ? 'Stop preview' : 'Preview on cluster');
            ui.text('BTN_GRID', settings.get('panelAlignGrid') ? 'Hide border' : 'Align border');
        }

        ui.onClick('BTN_TEST', () => {
            overlay.setPreview(!overlay.isPreview());
            updateButtons();
            return render();
        });
        ui.onClick('BTN_GRID', () => {
            settings.set('panelAlignGrid', !settings.get('panelAlignGrid'));
            updateButtons();
            return render();
        });
        ui.onClick('BTN_PAGE', () => {
            page = (page + 1) % PAGES.length;
            return render();
        });
        ctx.onTab((i) => { page = i % PAGES.length; return render(); });
        settings.onChange(() => { updateButtons(); });
        updateButtons();

        /** Draw a schematic of the 1920x720 Live Cockpit cluster with the overlay's live position. */
        function drawClusterMap(cv, t, x, y, w, h, st) {
            const sc = st.scenes.panel;
            const r = st.panel.rect;
            const sx = w / sc.w, sy = h / sc.h;

            // Cluster bezel & dark background
            cv.roundRect(x, y, w, h, 14, '#06080d');
            cv.strokeRoundRect(x, y, w, h, 14, 1.5, withAlpha(t.dim, 0.35));

            // Schematic BMW Live Cockpit left speedo & right eDrive power arc
            const cy = y + h * 0.56, rad = h * 0.36;
            cv.arc(x + w * 0.16, cy, rad - 8, rad, 130, 290, withAlpha(t.dim, 0.28));
            cv.arc(x + w * 0.84, cy, rad - 8, rad, 250, 410, withAlpha('#36b6ff', 0.32));
            cv.text('0', x + w * 0.16, cy + 8, 22, withAlpha(t.dim, 0.35), { align: 'center', font: 'bold' });
            cv.text('eDRIVE', x + w * 0.84, cy + 8, 16, withAlpha('#36b6ff', 0.45), { align: 'center', font: 'bold' });

            // Overlay rectangle scaled onto the schematic
            const ox = Math.round(x + r.x * sx);
            const oy = Math.round(y + r.y * sy);
            const ow = Math.max(18, Math.round(r.w * sx));
            const oh = Math.max(10, Math.round(r.h * sy));
            const active = settings.get('panelEnabled') !== false;
            const fill = active ? withAlpha('#36b6ff', 0.25) : withAlpha(t.dim, 0.15);
            const stroke = active ? '#36b6ff' : t.dim;
            cv.roundRect(ox, oy, ow, oh, 4, fill);
            cv.strokeRoundRect(ox, oy, ow, oh, 4, 2, stroke);
            cv.text('OVERLAY', ox + ow / 2, Math.max(y + 18, oy - 6), 14, stroke, { align: 'center', font: 'bold' });

            // Dimensions footer
            cv.text(sc.w + ' x ' + sc.h + '  ·  pos ' + r.x + ', ' + r.y + '  ·  size ' + r.w + ' x ' + r.h,
                x + w / 2, y + h - 12, 16, t.dim, { align: 'center', font: 'label' });
        }

        function renderClusterPage(cv, t, st, o) {
            const sample = st.data || (st.preview ? null : { rangeKm: 46, soc: 82, kw: 3.4, learned: true, demo: true });
            const f = Draw.formatData(sample, o);

            // Left panel: Cluster schematic + live overlay close-up
            G.panel(cv, t, 24, 44, 920, 468, 'Instrument cluster placement');
            drawClusterMap(cv, t, 48, 102, 872, 232, st);

            // Actual rendered overlay preview (2x scaled)
            Draw.drawCluster(previewPanelCv, sample, o, st.panel.rect);
            setImage(IMG_PANEL, Draw.PW, Draw.PH, previewPanelCv.d);
            const px = 48, py = 354, pw = 520, ph = 144;
            cv.roundRect(px - 2, py - 2, pw + 4, ph + 4, 8, '#141922');
            cv.image(IMG_PANEL, px, py, pw, ph);
            cv.strokeRoundRect(px - 2, py - 2, pw + 4, ph + 4, 8, 1, withAlpha(t.dim, 0.35));

            // Legend beside close-up
            const lx = 592;
            cv.text('ACTUAL PIXELS (2x)', lx, 376, 17, t.dim, { font: 'bold', spacing: 1 });
            cv.text('Style: ' + (o.panelStyle === 'oem' ? 'OEM opaque cover' : o.panelStyle === 'pill' ? 'Floating pill' : 'Transparent'), lx, 408, 20, t.text);
            cv.text('Readout: ' + (o.panelContent === 'range' ? 'Range only' : o.panelContent === 'full' ? 'Range + % + kW' : 'Range + %'), lx, 436, 20, t.text);
            cv.text('Border: ' + (o.panelAlignGrid ? 'ON (aligning)' : 'OFF'), lx, 464, 20, o.panelAlignGrid ? '#00f0ff' : t.dim);
            cv.text(st.preview ? 'Sending preview to cluster' : (st.source.fresh ? 'Live from eDrive' : 'Preview only (eDrive idle)'), lx, 492, 18, st.source.fresh ? GO : t.warn);

            // Right panel: Live telemetry & connection status
            G.panel(cv, t, 968, 44, 608, 468, 'Live status');

            // Big real range readout
            cv.text('REAL ELECTRIC RANGE', 992, 114, 18, t.dim, { font: 'bold', spacing: 1 });
            cv.text(f.distStr + ' ' + f.unit, 992, 178, 58, st.source.fresh || st.preview ? t.text : t.dim, { font: 'bold' });
            cv.text(f.socStr, 1548, 178, 42, '#36b6ff', { font: 'bold', align: 'right' });

            cv.fillRect(992, 198, 560, 1, t.tick);

            const rows = [
                ['eDrive source', st.source.fresh ? (st.source.data && st.source.data.learned ? 'Learned model' : 'Temp curve') : (st.source.error || 'Waiting for eDrive'), st.source.fresh ? GO : t.warn],
                ['Last update', st.source.ageMs != null ? Math.round(st.source.ageMs / 1000) + ' s ago' : '--', st.source.fresh ? t.text : t.dim],
                ['cluster-render', st.connected ? ('Connected (' + (st.backend || 'ok') + ')') : 'Not running (install from MGU Store)', st.connected ? GO : t.warn],
                ['Cluster layer', !o.panelEnabled ? 'Disabled in Settings' : st.panel.disabled ? 'Disabled by guard' : st.panel.active ? ('Shown (' + (st.panel.state || 'active') + ')') : 'Standby', st.panel.active ? GO : t.dim],
                ['HUD layer', !o.hudEnabled ? 'Off (enable in Settings)' : st.hud.disabled ? 'Disabled by guard' : st.hud.active ? ('Shown (' + (st.hud.state || 'active') + ')') : 'Standby', st.hud.active ? GO : t.dim],
                ['Position', 'X ' + st.panel.rect.x + '  ·  Y ' + st.panel.rect.y + '  (' + settings.get('panelScale') + '%)', t.text],
            ];
            let ry = 236;
            rows.forEach(([label, val, col]) => {
                cv.text(label, 992, ry, 20, t.dim, { font: 'bold' });
                cv.text(val, 1548, ry, 20, col, { align: 'right', font: 'label' });
                ry += 42;
            });
        }

        function renderHudPage(cv, t, st, o) {
            const sample = st.data || { rangeKm: 46, soc: 82, kw: -4.2, learned: true, demo: true };

            // Left panel: HUD preview
            G.panel(cv, t, 24, 44, 740, 468, 'Windscreen HUD preview');
            Draw.drawHud(previewHudCv, sample, o, '#04060a');
            setImage(IMG_HUD, Draw.HW, Draw.HH, previewHudCv.d);
            const hx = 134, hy = 154, hw = 440, hh = 112;
            cv.roundRect(hx - 16, hy - 16, hw + 32, hh + 32, 12, '#04060a');
            cv.strokeRoundRect(hx - 16, hy - 16, hw + 32, hh + 32, 12, 1, withAlpha(t.dim, 0.35));
            cv.image(IMG_HUD, hx, hy, hw, hh);

            cv.text('HUD: ' + (o.hudEnabled ? 'ENABLED' : 'OFF (enable in Settings)'), 48, 340, 24, o.hudEnabled ? GO : t.dim, { font: 'bold' });
            cv.text('Scene: ' + st.scenes.hud.w + ' x ' + st.scenes.hud.h + '  ·  Layer: ' + st.hud.rect.x + ', ' + st.hud.rect.y + ' (' + st.hud.rect.w + ' x ' + st.hud.rect.h + ')', 48, 378, 20, t.text);
            cv.text('Black pixels are transparent on the windscreen glass.', 48, 418, 19, t.dim);
            cv.text('Disable HUD here if you prefer Redline or BMW nav alone.', 48, 448, 19, t.dim);

            // Right panel: Alignment guide
            G.panel(cv, t, 788, 44, 788, 468, 'How to replace the factory reading');
            const steps = [
                '1. Install cluster-render from MGU Store and keep eDrive installed.',
                '2. Press "Preview on cluster" and "Align border" on the bar below.',
                '3. Open Settings -> Cluster position and move Cluster X / Y (coarse',
                '   then fine) until the cyan box sits directly over BMW\'s range.',
                '4. Pick "OEM cover (opaque)" and "Pure black" or "KOMBI dark" so',
                '   the factory number underneath is completely masked.',
                '5. Turn "Align border" off and stop Preview — the app autostarts',
                '   every drive and hides itself if eDrive has no fresh reading.',
            ];
            let sy = 128;
            steps.forEach((line) => {
                cv.text(line, 812, sy, 21, t.text, { font: 'label' });
                sy += 44;
            });
        }

        function render() {
            const t = ctx.theme();
            const st = overlay.status();
            const o = Draw.optsFrom(settings);
            const cv = ctx.canvas(W, H).clear(t.bg);
            if (page === 0) renderClusterPage(cv, t, st, o);
            else renderHudPage(cv, t, st, o);
            G.frame(cv, t, PAGES, page, [st.preview && { text: 'PREVIEW' }, !st.connected && { text: 'NO CLUSTER-RENDER' }]);
            return ui.image('MAIN_GFX', cv);
        }

        ctx.loop('MAIN', 2, render);
        render().then(() => log.info('first frame done')).catch((e) => log.warn('first render: ' + e));
    },
});
