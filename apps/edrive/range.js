'use strict';
/**
 * range.js - what this car uses on electric power, learned from its own driving.
 *
 *   driving:    % of charge per km (engine off, climate draw taken out), last LEARN_KM km - overall
 *               and per speed band (SPEED_BANDS: faster = more per km); a band with little driving
 *               leans on the overall value. The range uses the band of your current pace.
 *   climate:    climate control + on-board electrics, % of charge per HOUR: heating when cold,
 *               A/C when hot. Learned per outside-temperature band (BANDS) from standing /
 *               creeping with the engine off; until there is 15 minutes of it in a band the
 *               typical draw for the temperature (AUX_KW) is used, from an hour on only its own.
 *               With climate control OFF (the car says so) only the on-board electrics draw:
 *               learned the same way, but in one bucket (st.base, no bands), typical BASE_KW.
 *               With the A/C on as well, its own bands (st.acAux), typical AUX_KW + AC_KW.
 *               climate = 'ac' / true / false / null (not known: as on, the way it was before).
 *               Climate on while DRIVING teaches its draw too: what the stretch used above the same
 *               speed band with the climate off (st.driveOff) - so the heating's draw is learned
 *               from normal driving, not only from standing.
 *   engine:     with the engine running the whole stretch, the battery's own use per km and speed
 *               band (st.engineUse; negative = the engine charges it). Kept apart: it never goes
 *               into the electric values above.
 *   comfort:    seat and steering-wheel heating (kW, estimated in main.js from their levels): on
 *               with or without the climate, so taken out of every stretch before it teaches
 *               anything, and added back for the range.
 *   speed:      typical speed of electric driving, stops in traffic included (up to STOP_H after
 *               moving; longer is parking): the climate draw costs range by the hour, so per km it
 *               is draw / speed (more of it in slow traffic)
 *
 * Range per % = 1 / total use per km in the climate state now (see TOTAL_KM; the pace's speed band on top), plus
 * seat heating per hour / speed. Before 5 km of total use: 1 / (driving % per km at the pace + (climate + comfort
 * % per hour) / pace).
 * The state is a plain object (persisted by the app): { learn: {km, pct}, drive: {band: {km, pct}},
 * driveOff: {band: {km, pct}}, aux / acAux: {band: {h, pct}}, base: {h, pct}, evSpeed: {km, h},
 * tot: { all / on / off: {km, pct} } }. Older entries fade out (each total is scaled down past its limit).
 */
const LEARN_KM = 60;             // electric driving remembered for the use per km
const AUX_H = 2;                 // hours of climate draw remembered per temperature band
const SPEED_H = 3;               // hours of electric driving remembered for the typical speed
const BANDS = [-5, 5, 15, 25];   // outside-temperature bands (°C)
const STOP_H = 5 / 60;           // standing this long after moving still counts as a stop in traffic
const SPEED_BANDS = [35, 60, 85, 110];   // km/h: city / town / country / fast / motorway
const BAND_KM = 60;              // km remembered per speed band
const BAND_PRIOR_KM = 15;        // a band's own value counts fully from about this much driving in it
/** Typical climate control + on-board draw (kW) by outside temperature: [°C, kW]. */
const AUX_KW = [[-10, 3.0], [0, 2.2], [10, 1.0], [18, 0.5], [24, 0.5], [30, 1.2], [38, 2.0]];
/** Typical on-board draw (kW) with climate control off: control units, screens, pumps, fans. */
const BASE_KW = 0.3;
/** Typical extra draw (kW) of the A/C compressor by outside temperature: [°C, kW] (cold: dehumidifying). */
const AC_KW = [[0, 0.5], [10, 0.8], [18, 1.0], [25, 1.5], [35, 2.5]];
/**
 * The climate's draw costs range by the hour; per km it is draw / speed. That speed (the typical electric speed,
 * leaning a quarter on the pace now) is never taken under this floor in km/h: in a car park or a jam the A/C made
 * every remaining km pay for its hours (2026-11-29, iX3: half the range gone with the A/C on).
 */
