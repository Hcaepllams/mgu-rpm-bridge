'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { telemetry, serial, subscribe, watchTheme } = require('./mgu-rpm-feeder');

const ratios = [1700, 1080, 760, 590, 480, 400, 335, 300];
const tolerances = [20, 15, 10, 6, 5, 4, 3, 3];

function firmwareTable(table, prevSpeed, prevRpm) {
    // protocol.c sends the RPM word and scales throttle. 0x08002ed4 decodes both.
    return line => {
        const [, rpmField, speedField, , , , , throttleField] = line.trim().split(' ');
        const word = Math.floor(Number(rpmField) * 4 + 0.5);
        const rpm = word === 0x3fff || word === 0xffff ? 0 : (word >>> 2) & 0x3fff;
        const speedByte = Number(speedField) & 0xff;
        const speed = speedByte === 255 || speedByte === 0 ? 1 : speedByte;
        const throttle = Math.floor(Number(throttleField) * 255 / 100 + 0.5);
        const q = Math.floor((10 * rpm >>> 0) / speed);
        let g = 0;
        while (g < 8) {
            const lower = Math.floor((ratios[g] * (100 - tolerances[g]) >>> 0) / 100);
            const upper = Math.floor((ratios[g] * (100 + tolerances[g]) >>> 0) / 100);
            if (q > lower && (g === 0 || q < upper)) break;
            ++g;
        }
        if (speed === 1) table = 0;
        else if ((speed > prevSpeed || rpm < prevRpm) && g !== 8 && throttle !== 0 && throttle !== 255) table = g;
        prevSpeed = speed;
        prevRpm = rpm;
        return table;
    };
}

const samples = [];
const data = telemetry(message => samples.push(message));
assert.strictEqual(data.line(0), null);
data.receive('statusEngineSpeed2', { actualValueRPMEngineCrankshaft: 65535 }, 0);
assert.strictEqual(data.line(0), null);
data.receive('statusEngineSpeed2', { actualValueRPMEngineCrankshaft: 12001 }, 0);
data.receive('statusCarSpeed2', { speedVehicleCentreOfGravity: 6401 }, 0);
data.receive('statusEngineTemperature', {
    temperatureEngineDrive: 138, temperatureEngineOilDrive: 153
}, 0);
data.receive('AngleAcceleratorPedal', {
    actualValueAngleAcceleratorPedal: 2001, qualifierActualValueAngleAcceleratorPedal: 1
}, 0);
assert.strictEqual(data.line(0), 'T 3000.25 50 42 90 0 105 50.025 120\n');
data.receive('statusEngineTemperature', {
    temperatureEngineDrive: 255, temperatureEngineOilDrive: 168
}, 1);
data.receive('AngleAcceleratorPedal', {
    actualValueAngleAcceleratorPedal: 4000,
    qualifierActualValueAngleAcceleratorPedal: 'SIGNALWERT_IST_GUELTIG_UND_ABGESICHERT_UND_PLAUSIBILISIERT'
}, 1);
assert.strictEqual(data.line(1), 'T 3000.25 51 42 90 0 120 99 120\n');
data.receive('AngleAcceleratorPedal', {
    actualValueAngleAcceleratorPedal: 4000, qualifierActualValueAngleAcceleratorPedal: 6
}, 2);
assert.strictEqual(data.line(2), 'T 3000.25 51 42 90 0 120 1 120\n');
assert.strictEqual(data.line(6002), 'T 0 2 0 90 0 120 1 120\n');
assert.strictEqual(data.line(60002), 'T 0 2 0 90 0 90 1 120\n');
assert.deepStrictEqual(samples.filter(message => message.startsWith('SOME/IP first')).map(message => message.split(' | ')[0]), [
    'SOME/IP first rpm=3000.25', 'SOME/IP first speed=100.015625',
    'SOME/IP first coolant=90', 'SOME/IP first oil=105', 'SOME/IP first throttle=50.025'
]);
assert.strictEqual(samples[0], 'SOME/IP first rpm=3000.25 | rpm=3000.25 oil=null speed=null serial=closed');
assert.strictEqual(samples[2], 'start sweep: skipped (vehicle moving) | rpm=3000.25 oil=null speed=100.015625 serial=closed');
console.log('feeder: exact SOME/IP scaling, qualifier, unavailable and stale samples passed');

function testTelemetry(ready = true, logPath) {
    const messages = [];
    const t = telemetry(message => messages.push(message), () => ready, logPath);
    const rawRpm = (value, now) => t.receive('statusEngineSpeed2', { actualValueRPMEngineCrankshaft: value }, now);
    return {
        ready: value => { ready = value; },
        rpm: (value, now) => rawRpm(value * 4, now),
        rawRpm,
        speed: (value, now) => t.receive('statusCarSpeed2', { speedVehicleCentreOfGravity: value * 64 }, now),
        oil: (value, now) => t.receive('statusEngineTemperature', { temperatureEngineOilDrive: value + 48 }, now),
        setTheme: t.setTheme,
        line: t.line,
        output: (now, field = 1) => Number(t.line(now).split(' ')[field]),
        logs: prefix => messages.filter(message => message.startsWith(prefix)).map(message => message.split(' | ')[0])
    };
}

