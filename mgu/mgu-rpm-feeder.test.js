'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { telemetry, serial, subscribe } = require('./mgu-rpm-feeder');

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
assert.strictEqual(data.line(0), 'T 3000.25 100.015625 0 90 0 105 50.025 0\n');
data.receive('statusEngineTemperature', {
    temperatureEngineDrive: 255, temperatureEngineOilDrive: 168
}, 1);
data.receive('AngleAcceleratorPedal', {
    actualValueAngleAcceleratorPedal: 4000,
    qualifierActualValueAngleAcceleratorPedal: 'SIGNALWERT_IST_GUELTIG_UND_ABGESICHERT_UND_PLAUSIBILISIERT'
}, 1);
assert.strictEqual(data.line(1), 'T 3000.25 100.015625 0 90 0 120 100 0\n');
data.receive('AngleAcceleratorPedal', {
    actualValueAngleAcceleratorPedal: 4000, qualifierActualValueAngleAcceleratorPedal: 6
}, 2);
assert.strictEqual(data.line(2), 'T 3000.25 100.015625 0 90 0 120 0 0\n');
assert.strictEqual(data.line(6002), 'T 0 0 0 90 0 120 0 0\n');
assert.strictEqual(data.line(60002), 'T 0 0 0 90 0 90 0 0\n');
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
        assert.strictEqual(t.output(30000), 4050);
        assert.strictEqual(t.output(30000, 6), 35);
        t.rpm(2500, 60000);
        assert.strictEqual(t.output(60000), 4050);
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
    assert.strictEqual(hardThrottle.output(1752), 4050);
    assert.strictEqual(hardThrottle.output(3500), 4050);
    assert.deepStrictEqual(hardThrottle.logs('start sweep:'), [
        'start sweep: delayed 1200 ms (ignition)', 'start sweep: started', 'start sweep: aborted at 3600 RPM'
    ]);

    const changingRpm = testTelemetry();
    changingRpm.rpm(0, 0);
    changingRpm.oil(20, 0);
    changingRpm.rpm(850, 100);
    changingRpm.rpm(2500, 300);
    assert.strictEqual(changingRpm.output(1299), 4050);
    assert.strictEqual(changingRpm.output(1300), 1000);
    changingRpm.rpm(2500, 2999);
    assert.strictEqual(changingRpm.output(3000), 5525);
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
    for (const [oil, redline] of [[20, 3800], [40, 3800], [50, 4300], [60, 4800], [66, 5200],
        [75, 5800], [80, 6350], [85, 6900], [100, 6900]]) {
        warmup.oil(oil, 0);
        warmup.rpm(redline, 0);
        assert.strictEqual(warmup.output(0), 6900, `${oil} C`);
        assert.strictEqual(warmup.output(0, 6), oil, 'serial oil is the measured temperature');
        warmup.rpm(3750, 0);
        assert.strictEqual(warmup.output(0), oil >= 85 ? 3750 : 1200 + 2550 * 5700 / (redline - 1200));
    }

    const coldIdle = testTelemetry();
    coldIdle.speed(40, 0);
    coldIdle.oil(20, 0);
    for (const rpm of [850, 1199.75, 1200]) {
        coldIdle.rpm(rpm, 0);
        assert.strictEqual(coldIdle.output(0), rpm);
    }
    coldIdle.rpm(5000, 0);
    assert.strictEqual(coldIdle.output(0), 7200);

    const oilAge = testTelemetry();
    oilAge.speed(40, 0);
    oilAge.rpm(2500, 0);
    assert.strictEqual(oilAge.output(0), 2500);
    oilAge.oil(20, 0);
    oilAge.rpm(2500, 60000);
    assert.strictEqual(oilAge.output(60000), 4050);
    assert.strictEqual(oilAge.output(60001), 2500);
    oilAge.oil(20, 60002);
    assert.strictEqual(oilAge.output(60002), 4050);
    oilAge.oil(207, 60003);
    assert.strictEqual(oilAge.output(60003), 2500);
    assert.deepStrictEqual(oilAge.logs('oil warm-up:'), [
        'oil warm-up: redline 3800 RPM', 'oil warm-up: real RPM',
        'oil warm-up: redline 3800 RPM', 'oil warm-up: real RPM'
    ]);

    const logs = testTelemetry();
    logs.speed(40, 0);
    logs.rpm(2500, 0);
    for (const oil of [40, 47, 49, 50, 50, 59, 60, 85, 100]) {
        logs.oil(oil, 0);
        logs.output(0);
    }
    assert.deepStrictEqual(logs.logs('oil warm-up:'), [
        'oil warm-up: redline 3800 RPM', 'oil warm-up: redline 4300 RPM',
        'oil warm-up: redline 4800 RPM', 'oil warm-up: real RPM'
    ]);
    console.log('feeder: warm-up curve, idle, RPM cap, real oil, stale/invalid samples and logs passed');
}