const AUX_V_MIN = 20;
/** A learned climate draw counts up to this many times the typical one for the temperature (a sanity cap). */
const AUX_CAP = 2.5;
/** Standing: a charge rising more than this (%) between two readings is charging, not a draw; less is noise. */
const STAND_RISE = 0.3;
/** Learned climate draws from before 2.12 were biased high (see learn()): dropped once, relearned. */
const AUX_V = 2;
/*
 * Total use: what the car really used per km, everything in (driving, climate, on-board, stops in traffic), as a
 * trip computer's kWh / 100 km - over the last TOTAL_KM km, and apart with the climate on / off over the last
 * STATE_KM km each. The range divides by this, not by driving + climate-kW / speed added back together: that sum
 * moved with every error in either part and with the pace twice (the speed band and the climate's hours per km),
 * and its climate-off / on swing came from a typical draw rather than the car's own (2026-11-30, iX3).
 * A climate state with little driving leans on the overall figure (STATE_PRIOR_KM), shifted by the climate's
 * learned or typical draw but never by more than CLIMATE_SHARE of it; learned, the two may differ by at most
 * STATE_SPREAD (the car's own data: winter heating can cost a third).
 */
const TOTAL_KM = 100, STATE_KM = 60, STATE_PRIOR_KM = 20, CLIMATE_SHARE = 0.2, STATE_SPREAD = 0.35;
/** The pace's effect on the total: the speed band's driving use against the overall one, within these. */
const PACE_FACTOR = [0.85, 1.3];
const stateOf = (climate) => (climate === false ? 'off' : climate === true || climate === 'ac' ? 'on' : null);

const isNum = (v) => typeof v === 'number' && isFinite(v);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const speedBandOf = (kmh) => { let i = 0; while (i < SPEED_BANDS.length && kmh >= SPEED_BANDS[i]) i++; return 'v' + i; };
const bandOf = (tC) => { let i = 0; while (i < BANDS.length && tC >= BANDS[i]) i++; return 'b' + i; };
const fade = (o, k, max) => { if (o[k] > max) { const f = max / o[k]; Object.keys(o).forEach((x) => { o[x] *= f; }); } };

function curve(c, tC) {
    const t = clamp(isNum(tC) ? tC : 15, c[0][0], c[c.length - 1][0]);
    let i = 0;
    while (i < c.length - 2 && t > c[i + 1][0]) i++;
    const f = (t - c[i][0]) / (c[i + 1][0] - c[i][0]);
    return c[i][1] + (c[i + 1][1] - c[i][1]) * f;
}
const auxKwTypical = (tC) => curve(AUX_KW, tC);
const acKwTypical = (tC) => curve(AC_KW, tC);

// with the engine on, the battery's own change per km is at most this (the engine charging it hard in
// slow traffic is ~1.5 %/km); more comes from standing / creeping, where "per km" means nothing
const ENGINE_MAX_PCT_KM = 3;

class RangeModel {
    constructor(st) {
        this.st = st; this.stoodH = Infinity;
        // the % per km limits below are for a plug-in hybrid's battery (~12 kWh, ~0.12 kWh per %): a bigger battery
        // uses fewer % per km for the same driving, so main.js sets scale = 0.12 / kWh per % on a fully electric car
        // (74 kWh: 0.16). 1 = the limits as they are.
        this.scale = 1;
        // learned before 2.1: stretches of standing with the engine charging counted too (e.g. +18 %/km)
        const A = st.engineAll;
        if (A && A.km > 0 && Math.abs(A.pct / A.km) > ENGINE_MAX_PCT_KM) { delete st.engineAll; delete st.engineUse; }
        // learned before 2.12: the climate draw while driving was summed from stretches clipped at 0, so the noise
        // of the charge reading (0.1 % steps every few seconds) only ever added - several kW where 1 was drawn - and
        // the same too-high draw was taken out of the driving use per km. With climate bands learned the old way, the
        // bands go and the driving use is kept but light (about 10 km overall, BAND_PRIOR_KM per band) to relearn soon.
        if (st.auxV !== AUX_V && (st.aux || st.acAux)) {
            delete st.aux; delete st.acAux;
            const light = (o, km) => { if (o && o.km > km) { const f = km / o.km; o.km *= f; o.pct *= f; } };
            light(st.learn, 10);
            if (st.drive) Object.keys(st.drive).forEach((k) => light(st.drive[k], BAND_PRIOR_KM));
        }
        st.auxV = AUX_V;
    }