function testOfflineRegressions() {
    {
        const t = testTelemetry();
        t.rpm(0, 0);
        t.output(20000);
        t.rpm(850, 21000);
        assert.strictEqual(t.output(22199), 850);
        assert.strictEqual(t.output(22200), 1000);
        assert.strictEqual(t.output(23100), 7000);
        assert(t.output(24399) > 850);
        assert.strictEqual(t.output(24400), 850);
    }
    {
        const t = testTelemetry();
        t.rpm(0, 0);
        t.rpm(350, 2000);
        t.rpm(260, 2050);
        t.rpm(850, 2100);
        assert.strictEqual(t.output(3300), 1000);
    }
    {
        const t = testTelemetry();
        t.oil(35, 0);
        t.rpm(2500, 30000);
        assert.strictEqual(t.output(30000), 2500);
        assert.strictEqual(t.output(30000, 6), 35);
        t.rpm(2500, 60000);
        assert.strictEqual(t.output(60000), 2500);
        assert.strictEqual(t.output(60001), 2500);
    }
    {
        const t = testTelemetry(false);
        t.rpm(900, 0);
        assert.strictEqual(t.output(999), 900);
        t.ready(true);
        assert.strictEqual(t.output(1000), 900);
        t.speed(0, 1100);
        assert.strictEqual(t.output(1599), 900);
        assertSweep(t, 1600, 900);
        t.rpm(900, 12000);
        t.speed(0, 12000);
        assert.strictEqual(t.output(12000), 900);

        const speedFirst = testTelemetry(false);
        speedFirst.rpm(900, 0);
        speedFirst.speed(0, 100);
        assert.strictEqual(speedFirst.output(100), 900);
        speedFirst.ready(true);
        assert.strictEqual(speedFirst.output(1000), 900);
        assert.strictEqual(speedFirst.output(1500), 1000);
    }
    {
        const t = testTelemetry(false);
        t.rpm(0, 0);
        t.rpm(850, 100);
        assert.strictEqual(t.output(100), 850);
        t.ready(true);
        assert.strictEqual(t.output(3100), 850);
        assert.strictEqual(t.output(4299), 850);
        t.rpm(850, 4299);
        assertSweep(t, 4300, 850);

        const tooLate = testTelemetry(false);
        tooLate.rpm(0, 0);
        tooLate.rpm(850, 100);
        assert.strictEqual(tooLate.output(3101), 850);
        assert.strictEqual(tooLate.output(4300), 850);
        tooLate.rpm(850, 4300);
        tooLate.ready(true);
        assertSweep(tooLate, 4400, 850);

        const opensEarly = testTelemetry(false);
        opensEarly.rpm(0, 0);
        opensEarly.rpm(850, 100);
        opensEarly.ready(true);
        assert.strictEqual(opensEarly.output(900), 850);
        assert.strictEqual(opensEarly.output(2099), 850);
        assertSweep(opensEarly, 2100, 850);

        const tooHigh = testTelemetry(false);
        tooHigh.rpm(0, 0);
        tooHigh.rpm(850, 100);
        tooHigh.rpm(3500, 200);
        tooHigh.ready(true);
        tooHigh.rpm(900, 300);
        assert.strictEqual(tooHigh.output(300), 900);
    }
    console.log('feeder: quiet engine-off, cranking dips, oil freshness and delayed serial regressions passed');
}

function assertSweep(t, start, live) {
    for (const [elapsed, expected] of [[0, 1000], [450, 4000], [900, 7000], [1100, 7000],
        [1200, 7000], [1700, (7000 + live) / 2], [2200, live], [2300, live]]) {
        assert.strictEqual(t.output(start + elapsed), expected, `${elapsed} ms into sweep`);
    }
}