testOfflineRegressions();
testSweep();
testMissingRpmAndDelayCancellation();
testWarmup();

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
    const message = 'T 3000 0 0 90 0 90 0 0\n';
    function tick(at) {
        now = at;
        port.send(message);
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
    assert.deepStrictEqual(events, [
        'serial opened /dev/test-bridge', 'serial disconnected /dev/test-bridge',
        'serial opened /dev/test-bridge'
    ]);
    holdWrite = true;
    tick(4104);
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
        assert.strictEqual(live.line(now), 'T 0 0 0 90 0 90 0 0\n');

        const started = holdNextRead();
        const polling = runPoll();
        await started;
        assert.deepStrictEqual(reads, getterNames.slice(0, 1));
        runPoll();
        availability.CDS(true);
        runPoll();
        now = 100;
        receivers.statusEngineSpeed2({ actualValueRPMEngineCrankshaft: 3400 });
        assert.strictEqual(live.line(now), 'T 850 0 0 90 0 90 0 0\n');
        assert.strictEqual(live.line(1300), 'T 1000 0 0 90 0 90 0 0\n');
        assert.strictEqual(live.line(2200), 'T 7000 0 0 90 0 90 0 0\n');
        now = 3500;
        receivers.statusEngineSpeed2({ actualValueRPMEngineCrankshaft: 4400 });
        assert.strictEqual(live.line(now), 'T 1100 0 0 90 0 90 0 0\n');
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
    fs.writeFileSync(device, '');
    const entry = require.resolve('./mgu-rpm-feeder');
    const bootstrap = `
const Module = require('module');
const assert = require('assert');
const fs = require('fs');
const load = Module._load;
const device = process.argv[2];
let finishGetter;
let serialTimerReady = false;
const hostSetInterval = global.setInterval;
global.setInterval = (fn, ms) => {
    const timer = hostSetInterval(fn, ms);
    if (ms === 34) serialTimerReady = true;
    return timer;
};
process.once('SIGTERM', () => finishGetter({}));
setTimeout(() => process.exit(2), 5000).unref();
const serialCheck = setInterval(() => {
    if (fs.statSync(device).size === 0) return;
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
            env: Object.assign({}, process.env, { RPM_BRIDGE_LOG: logPath }),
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
            fs.rmdirSync(dir);
            resolve({ code, signal, output, bytes, messages });
        });
    }).then(({ code, signal, output, bytes, messages }) => {
        assert.strictEqual(signal, null, output);
        assert.strictEqual(code, 0, output);
        assert(output.includes('SOME/IP getter pending'), output);
        assert(bytes.startsWith('T 850 '), bytes);
        assert.deepStrictEqual(messages, [
            'SOME/IP first rpm=850 | rpm=850 oil=null speed=null serial=closed',
            `mgu-rpm-feeder ready, waiting for ${device}`, `serial opened ${device}`
        ]);
        assert.strictEqual(output.match(/^SOME\/IP shutdown /gm).length, 3, output);
        assert(output.endsWith('mgu-rpm-feeder stopped\n'), output);
        console.log('feeder: serial wrote live RPM with a pending initial getter, then SIGTERM shut down all three proxies');
    });
}

const deadline = setTimeout(() => { throw new Error('async feeder tests timed out'); }, 6000);
testSerial().then(testSubscriptions).then(testShutdown).then(() => clearTimeout(deadline), err => {
    clearTimeout(deadline);
    console.error(err.stack);
    process.exitCode = 1;
});