    /**
     * % per km for driving alone, once there is enough of it (>= 5 km and 2 %); else null. With a
     * speed (km/h): that speed band's own value, leaning on the overall one while it has little driving.
     */
    drivePctPerKm(kmh) {
        const L = this.st.learn, s = this.scale;
        if (!L || L.km < 5 || L.pct < 2 * s) return null;
        const a = L.pct / L.km;
        if (!(a > 0.7 * s && a < 10 * s)) return null;
        const b = isNum(kmh) && kmh > 3 && this.st.drive && this.st.drive[speedBandOf(kmh)];
        if (!b || !(b.km > 0.5)) return a;
        const own = b.pct / b.km;
        if (!(own > 0.7 * s && own < 15 * s)) return a;
        const w = b.km / (b.km + BAND_PRIOR_KM);
        return own * w + a * (1 - w);
    }

    /** The same, from driving with the climate OFF only (for learning the climate draw while driving). */
    driveOffPctPerKm(kmh) {
        const b = this.st.driveOff && this.st.driveOff[speedBandOf(kmh)];
        if (!b || b.km < 3) return null;
        const a = b.pct / b.km;
        return a > 0.7 * this.scale && a < 15 * this.scale ? a : null;
    }

    /**
     * What is learned per speed band: [{ band: 'v0', from, to, km, pctPerKm, engineKm, enginePctPerKm }]
     * (Energy page). enginePctPerKm: the battery's use with the engine running (negative = charging).
     */
    bands() {
        const edges = [0].concat(SPEED_BANDS, [null]);
        return edges.slice(0, -1).map((from, i) => {
            const b = this.st.drive && this.st.drive['v' + i], e = this.st.engineUse && this.st.engineUse['v' + i];
            return { band: 'v' + i, from, to: edges[i + 1], km: b ? b.km : 0, pctPerKm: b && b.km > 0.5 ? b.pct / b.km : null,
                engineKm: e ? e.km : 0, enginePctPerKm: e && e.km > 1 ? e.pct / e.km : null };
        });
    }

    /**
     * One stretch with the engine running throughout: the battery's use (% of charge, negative = it
     * charged) over km at its speed. Learned per speed band, apart from electric driving.
     */
    learnEngine(used, h, km) {
        // a real drive only: at least 300 m at 10 km/h or more on average, and a plausible change
        if (!isNum(used) || !(h > 0) || km < 0.3 || km / h < 10 || Math.abs(used / km) > ENGINE_MAX_PCT_KM) return;
        const E = this.st.engineUse || (this.st.engineUse = {}), band = speedBandOf(km / h);
        const b = E[band] || (E[band] = { km: 0, pct: 0 });
        b.km += km; b.pct += used;
        fade(b, 'km', BAND_KM);
        const A = this.st.engineAll || (this.st.engineAll = { km: 0, pct: 0 });
        A.km += km; A.pct += used;
        fade(A, 'km', LEARN_KM);
    }

    /** Battery use with the engine on at kmh: % per km (negative = charging), or null until learned. */
    enginePctPerKm(kmh) {
        const A = this.st.engineAll;
        if (!A || A.km < 2) return null;
        const all = A.pct / A.km, b = isNum(kmh) && this.st.engineUse && this.st.engineUse[speedBandOf(kmh)];
        if (!b || !(b.km > 0.5)) return all;
        const w = b.km / (b.km + BAND_PRIOR_KM);
        return (b.pct / b.km) * w + all * (1 - w);
    }

    /**
     * Climate + on-board draw at tC: { rate (% per hour), learned, climate }. kwhPerPct: kWh in 1 %
     * today. climate false: the on-board electrics only.
     */
    auxRate(tC, kwhPerPct, climate) {
        if (climate === false) {
            const typ = BASE_KW / kwhPerPct, b = this.st.base;
            if (!b || b.h < 0.25) return { rate: typ, learned: false, climate };
            const w = Math.min(1, b.h), own = Math.max(0, b.pct / b.h);
            return { rate: own * w + typ * (1 - w), learned: true, climate };
        }
        const ac = climate === 'ac', bands = ac ? this.st.acAux : this.st.aux;
        const typ = (auxKwTypical(tC) + (ac ? acKwTypical(tC) : 0)) / kwhPerPct;
        const b = isNum(tC) && bands && bands[bandOf(tC)];
        if (!b || b.h < 0.25) return { rate: typ, learned: false, climate };
        const w = Math.min(1, b.h), own = clamp(b.pct / b.h, 0, typ * AUX_CAP);
        return { rate: own * w + typ * (1 - w), learned: true, climate };
    }