function testSweep() {
    const ignition = testTelemetry();
    ignition.rpm(0, 0);
    assert.strictEqual(ignition.output(0), 0);
    ignition.rpm(850, 100);
    assert.strictEqual(ignition.output(100), 850);
    assert.strictEqual(ignition.output(1299), 850);
    assertSweep(ignition, 1300, 850);
    assert.deepStrictEqual(ignition.logs('start sweep:'), [
        'start sweep: delayed 1200 ms (ignition)', 'start sweep: started', 'start sweep: completed'
    ]);

    const stationary = testTelemetry();
    stationary.speed(0, 0);
    stationary.rpm(900, 0);
    assert.strictEqual(stationary.output(0), 900);
    assert.strictEqual(stationary.output(499), 900);
    assertSweep(stationary, 500, 900);
    stationary.rpm(900, 11000);
    assert.strictEqual(stationary.output(11000), 900);
    assert.deepStrictEqual(stationary.logs('start sweep:'), [
        'start sweep: delayed 500 ms (boot)', 'start sweep: started', 'start sweep: completed'
    ]);

    const onSpeedBoundary = testTelemetry();
    onSpeedBoundary.rpm(450, 0);
    assert.strictEqual(onSpeedBoundary.output(0), 450);
    onSpeedBoundary.speed(2, 5);
    assert.strictEqual(onSpeedBoundary.output(5), 450);
    assert.strictEqual(onSpeedBoundary.output(505), 1000);

    const moving = testTelemetry(false);
    moving.rpm(2500, 0);
    assert.strictEqual(moving.output(0), 2500);
    moving.speed(40, 5);
    assert.strictEqual(moving.output(5), 2500);
    moving.ready(true);
    moving.speed(0, 10);
    moving.rpm(900, 10);
    assert.strictEqual(moving.output(510), 900);
    assert.deepStrictEqual(moving.logs('start sweep:'), ['start sweep: skipped (vehicle moving)']);

    const startsMoving = testTelemetry();
    startsMoving.rpm(900, 0);
    startsMoving.speed(0, 0);
    startsMoving.speed(40, 499);
    assert.strictEqual(startsMoving.output(500), 900);
    assert.deepStrictEqual(startsMoving.logs('start sweep:'), [
        'start sweep: delayed 500 ms (boot)', 'start sweep: skipped (vehicle moving)'
    ]);

    const lateSpeed = testTelemetry();
    lateSpeed.rpm(900, 0);
    lateSpeed.speed(0, 6001);
    assert.strictEqual(lateSpeed.output(6001), 0);
    lateSpeed.rpm(900, 7000);
    assert.strictEqual(lateSpeed.output(7500), 1000);

    const hardThrottle = testTelemetry();
    hardThrottle.rpm(0, 0);
    hardThrottle.oil(20, 0);
    hardThrottle.rpm(850, 100);
    assert.strictEqual(hardThrottle.output(1300), 1000);
    assert.strictEqual(hardThrottle.output(1750), 4000);
    hardThrottle.rpm(3600, 1751);
    assert.strictEqual(hardThrottle.output(1751), 3600);
    hardThrottle.rpm(2500, 1752);
    assert.strictEqual(hardThrottle.output(1752), 2500);
    assert.strictEqual(hardThrottle.output(3500), 2500);
    assert.deepStrictEqual(hardThrottle.logs('start sweep:'), [
        'start sweep: delayed 1200 ms (ignition)', 'start sweep: started', 'start sweep: aborted at 3600 RPM'
    ]);

    const changingRpm = testTelemetry();
    changingRpm.rpm(0, 0);
    changingRpm.oil(20, 0);
    changingRpm.rpm(850, 100);
    changingRpm.rpm(2500, 300);
    assert.strictEqual(changingRpm.output(1299), 2500);
    assert.strictEqual(changingRpm.output(1300), 1000);
    changingRpm.rpm(2500, 2999);
    assert.strictEqual(changingRpm.output(3000), 4750);
    changingRpm.rpm(850, 3499);
    assert.strictEqual(changingRpm.output(3500), 850);

    const cooldown = testTelemetry();
    cooldown.rpm(0, 0);
    cooldown.rpm(850, 100);
    assert.strictEqual(cooldown.output(1300), 1000);
    cooldown.rpm(0, 7000);
    cooldown.rpm(850, 10000);
    assert.strictEqual(cooldown.output(11200), 850, 'cooldown below 10000 ms');
    cooldown.rpm(0, 11300);
    cooldown.rpm(850, 14299);
    assert.strictEqual(cooldown.output(14299), 850, 'off below 3000 ms');
    cooldown.rpm(300, 14300);
    cooldown.rpm(350, 17300);
    cooldown.rpm(850, 17301);
    assert.strictEqual(cooldown.output(18501), 1000);
    cooldown.rpm(300, 21000);
    cooldown.rpm(850, 41000);
    assert.strictEqual(cooldown.output(42200), 1000, 'rearm after a stale nonzero engine-off sample');

    const firstOff = testTelemetry();
    firstOff.rpm(300, 0);
    firstOff.rpm(850, 999);
    assert.strictEqual(firstOff.output(999), 850);
    firstOff.rpm(300, 1000);
    firstOff.rpm(850, 2000);
    assert.strictEqual(firstOff.output(3200), 1000);
    console.log('feeder: start sweep timing, live descent, rolling restart, hard throttle and rearm passed');
}

function testMissingRpmAndDelayCancellation() {
    for (const missing of [65535, NaN, null]) {
        const t = testTelemetry();
        t.rpm(0, 0);
        t.rpm(850, 100);
        assertSweep(t, 1300, 850);
        t.rpm(900, 13000);
        const off = missing === null ? 19001 : 13001;
        assert.strictEqual(t.output(off - 1), 900);
        if (missing !== null) t.rawRpm(missing, off);
        assert.strictEqual(t.output(off), 0);
        if (missing !== null) t.rawRpm(missing, off + 2999);
        assert.strictEqual(t.output(off + 2999), 0);
        assert.strictEqual(t.logs('engine off:').length, 1);
        if (missing === null) assert.strictEqual(t.output(off + 4000), 0);
        else t.rawRpm(missing, off + 4000);
        assert.strictEqual(t.logs('engine off:').length, 2);
        const ignition = off + 4001;
        t.rpm(900, ignition);
        assert.strictEqual(t.output(ignition), 900);
        assert.strictEqual(t.output(ignition + 1199), 900);
        assertSweep(t, ignition + 1200, 900);
    }

    for (const [rpm, reason] of [[3600, 'RPM too high'], [0, 'engine stopped']]) {
        const t = testTelemetry();
        t.rpm(0, 0);
        t.rpm(900, 100);
        assert.strictEqual(t.output(100), 900);
        t.rpm(rpm, 500);
        assert.strictEqual(t.output(500), rpm);
        t.rpm(900, 600);
        assert.strictEqual(t.output(1300), 900);
        assert.strictEqual(t.output(3500), 900);
        assert.deepStrictEqual(t.logs('start sweep:'), [
            'start sweep: delayed 1200 ms (ignition)', `start sweep: skipped (${reason})`
        ]);
    }
    console.log('feeder: invalid and silent RPM rearm, complete delayed sweeps and delay cancellation passed');
}

function testWarmup() {
    const warmup = testTelemetry();
    warmup.speed(40, 0);
    warmup.rpm(3750.25, 0);
    const latch = firmwareTable(7, 254, 3750);
    let now = 0;
    for (const [oil, table] of [[null, 3], [20, 0], [49, 0], [50, 1], [67, 1], [68, 2],
        [84, 2], [85, 3], [100, 3]]) {
        if (oil !== null) warmup.oil(oil, now);
        const first = warmup.line(now);
        const second = warmup.line(now + 34);
        for (const frame of [first, second]) {
            const [, rpm, , , , , temperature] = frame.trim().split(' ').map(Number);
            assert.strictEqual(rpm, 3750.25, `${oil} C`);
            assert.strictEqual(temperature, oil === null ? 90 : oil);
        }
        latch(first);
        assert.strictEqual(latch(second), table, `${oil} C`);
        now += 68;
    }
    assert.deepStrictEqual(warmup.logs('oil warm-up:'), [
        'oil warm-up: table 0', 'oil warm-up: table 1', 'oil warm-up: table 2', 'oil warm-up: skin table'
    ]);

    const oilAge = testTelemetry();
    oilAge.setTheme('frame_zero');
    oilAge.speed(40, 0);
    oilAge.rpm(2500, 0);
    assert.strictEqual(oilAge.output(0), 2500);
    oilAge.oil(20, 0);
    oilAge.rpm(2500, 59966);
    const agedLatch = firmwareTable(7, 254, 2500);
    agedLatch(oilAge.line(59966));
    assert.strictEqual(agedLatch(oilAge.line(60000)), 0);
    agedLatch(oilAge.line(60001));
    assert.strictEqual(agedLatch(oilAge.line(60035)), 7);
    oilAge.oil(20, 60036);
    agedLatch(oilAge.line(60036));
    assert.strictEqual(agedLatch(oilAge.line(60070)), 0);
    oilAge.oil(207, 60071);
    agedLatch(oilAge.line(60071));
    assert.strictEqual(agedLatch(oilAge.line(60105)), 7);
    assert.deepStrictEqual(oilAge.logs('oil warm-up:'), [
        'oil warm-up: table 0', 'oil warm-up: skin table',
        'oil warm-up: table 0', 'oil warm-up: skin table'
    ]);

    for (const [oil, theme, hot, restore] of [[40, 'stock', 3, 0], [60, 'cyber', 4, 1],
        [80, 'mecha', 5, 2], [85, 'mecha_02', 6, 6], [null, 'frame_zero', 7, 7]]) {
        const t = testTelemetry();
        t.setTheme(theme);
        if (oil !== null) t.oil(oil, 0);
        t.rpm(0, 0);
        t.rpm(1200, 100);
        const sweepLatch = firmwareTable(0, 254, 1200);
        sweepLatch(t.line(1300));
        assert.strictEqual(sweepLatch(t.line(1334)), hot);
        assert.strictEqual(sweepLatch(t.line(2200)), hot);
        sweepLatch(t.line(3500));
        const real = t.line(3534);
        assert.strictEqual(sweepLatch(real), restore);
        assert(real.startsWith('T 1200 '));
    }
    console.log('feeder: three warm-up tables, unscaled RPM, oil expiry and sweep table handoff passed');
}

function testShiftLights() {
    const limits = [
        [900, 1100, 1300, 1500, 2750, 3050, 3300, 3550, 3800],
        [950, 1200, 1500, 1800, 3700, 4100, 4450, 4800, 5200],
        [1000, 1350, 1700, 2050, 4400, 4850, 5300, 5750, 6200],
        [1000, 1400, 1800, 2200, 4900, 5450, 6000, 6500, 7000]
    ];
    const loads = [0, 12, 22, 32, 42, 52, 62, 72, 82, 95];
    const lights = (t, now) => {
        const fields = t.line(now).trim().split(' ').map(Number);
        return [fields[3], fields[8]];
    };
    const themes = ['stock', 'cyber', 'mecha', 'mecha_02', 'frame_zero'];
    for (let table = 0; table < 8; ++table) {
        const t = testTelemetry();
        t.speed(40, 0);
        t.setTheme(themes[Math.max(0, table - 3)]);
        t.oil([49, 50, 68][table] || 85, 0);
        const baseIat = [120, 120, 120, 120, 0, 40, 120, 80][table];
        t.rpm(0, 0);
        assert.deepStrictEqual(lights(t, 0), [0, baseIat]);
        limits[Math.min(table, 3)].forEach((rpm, index) => {
            t.rpm(rpm - 0.25, 0);
            assert.deepStrictEqual(lights(t, 0), [loads[index], baseIat]);
            t.rpm(rpm, 0);
            assert.deepStrictEqual(lights(t, 0), [loads[index + 1], index === 8 ? 180 : baseIat]);
        });
    }

    const sweep = testTelemetry();
    sweep.setTheme('mecha');
    sweep.oil(20, 0);
    sweep.rpm(0, 0);
    sweep.rpm(950, 100);
    for (const [elapsed, load, iat] of [
        [-1, 12, 40], [0, 12, 40], [450, 42, 40], [899, 82, 40], [900, 95, 180],
        [1200, 95, 180], [1201, 82, 40], [1700, 42, 40], [2199, 0, 40], [2200, 12, 40]
    ]) {
        assert.deepStrictEqual(lights(sweep, 1300 + elapsed), [load, iat], `${elapsed} ms into sweep`);
    }
    console.log('feeder: all eight knob relays and triangle shift thresholds, engine off and sweep passed');
}