    /** Typical speed of electric driving in km/h (35 until there is 6 minutes of it). */
    evSpeed() {
        const v = this.st.evSpeed;
        return v && v.h >= 0.1 ? clamp(v.km / v.h, 12, 110) : 35;
    }

    /** One stretch into the total use (% of charge, seat heating taken out, over km): overall and its climate state's. */
    addTotal(used, km, climate) {
        if (!isNum(used) || !(km >= 0)) return;
        const T = this.st.tot || (this.st.tot = {});
        const add = (key, max) => { const o = T[key] || (T[key] = { km: 0, pct: 0 }); o.km += km; o.pct += used; fade(o, 'km', max); };
        add('all', TOTAL_KM);
        const s = stateOf(climate);           // 'mixed' / not known: the overall figure only
        if (s) add(s, STATE_KM);
    }

    /**
     * Total use in % per km with the climate in this state (see TOTAL_KM), or null before 5 km of it. kwhPerPct and tC
     * for the climate's draw while a state has little driving of its own.
     */
    totalPctPerKm(climate, tC, kwhPerPct) {
        const T = this.st.tot, s = this.scale;
        if (!T || !T.all || T.all.km < 5) return null;
        const all = T.all.pct / T.all.km;
        if (!(all > 0.7 * s && all < 10 * s)) return null;
        const state = stateOf(climate);
        if (!state || !(kwhPerPct > 0)) return all;
        const on = T.on ? T.on.km : 0, off = T.off ? T.off.km : 0, shareOn = on + off > 0 ? on / (on + off) : 0.5;
        // the climate's own share of the total (learned draw, else typical), per km at the typical speed, bounded
        const onClimate = climate === 'ac' ? 'ac' : true;
        const dRate = Math.max(0, this.auxRate(tC, kwhPerPct, onClimate).rate - this.auxRate(tC, kwhPerPct, false).rate);
        const delta = Math.min(CLIMATE_SHARE * all, dRate / Math.max(AUX_V_MIN, this.evSpeed()));
        const prior = state === 'on' ? all + delta * (1 - shareOn) : all - delta * shareOn;
        const o = T[state];
        if (!o || !(o.km > 0.5)) return prior;
        const own = o.pct / o.km;
        if (!(own > 0.5 * s && own < 12 * s)) return prior;
        const w = o.km / (o.km + STATE_PRIOR_KM);
        return clamp(own * w + prior * (1 - w), all * (1 - STATE_SPREAD), all * (1 + STATE_SPREAD));
    }