function testTableSelection() {
    const speeds = Array.from({ length: 252 }, (_, index) => index + 3);
    let integerPoints = 0;
    let warmupPoints = 0;
    let quarterGaps = 0;
    for (let table = 0; table < 8; ++table) {
        const unknownTable = (table + 1) % 8;
        const lower = Math.floor(ratios[table] * (100 - tolerances[table]) / 100);
        const upper = Math.floor(ratios[table] * (100 + tolerances[table]) / 100);
        for (let rpm = 500; rpm <= 10000; ++rpm) {
            const best = speeds.reduce((distance, s) => {
                const q = Math.floor(10 * rpm / s);
                if (q <= lower || (table !== 0 && q >= upper)) return distance;
                return Math.min(distance, Math.abs(q - ratios[table]));
            }, Infinity);
            const inRange = rpm >= 600 && rpm <= 7200;
            const inWarmupRange = table < 3 && rpm < 600;
            const samples = inRange && rpm < 7200 ? [rpm, rpm + 0.25, rpm + 0.5, rpm + 0.75] : [rpm];
            for (const sample of samples) {
                const t = testTelemetry();
                t.speed(40, 0);
                if (table < 3) t.oil([49, 67, 84][table], 0);
                else t.setTheme(['stock', 'cyber', 'mecha', 'mecha_02', 'frame_zero'][table - 3]);
                t.rpm(sample, 0);
                const first = t.line(0);
                const second = t.line(34);
                const speed = Number(second.split(' ')[2]);
                assert.strictEqual(Number(second.split(' ')[1]), sample);
                const latch = firmwareTable(unknownTable, 2, rpm + 1);
                if (best === Infinity) {
                    assert.strictEqual(Number(first.split(' ')[2]), 254, `fallback at table ${table}, RPM ${sample}`);
                    assert.strictEqual(speed, 254);
                    if (inRange) ++quarterGaps;
                } else if (sample === 4095.75) {
                    assert.strictEqual(latch(first), unknownTable);
                    assert.strictEqual(latch(second), unknownTable);
                    if (inRange) ++quarterGaps;
                } else {
                    assert(speed >= 3 && speed <= 254);
                    assert.strictEqual(Number(first.split(' ')[2]), speed - 1);
                    assert.strictEqual(Math.abs(Math.floor(10 * rpm / speed) - ratios[table]), best);
                    latch(first);
                    assert.strictEqual(latch(second), table, `table ${table}, RPM ${sample}`);
                    if (inRange && sample === rpm) ++integerPoints;
                    if (inWarmupRange) ++warmupPoints;
                }
            }
        }
    }
    assert.strictEqual(integerPoints, 52808);
    assert.strictEqual(warmupPoints, 300);
    const quarterTotal = 8 * ((7200 - 600) * 4 + 1);
    assert.strictEqual(quarterGaps, 8); // The reserved 4095.75 RPM word cannot update any table.
    console.log(`feeder: SCX 0x08002ed4, 600–7200 RPM, ${integerPoints}/52808 integer points exact, ` +
        `${quarterTotal - quarterGaps}/${quarterTotal} quarter-RPM points exact. ` +
        `500–599 RPM, ${warmupPoints}/300 warm-up integer points exact.`);

    const t = testTelemetry();
    t.speed(40, 0);
    t.rpm(3000, 0);
    assert.strictEqual(t.output(0, 2), 50);
    assert.strictEqual(t.output(34, 2), 51);
    assert.strictEqual(t.output(999, 2), 51);
    assert.strictEqual(t.output(1000, 2), 50);
    assert.strictEqual(t.output(1034, 2), 51);
    t.oil(49, 1050);
    assert.strictEqual(t.output(1050, 2), 17);
    assert.strictEqual(t.output(1084, 2), 18);
    t.rpm(499.75, 1100);
    assert.strictEqual(t.output(1100, 2), 2);
    t.oil(85, 1134);
    t.setTheme('frame_zero');
    t.rpm(8000, 1134);
    assert.strictEqual(t.output(1134, 2), 254);
    t.rpm(3000, 1168);
    assert.strictEqual(t.output(1168, 2), 99);
    assert.strictEqual(t.output(1202, 2), 100);

    const latch = firmwareTable(5, 2, 680);
    assert.strictEqual(latch('T 680 5 0 90 0 90 99 0'), 5, 'strict lower boundary at q=1360');
    assert.strictEqual(latch('T 680 6 0 90 0 90 0 0'), 5, 'zero throttle inhibits latch');
    assert.strictEqual(latch('T 680 7 0 90 0 90 100 0'), 5, '255 throttle inhibits latch');
    assert.strictEqual(latch('T 679 7 0 90 0 90 1 0'), 1, 'RPM decrease updates at constant speed');
    assert.strictEqual(latch('T 679 1 0 90 0 90 0 0'), 0, 'speed 1 forces table 0');
}

testOfflineRegressions();
testSweep();
testMissingRpmAndDelayCancellation();
testWarmup();
testTableSelection();

function readLog(file) {
    return fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

function testDiagnostics() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpm-bridge-log-'));
    const file = path.join(dir, 'events.jsonl');
    try {
        fs.writeFileSync(file, Buffer.alloc(32 * 1024));
        const t = testTelemetry(true, file);
        t.rpm(0, 0);
        t.rpm(900, 100);
        for (let now = 100; now <= 4000; now += 34) t.output(now);
        const records = readLog(file);
        assert(fs.statSync(file).size < 32 * 1024);
        assert(records.every(record => Number.isFinite(Date.parse(record.time))));
        assert.deepStrictEqual(records.map(record => record.message.split(' | ')[0]), [
            'SOME/IP first rpm=0', 'engine off: sweep armed', 'start sweep: delayed 1200 ms (ignition)',
            'start sweep: started', 'start sweep: completed'
        ]);

        const missing = testTelemetry(true, path.join(dir, 'missing', 'events.jsonl'));
        missing.rpm(900, 0);
        assert.strictEqual(missing.output(0), 900);
        assert.strictEqual(fs.existsSync(path.join(dir, 'missing')), false);
    } finally {
        fs.unlinkSync(file);
        fs.rmdirSync(dir);
    }
    console.log('feeder: event-only JSONL, 32 KB truncation and missing log directory passed');
}

testDiagnostics();

async function testThemes() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpm-bridge-themes-'));
    const file = path.join(dir, 'settings.json');
    const log = path.join(dir, 'events.jsonl');
    const t = testTelemetry(true, log);
    t.speed(40, 0);
    t.rpm(3000, 0);
    const latch = firmwareTable(0, 254, 3000);
    let mtime = 1700000000;
    let now = 0;
    let reads = 0;
    let denied = false;
    let runPoll;
    let close;
    let start;
    const started = new Promise(resolve => { start = resolve; });
    const setInterval = global.setInterval;
    const clearInterval = global.clearInterval;
    const timer = {};
    let cancelled;
    const permissionError = () => Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const io = {
        stat: fs.stat,
        access(name, mode, done) {
            if (denied) process.nextTick(() => done(permissionError()));
            else fs.access(name, mode, done);
        },
        readFile(name, encoding, done) {
            ++reads;
            if (denied) process.nextTick(() => done(permissionError()));
            else fs.readFile(name, encoding, done);
        }
    };

    function write(text) {
        fs.writeFileSync(file, text);
        ++mtime;
        fs.utimesSync(file, mtime, mtime);
    }

    function expect(table, iat) {
        const first = t.line(now);
        const second = t.line(now + 34);
        for (const frame of [first, second]) {
            const fields = frame.trim().split(' ').map(Number);
            assert.strictEqual(fields[3], 42);
            assert.strictEqual(fields[8], iat);
        }
        latch(first);
        assert.strictEqual(latch(second), table);
        now += 68;
    }

    try {
        write('{"theme":"cyber"}');
        global.setInterval = (fn, delay) => {
            assert.strictEqual(delay, 1000);
            runPoll = fn;
            return timer;
        };
        global.clearInterval = id => { cancelled = id; };
        close = watchTheme(file, theme => { t.setTheme(theme); start(); }, io);
        await started;
        assert.strictEqual(reads, 1);
        expect(4, 0);
        await runPoll();
        assert.strictEqual(reads, 1);

        const themes = [
            ['cyber', 4, 0], ['cyber_tunnel', 4, 0], ['aerogp', 4, 0],
            ['mecha_00', 4, 0], ['frame_78', 4, 0], ['bayshore', 4, 0],
            ['stock', 3, 120], ['touge', 3, 80], ['calibrate', 3, 120],
            ['mecha', 5, 40], ['mecha_02', 6, 120], ['frame_uni', 6, 120],
            ['frame_zero', 7, 80]
        ];
        for (const [theme, table, iat] of themes) {
            write(JSON.stringify({ theme }));
            await runPoll();
            expect(table, iat);
        }
        write('{broken');
        await runPoll();
        expect(3, 120);
        const afterBadJson = reads;
        await runPoll();
        assert.strictEqual(reads, afterBadJson);
        write('{"theme":"__proto__"}');
        await runPoll();
        expect(3, 120);
        write('{"theme":"mecha"}');
        await runPoll();
        expect(5, 40);
        fs.unlinkSync(file);
        await runPoll();
        expect(3, 120);
        write('{"theme":"frame_zero"}');
        await runPoll();
        expect(7, 80);
        denied = true;
        await runPoll();
        expect(3, 120);
        write('{"theme":"frame_uni"}');
        await runPoll();
        expect(3, 120);
        denied = false;
        await runPoll();
        expect(6, 120);

        const changes = ['stock'].concat(themes.map(([theme]) => theme),
            ['stock', 'mecha', 'stock', 'frame_zero', 'stock', 'frame_uni']);
        assert.deepStrictEqual(readLog(log).map(event => event.message).filter(msg => msg.startsWith('87 Arcade theme:')),
            changes.slice(1).map((theme, index) => `87 Arcade theme: ${changes[index]} -> ${theme}`));
        close();
        assert.strictEqual(cancelled, timer);
        write('{"theme":"stock"}');
        await runPoll();
        expect(6, 120);
    } finally {
        global.setInterval = setInterval;
        global.clearInterval = clearInterval;
        if (fs.existsSync(file)) fs.unlinkSync(file);
        fs.unlinkSync(log);
        fs.rmdirSync(dir);
    }
    console.log('feeder: all 13 settings themes, mtime cache, JSONL, missing/denied/malformed file and timer shutdown passed');
}

async function testSerial() {
    let now = 0;
    let opens = 0;
    let closed = null;
    let failWrite = false;
    let shortWrite = true;
    let holdWrite = false;
    let finishWrite;
    const written = [];
    const events = [];
    const io = {
        open(device, flags, done) {
            assert.strictEqual(device, '/dev/test-bridge');
            assert.strictEqual(flags & require('fs').constants.O_NONBLOCK, require('fs').constants.O_NONBLOCK);
            ++opens;
            if (opens === 1) done(new Error('device absent'));
            else done(null, opens);
        },
        write(fd, buffer, offset, length, position, done) {
            assert.strictEqual(fd, opens);
            assert.strictEqual(position, null);
            if (failWrite) {
                done(new Error('USB unplugged'));
            } else if (holdWrite) {
                finishWrite = () => done(null, length);
            } else {
                const count = shortWrite ? 3 : length;
                shortWrite = false;
                written.push(buffer.toString('ascii', offset, offset + count));
                done(null, count);
            }
        },
        close(fd, done) {
            closed = fd;
            done();
        }
    };
    const port = serial('/dev/test-bridge', () => now, io, event => events.push(event));
    const message = 'T 3000 25 0 90 0 90 1 0\n';
    let sampleCount = 0;
    function tick(at) {
        now = at;
        port.send(() => { ++sampleCount; return message; });
    }
    tick(0);
    assert.strictEqual(port.ready(), false);
    tick(1999);
    assert.strictEqual(opens, 1);
    tick(2000);
    assert.strictEqual(opens, 2);
    assert.strictEqual(port.ready(), true);
    tick(2001);
    tick(2034);
    assert.strictEqual(written.join(''), message);
    tick(2035);
    assert.strictEqual(written.join(''), message.repeat(2));
    failWrite = true;
    tick(2069);
    assert.strictEqual(closed, 2);
    assert.strictEqual(port.ready(), false);
    tick(4068);
    assert.strictEqual(opens, 2);
    failWrite = false;
    tick(4069);
    tick(4070);
    assert.strictEqual(opens, 3);
    assert.strictEqual(written.join(''), message.repeat(3));
    assert.strictEqual(sampleCount, 4, 'rate limit and reconnect waits must not consume frames');
    assert.deepStrictEqual(events, [
        'serial opened /dev/test-bridge', 'serial disconnected /dev/test-bridge',
        'serial opened /dev/test-bridge'
    ]);
    holdWrite = true;
    tick(4104);
    tick(4138);
    assert.strictEqual(sampleCount, 5, 'a pending write must not consume another frame');
    const closing = port.close();
    assert.strictEqual(port.ready(), false);
    assert.strictEqual(closed, 2);
    finishWrite();
    await closing;
    assert.strictEqual(closed, 3);
    console.log('feeder: serial bytes, timing, reconnect and pending write drain passed');
}