    /**
     * One stretch between two charge readings with the engine off throughout: used % of charge
     * (regen makes it smaller), over h hours and km, at tC outside. Standing / creeping teaches the
     * climate draw, driving the use per km (the climate draw meanwhile taken out) and the speed.
     * climate: on / off throughout (true / false), not known (null), or 'mixed' (switched during
     * the stretch: measured climate energy still permits use-per-km learning).
     */
    /** Optional raw speed buckets and climate-only kWh let live pack energy replace SOC deltas without double-counting auxiliaries. */
    learn(used, h, km, tC, kwhPerPct, climate, comfortKw, speeds, climateKwh) {
        if (!isNum(used) || !(h > 0) || !(kwhPerPct > 0)) return;
        const st = this.st, mixed = climate === 'mixed';
        const baseAux = this.auxRate(tC, kwhPerPct, false).rate;
        const auxUsed = (hours, climateEnergy) => isNum(climateEnergy)
            ? baseAux * hours + climateEnergy / kwhPerPct
            : this.auxRate(tC, kwhPerPct, climate).rate * hours;
        // seat / steering-wheel heating: on with or without the climate - not part of what is learned
        if (isNum(comfortKw) && comfortKw > 0 && kwhPerPct > 0) used -= comfortKw * h / kwhPerPct;
        if (km < 0.05) {
            // charge rising: not a draw. (A small rise is the reading's noise and is summed like a drop, else
            // only the drops would count and the draw would come out too high.)
            if (used < -STAND_RISE || (!isNum(tC) && climate !== false)) return;
            if (!mixed) {
                let b;
                if (climate === false) b = st.base || (st.base = { h: 0, pct: 0 });
                else {
                    const key = climate === 'ac' ? 'acAux' : 'aux', bands = st[key] || (st[key] = {});
                    b = bands[bandOf(tC)] || (bands[bandOf(tC)] = { h: 0, pct: 0 });
                }
                b.h += h;
                b.pct += isNum(climateKwh) && climate !== false ? auxUsed(h, climateKwh) : used;
                fade(b, 'h', AUX_H);
            }
            // a stop in traffic is part of the trip's time (its climate draw is too); parking is not
            this.stoodH += h;
            if (this.stoodH <= STOP_H && st.evSpeed) { st.evSpeed.h += h; fade(st.evSpeed, 'h', SPEED_H); }
            // and part of the trip's total use, as a trip computer counts it
            if (this.stoodH <= STOP_H) this.addTotal(used, 0, climate);
            return;
        }
        this.stoodH = 0;
        this.addTotal(used, km, climate);
        const learnDriving = !mixed || isNum(climateKwh);
        if (learnDriving) {
            const net = used - auxUsed(h, climateKwh), L = st.learn || (st.learn = { km: 0, pct: 0 });
            L.km += km; L.pct += net;
            fade(L, 'km', LEARN_KM);
            const samples = speeds && Object.keys(speeds).length
                ? Object.keys(speeds).map((band) => ({ band, sample: speeds[band] }))
                : [{ band: speedBandOf(km / h), sample: { km, h, totalKwh: (used + (comfortKw || 0) * h / kwhPerPct) * kwhPerPct,
                    comfortKwh: (comfortKw || 0) * h, climateKwh, climateKnown: isNum(climateKwh) } }];
            samples.forEach(({ band, sample }) => {
                if (!sample || !(sample.km > 0) || !(sample.h > 0) || !isNum(sample.totalKwh)) return;
                const sampleClimate = sample.climateKnown ? sample.climateKwh : null;
                const sampleUsed = sample.totalKwh / kwhPerPct;
                const sampleComfort = isNum(sample.comfortKwh) ? sample.comfortKwh / kwhPerPct
                    : (comfortKw || 0) * sample.h / kwhPerPct;
                const sampleNet = sampleUsed - sampleComfort - auxUsed(sample.h, sampleClimate);
                const D = st.drive || (st.drive = {}), b = D[band] || (D[band] = { km: 0, pct: 0 });
                b.km += sample.km; b.pct += sampleNet;
                fade(b, 'km', BAND_KM);
                if (climate === false) {
                    // the same speed with the climate off: the yardstick for the climate's draw while driving
                    const O = st.driveOff || (st.driveOff = {}), o = O[band] || (O[band] = { km: 0, pct: 0 });
                    o.km += sample.km; o.pct += sampleNet;
                    fade(o, 'km', BAND_KM);
                } else if ((climate === true || climate === 'ac') && isNum(tC)) {
                    const key = climate === 'ac' ? 'acAux' : 'aux', bands = st[key] || (st[key] = {});
                    const c = bands[bandOf(tC)] || (bands[bandOf(tC)] = { h: 0, pct: 0 });
                    if (sample.climateKnown) {
                        c.h += sample.h;
                        c.pct += Math.max(0, baseAux * sample.h + sample.climateKwh / kwhPerPct);
                        fade(c, 'h', AUX_H);
                    } else {
                        // what it used above the climate-off yardstick, summed with its sign: a stretch is a few
                        // seconds and the reading moves in steps, so stretches fall either side of the yardstick.
                        // Clipping each at 0 kept only the ones above: 6.6 kW learned where 1.1 kW was drawn
                        // (2026-11-29, iX3). The sum is clipped when read (auxRate).
                        const off = this.driveOffPctPerKm(sample.km / sample.h);
                        if (off !== null) {
                            c.h += sample.h; c.pct += sampleUsed - sampleComfort - off * sample.km;
                            fade(c, 'h', AUX_H);
                        }
                    }
                }
            });
        }
        const v = st.evSpeed || (st.evSpeed = { km: 0, h: 0 });
        v.km += km; v.h += h;
        fade(v, 'h', SPEED_H);
    }

    /**
     * Range for `use` % of usable charge at tC: { kpp (km per %), mid, noAux (range without the
     * climate draw), climateKm (range the climate costs above the on-board draw), comfortKm (range seat /
     * steering-wheel heating cost), aux, pace, perKm (driving % per km at the pace) } - or null before
     * driving is learned. climate: see auxRate(). pace: km/h now (null: the typical speed). comfortKw:
     * seat / steering-wheel heating now.
     */
    range(use, tC, kwhPerPct, climate, pace, comfortKw) {
        const typical = this.evSpeed();
        const v = isNum(pace) && pace > 3 ? clamp(0.25 * pace + 0.75 * typical, 8, 150) : typical;
        const a = this.drivePctPerKm(v);
        const aux = this.auxRate(tC, kwhPerPct, climate), off = this.auxRate(tC, kwhPerPct, false);
        const comfort = isNum(comfortKw) && comfortKw > 0 ? comfortKw / kwhPerPct : 0;
        // the hourly draws per km at the speed the rest of the charge is driven at, never under AUX_V_MIN: a jam
        // or a car park now doesn't make every remaining km pay for an hour of A/C
        const av = Math.max(AUX_V_MIN, v);
        const r = (k) => (isNum(use) ? use * k : null);
        // the total use, once learned: what the car really used per km in this climate state, the pace's speed band
        // (its driving use against the overall one) on top
        const total = this.totalPctPerKm(climate, tC, kwhPerPct);
        if (total !== null) {
            const overall = this.drivePctPerKm(null);
            const f = a && overall ? clamp(a / overall, PACE_FACTOR[0], PACE_FACTOR[1]) : 1;
            const kppOf = (t, c) => 1 / (t * f + c / av);
            const kpp = kppOf(total, comfort);
            const tOff = climate === false ? total : this.totalPctPerKm(false, tC, kwhPerPct);
            return {
                kpp, mid: r(kpp), noAux: isNum(use) && a ? use / a : null, aux, pace: v, perKm: a || total * f, total: true,
                climateKm: climate === false || !isNum(use) || tOff === null ? 0 : Math.max(0, r(kppOf(tOff, comfort)) - r(kpp)),
                comfortKm: isNum(use) ? r(kppOf(total, 0)) - r(kpp) : null,
            };
        }
        if (!a) return null;
        const kppAt = (auxRate, c) => 1 / (a + (auxRate + c) / av);
        const kpp = kppAt(aux.rate, comfort);
        return {
            kpp, mid: r(kpp), noAux: isNum(use) ? use / a : null, aux, pace: v, perKm: a,
            climateKm: climate === false || !isNum(use) ? 0 : Math.max(0, r(kppAt(off.rate, comfort)) - r(kpp)),
            comfortKm: isNum(use) ? r(kppAt(aux.rate, 0)) - r(kpp) : null,
        };
    }
}

/**
 * The measured power against the charge level (fully electric, live power learning): the power's kWh over kWh per %
 * should match the % the charge level dropped. st.powerChk sums both until the level has dropped PCHK_PCT %, then
 * st.powerFit = their ratio. powerTrusted(st): no ratio yet, or within PCHK_TOL of 1 (a capacity or health estimate
 * that far off would scale every learned % per km by it: the charge level teaches then). Returns the new ratio when
 * one was measured (null: not a number), else undefined.
 */
const PCHK_PCT = 5, PCHK_TOL = 0.25;
function powerCheck(st, dropPct, kwh, kwhPerPct) {
    if (!(kwhPerPct > 0)) return undefined;
    const c = st.powerChk && isNum(st.powerChk.kwh) && isNum(st.powerChk.pct) ? st.powerChk : (st.powerChk = { kwh: 0, pct: 0 });
    if (isNum(dropPct)) c.pct += dropPct;
    if (isNum(kwh)) c.kwh += kwh;
    if (c.pct < PCHK_PCT) return undefined;
    const r = c.kwh / kwhPerPct / c.pct;
    st.powerFit = isNum(r) ? Math.round(r * 1000) / 1000 : null;
    st.powerChk = { kwh: 0, pct: 0 };
    return st.powerFit;
}
const powerTrusted = (st) => !isNum(st.powerFit) || Math.abs(st.powerFit - 1) <= PCHK_TOL;

module.exports = { RangeModel, curve, powerCheck, powerTrusted, PCHK_PCT, PCHK_TOL, auxKwTypical, acKwTypical, bandOf, speedBandOf, LEARN_KM, AUX_KW, BASE_KW, AC_KW, SPEED_BANDS };