async function testSubscriptions() {
    const calls = [];
    const reads = [];
    const events = [];
    const availability = {};
    const receivers = {};
    const shutdown = [];
    const getterIds = { statusEngineSpeed2: 25, statusEngineTemperature: 27, statusCarSpeed2: 8 };
    const getterNames = Object.keys(getterIds);
    const flush = () => new Promise(setImmediate);
    const readSetupCounts = [];
    let setupCount = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    let fail = false;
    let readStarted;
    let finishRead;
    let now = 0;
    const live = telemetry(() => {}, () => true);

    function holdNextRead() {
        return new Promise(resolve => { readStarted = resolve; });
    }

    function native(fn) {
        return async (...args) => {
            maxInFlight = Math.max(maxInFlight, ++inFlight);
            try {
                await flush();
                return await fn(...args);
            } finally {
                --inFlight;
            }
        };
    }

    const binding = {
        buildProxy: native((config, instance) => {
            assert.strictEqual(instance, '1');
            ++setupCount;
            return {
                init: native(() => { ++setupCount; }),
                subscribe: native(({ name, onReceive }) => {
                    const field = config.fields[name];
                    assert.strictEqual(field.getter && field.getter.id, getterIds[name]);
                    assert(field.event.groups.length);
                    receivers[name] = onReceive;
                    onReceive(field.event.id);
                    ++setupCount;
                }),
                getValue: native((name, timeout) => {
                    assert.strictEqual(timeout, 3000);
                    readSetupCounts.push(setupCount);
                    reads.push(name);
                    if (readStarted) {
                        return new Promise((resolve, reject) => {
                            finishRead = () => reject(new Error('provider timed out'));
                            readStarted();
                            readStarted = null;
                        });
                    }
                    if (fail) throw new Error('provider lost');
                    return config.fields[name].getter.id;
                }),
                subscribeToAvailability: native(callback => {
                    ++setupCount;
                    if (config.name === 'Vehicle2') throw new Error('availability unsupported');
                    availability[config.name] = callback;
                    callback(true);
                }),
                shutdown: native(() => { shutdown.push(config.name); })
            };
        })
    };
    const setInterval = global.setInterval;
    const clearInterval = global.clearInterval;
    const timer = {};
    let runPoll;
    let cancelled;
    global.setInterval = (fn, delay) => {
        assert.strictEqual(delay, 2000);
        runPoll = fn;
        return timer;
    };
    global.clearInterval = id => { cancelled = id; };
    try {
        const subscriptions = await subscribe(binding, (name, payload) => {
            if (typeof payload === 'number') calls.push([name, payload]);
            else live.receive(name, payload, now);
        }, event => events.push(event));
        assert.strictEqual(maxInFlight, 1, 'overlapping native calls during setup');
        assert.deepStrictEqual(reads, [], 'getValue before startup completed');
        await subscriptions.start();
        assert.deepStrictEqual(reads, getterNames);
        assert.deepStrictEqual(calls.filter(([, id]) => id < 32768), getterNames.map(name => [name, getterIds[name]]));
        assert.strictEqual(availability.AcceleratorPedal, undefined);
        availability.CDS(false);
        await flush();
        assert.deepStrictEqual(reads, getterNames);
        await Promise.all([availability.CDS(true), availability.CDS(true)]);
        assert.deepStrictEqual(reads.splice(0), getterNames.concat(getterNames.slice(0, 2)));

        await runPoll();
        assert.deepStrictEqual(reads.splice(0), getterNames);
        const received = calls.length;
        fail = true;
        await runPoll();
        assert.deepStrictEqual(reads.splice(0), getterNames);
        assert.strictEqual(calls.length, received);
        receivers.statusEngineSpeed2({ actualValueRPMEngineCrankshaft: 0 });
        assert.strictEqual(live.line(now), 'T 0 2 0 90 0 90 1 120\n');

        const started = holdNextRead();
        const polling = runPoll();
        await started;
        assert.deepStrictEqual(reads, getterNames.slice(0, 1));
        runPoll();
        availability.CDS(true);
        runPoll();
        now = 100;
        receivers.statusEngineSpeed2({ actualValueRPMEngineCrankshaft: 3400 });
        assert.strictEqual(live.line(now), 'T 850 13 0 90 0 90 1 120\n');
        assert.strictEqual(live.line(1300), 'T 1000 17 12 90 0 90 1 120\n');
        assert.strictEqual(live.line(2200), 'T 7000 118 95 90 0 90 1 180\n');
        now = 3500;
        receivers.statusEngineSpeed2({ actualValueRPMEngineCrankshaft: 4400 });
        assert.strictEqual(live.line(now), 'T 1100 19 12 90 0 90 1 120\n');
        assert.deepStrictEqual(reads, getterNames.slice(0, 1), 'polls accumulated behind a pending getter');
        finishRead();
        await polling;
        assert.deepStrictEqual(reads.splice(0), getterNames);

        const lastReadStarted = holdNextRead();
        const lastPoll = runPoll();
        await lastReadStarted;
        const closing = subscriptions.close();
        await flush();
        assert.deepStrictEqual(shutdown, []);
        finishRead();
        await Promise.all([lastPoll, closing]);
        assert.strictEqual(cancelled, timer);
        assert.deepStrictEqual(shutdown, ['CDS', 'Vehicle2', 'AcceleratorPedal']);
        availability.CDS(true);
        await flush();
        assert.deepStrictEqual(reads, getterNames.slice(0, 1));
        assert.strictEqual(setupCount, 12);
        assert(readSetupCounts.every(count => count === setupCount), 'getValue before all setup calls finished');
        assert.strictEqual(inFlight, 0);
        assert.strictEqual(maxInFlight, 1);
    } finally {
        global.setInterval = setInterval;
        global.clearInterval = clearInterval;
    }
    assert.deepStrictEqual(calls.filter(([, id]) => id >= 32768), [
        ['statusEngineSpeed2', 32793], ['statusEngineTemperature', 32795],
        ['statusCarSpeed2', 32776], ['AngleAcceleratorPedal', 32769]
    ]);
    assert.deepStrictEqual(events, [
        'SOME/IP subscribed CDS.statusEngineSpeed2', 'SOME/IP subscribed CDS.statusEngineTemperature',
        'SOME/IP subscribed Vehicle2.statusCarSpeed2', 'SOME/IP subscribed AcceleratorPedal.AngleAcceleratorPedal'
    ]);
    console.log(`feeder: maxInFlight === ${maxInFlight}, all subscriptions precede getters, pending/rejected getters preserve live RPM and sweep`);
}

function testShutdown() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpm-bridge-test-'));
    const device = path.join(dir, 'serial');
    const logPath = path.join(dir, 'events.jsonl');
    const settings = path.join(dir, 'settings.json');
    fs.writeFileSync(device, '');
    fs.writeFileSync(settings, '{"theme":"cyber"}');
    const entry = require.resolve('./mgu-rpm-feeder');
    const bootstrap = `
const Module = require('module');
const assert = require('assert');
const fs = require('fs');
const load = Module._load;
const device = process.argv[2];
let finishGetter;
let serialTimerReady = false;
let themeTimer;
const hostSetInterval = global.setInterval;
const hostClearInterval = global.clearInterval;
global.setInterval = (fn, ms) => {
    const timer = hostSetInterval(fn, ms);
    if (ms === 34) serialTimerReady = true;
    if (ms === 1000) themeTimer = timer;
    return timer;
};
global.clearInterval = timer => {
    if (timer === themeTimer) console.log('theme poll stopped');
    hostClearInterval(timer);
};
process.once('SIGTERM', () => finishGetter({}));
setTimeout(() => process.exit(2), 5000).unref();
const serialCheck = setInterval(() => {
    const frames = fs.readFileSync(device, 'ascii').match(/^T 850 [0-9]+ 0 90 0 90 1 0$/gm) || [];
    if (frames.length < 2) return;
    clearInterval(serialCheck);
    console.log('serial sample written');
}, 10);
Module._load = function (id) {
    if (id !== '/usr/lib/someip.node') return load.apply(this, arguments);
    return { buildProxy: config => ({
        init() {},
        subscribe({ name, onReceive }) {
            if (name === 'statusEngineSpeed2') onReceive({ actualValueRPMEngineCrankshaft: 3400 });
        },
        getValue() {
            assert(serialTimerReady, 'serial interval must be ready before getValue');
            console.log('SOME/IP getter pending');
            return new Promise(resolve => { finishGetter = resolve; });
        },
        subscribeToAvailability() {},
        shutdown() { console.log('SOME/IP shutdown ' + config.name); }
    }) };
};
process.env.RPM_BRIDGE_DEV = device;
Module.runMain();
`;
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', bootstrap, entry, device], {
            env: Object.assign({}, process.env, { RPM_BRIDGE_LOG: logPath, ARCADE_SETTINGS_FILE: settings }),
            stdio: ['ignore', 'pipe', 'inherit']
        });
        let output = '';
        let signalled = false;
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => {
            output += chunk;
            if (!signalled && output.includes('serial sample written')) {
                signalled = true;
                child.kill('SIGTERM');
            }
        });
        child.on('error', reject);
        child.on('close', (code, signal) => {
            const bytes = fs.readFileSync(device, 'ascii');
            const messages = fs.existsSync(logPath) ? readLog(logPath).map(record => record.message) : [];
            if (fs.existsSync(logPath)) fs.unlinkSync(logPath);
            fs.unlinkSync(device);
            fs.unlinkSync(settings);
            fs.rmdirSync(dir);
            resolve({ code, signal, output, bytes, messages });
        });
    }).then(({ code, signal, output, bytes, messages }) => {
        assert.strictEqual(signal, null, output);
        assert.strictEqual(code, 0, output);
        assert(output.includes('SOME/IP getter pending'), output);
        assert(bytes.includes('T 850 17 0 90 0 90 1 0\n'), bytes);
        assert.deepStrictEqual(messages.filter(msg => msg.startsWith('87 Arcade theme:')), ['87 Arcade theme: stock -> cyber']);
        assert.deepStrictEqual(messages.filter(msg => !msg.startsWith('87 Arcade theme:')), [
            'SOME/IP first rpm=850 | rpm=850 oil=null speed=null serial=closed',
            `mgu-rpm-feeder ready, waiting for ${device}`, `serial opened ${device}`
        ]);
        assert(output.includes('theme poll stopped'), output);
        assert.strictEqual(output.match(/^SOME\/IP shutdown /gm).length, 3, output);
        assert(output.endsWith('mgu-rpm-feeder stopped\n'), output);
        console.log('feeder: serial wrote live RPM with a pending initial getter, then SIGTERM shut down all three proxies');
    });
}

const deadline = setTimeout(() => { throw new Error('async feeder tests timed out'); }, 6000);
testShiftLights();
testThemes().then(testSerial).then(testSubscriptions).then(testShutdown).then(() => clearTimeout(deadline), err => {
    clearTimeout(deadline);
    console.error(err.stack);
    process.exitCode = 1;
});
