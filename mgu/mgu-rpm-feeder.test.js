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
assert.strictEqual(data.line(6002), 'T 0 0 0 90 0 90 0 0\n');
assert.deepStrictEqual(samples, [
    'SOME/IP first rpm=3000.25', 'SOME/IP first speed=100.015625',
    'SOME/IP first coolant=90', 'SOME/IP first oil=105', 'SOME/IP first throttle=50.025'
]);
console.log('feeder: exact SOME/IP scaling, qualifier, unavailable and stale samples passed');

function testTelemetry() {
    const messages = [];
    const t = telemetry(message => messages.push(message));
    return {
        rpm: (value, now) => t.receive('statusEngineSpeed2', { actualValueRPMEngineCrankshaft: value * 4 }, now),
        speed: (value, now) => t.receive('statusCarSpeed2', { speedVehicleCentreOfGravity: value * 64 }, now),
        oil: (value, now) => t.receive('statusEngineTemperature', { temperatureEngineOilDrive: value + 48 }, now),
        output: (now, field = 1) => Number(t.line(now).split(' ')[field]),
        logs: prefix => messages.filter(message => message.startsWith(prefix))
    };
}

function testSweep() {
    const ignition = testTelemetry();
    ignition.rpm(0, 0);
    assert.strictEqual(ignition.output(0), 0);
    ignition.rpm(850, 100);
    for (const [elapsed, expected] of [[0, 1000], [450, 4000], [900, 7000], [1100, 7000],
        [1200, 7000], [1700, 3925], [2200, 850], [2300, 850]]) {
        assert.strictEqual(ignition.output(100 + elapsed), expected, `${elapsed} ms`);
    }
    assert.deepStrictEqual(ignition.logs('start sweep:'), ['start sweep: started', 'start sweep: completed']);

    const stationary = testTelemetry();
    stationary.speed(0, 0);
    stationary.rpm(900, 0);
    assert.strictEqual(stationary.output(0), 1000);
    stationary.rpm(900, 2200);
    assert.strictEqual(stationary.output(2200), 900);
    stationary.rpm(900, 11000);
    assert.strictEqual(stationary.output(11000), 900);
    assert.deepStrictEqual(stationary.logs('start sweep:'), ['start sweep: started', 'start sweep: completed']);

    const onSpeedBoundary = testTelemetry();
    onSpeedBoundary.rpm(450, 0);
    assert.strictEqual(onSpeedBoundary.output(0), 450);
    onSpeedBoundary.speed(2, 5);
    assert.strictEqual(onSpeedBoundary.output(5), 1000);

    const moving = testTelemetry();
    moving.rpm(2500, 0);
    assert.strictEqual(moving.output(0), 2500);
    moving.speed(40, 5);
    assert.strictEqual(moving.output(5), 2500);
    moving.speed(0, 10);
    moving.rpm(900, 10);
    assert.strictEqual(moving.output(10), 900);
    assert.deepStrictEqual(moving.logs('start sweep:'), []);

    const lateSpeed = testTelemetry();
    lateSpeed.rpm(900, 0);
    lateSpeed.rpm(900, 6000);
    lateSpeed.speed(0, 6001);
    assert.strictEqual(lateSpeed.output(6001), 900);

    const hardThrottle = testTelemetry();
    hardThrottle.rpm(0, 0);
    hardThrottle.oil(20, 0);
    hardThrottle.rpm(850, 100);
    assert.strictEqual(hardThrottle.output(550), 4000);
    hardThrottle.rpm(3600, 551);
    assert.strictEqual(hardThrottle.output(551), 3600);
    hardThrottle.rpm(2500, 552);
    assert.strictEqual(hardThrottle.output(552), 4050);
    assert.strictEqual(hardThrottle.output(2300), 4050);
    assert.deepStrictEqual(hardThrottle.logs('start sweep:'), ['start sweep: started', 'start sweep: aborted at 3600 RPM']);

    const changingRpm = testTelemetry();
    changingRpm.rpm(0, 0);
    changingRpm.oil(20, 0);
    changingRpm.rpm(850, 100);
    changingRpm.rpm(2500, 1799);
    assert.strictEqual(changingRpm.output(1800), 5525);
    changingRpm.rpm(850, 2299);
    assert.strictEqual(changingRpm.output(2300), 850);

    const cooldown = testTelemetry();
    cooldown.rpm(0, 0);
    cooldown.rpm(850, 100);
    assert.strictEqual(cooldown.output(100), 1000);
    cooldown.rpm(0, 7000);
    cooldown.rpm(850, 10000);
    assert.strictEqual(cooldown.output(10000), 850, 'cooldown below 10000 ms');
    cooldown.rpm(0, 10100);
    cooldown.rpm(850, 13099);
    assert.strictEqual(cooldown.output(13099), 850, 'off below 3000 ms');
    cooldown.rpm(300, 13100);
    cooldown.rpm(350, 16100);
    cooldown.rpm(850, 16101);
    assert.strictEqual(cooldown.output(16101), 1000);

    const firstOff = testTelemetry();
    firstOff.rpm(300, 0);
    firstOff.rpm(850, 999);
    assert.strictEqual(firstOff.output(999), 850);
    firstOff.rpm(300, 1000);
    firstOff.rpm(850, 2000);
    assert.strictEqual(firstOff.output(2000), 1000);
    console.log('feeder: start sweep timing, live descent, rolling restart, hard throttle and rearm passed');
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
    oilAge.rpm(2500, 6000);
    assert.strictEqual(oilAge.output(6000), 4050);
    assert.strictEqual(oilAge.output(6001), 2500);
    oilAge.oil(20, 6002);
    assert.strictEqual(oilAge.output(6002), 4050);
    oilAge.oil(207, 6003);
    assert.strictEqual(oilAge.output(6003), 2500);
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

testSweep();
testWarmup();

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
    tick(1999);
    assert.strictEqual(opens, 1);
    tick(2000);
    assert.strictEqual(opens, 2);
    tick(2001);
    tick(2034);
    assert.strictEqual(written.join(''), message);
    tick(2035);
    assert.strictEqual(written.join(''), message.repeat(2));
    failWrite = true;
    tick(2069);
    assert.strictEqual(closed, 2);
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
    assert.strictEqual(closed, 2);
    finishWrite();
    await closing;
    assert.strictEqual(closed, 3);
    console.log('feeder: serial bytes, timing, reconnect and pending write drain passed');
}

async function testSubscriptions() {
    const calls = [];
    const events = [];
    const binding = {
        buildProxy(config, instance) {
            assert.strictEqual(instance, '1');
            return Promise.resolve({
                init() { return Promise.resolve(); },
                subscribe({ name, onReceive }) {
                    const field = config.fields[name];
                    assert.strictEqual(field.getter, undefined);
                    assert(field.event.groups.length);
                    onReceive(field.event.id);
                    return Promise.resolve();
                }
            });
        }
    };
    const proxies = await subscribe(binding, (name, id) => calls.push([name, id]), event => events.push(event));
    assert.strictEqual(proxies.length, 3);
    assert.deepStrictEqual(calls, [
        ['statusEngineSpeed2', 32793], ['statusEngineTemperature', 32795],
        ['statusCarSpeed2', 32776], ['AngleAcceleratorPedal', 32769]
    ]);
    assert.deepStrictEqual(events, [
        'SOME/IP subscribed CDS.statusEngineSpeed2', 'SOME/IP subscribed CDS.statusEngineTemperature',
        'SOME/IP subscribed Vehicle2.statusCarSpeed2', 'SOME/IP subscribed AcceleratorPedal.AngleAcceleratorPedal'
    ]);
    console.log('feeder: three proxies and four event-only subscriptions passed');
}

function testShutdown() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpm-bridge-test-'));
    const device = path.join(dir, 'serial');
    fs.writeFileSync(device, '');
    const entry = require.resolve('./mgu-rpm-feeder');
    const bootstrap = `
const Module = require('module');
const load = Module._load;
Module._load = function (id) {
    if (id !== '/usr/lib/someip.node') return load.apply(this, arguments);
    return { buildProxy: config => ({
        init() {},
        subscribe() {},
        shutdown() { console.log('SOME/IP shutdown ' + config.name); }
    }) };
};
process.env.RPM_BRIDGE_DEV = process.argv[2];
Module.runMain();
`;
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', bootstrap, entry, device], {
            stdio: ['ignore', 'pipe', 'inherit']
        });
        let output = '';
        let signalled = false;
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => {
            output += chunk;
            if (!signalled && output.includes('serial opened ')) {
                signalled = true;
                child.kill('SIGTERM');
            }
        });
        child.on('error', reject);
        child.on('close', (code, signal) => {
            fs.unlinkSync(device);
            fs.rmdirSync(dir);
            resolve({ code, signal, output });
        });
    }).then(({ code, signal, output }) => {
        assert.strictEqual(signal, null, output);
        assert.strictEqual(code, 0, output);
        assert.strictEqual(output.match(/^SOME\/IP shutdown /gm).length, 3, output);
        assert(output.endsWith('mgu-rpm-feeder stopped\n'), output);
        console.log('feeder: SIGTERM shut down all three proxies and exited cleanly');
    });
}

testSerial().then(testSubscriptions).then(testShutdown).catch(err => {
    console.error(err.stack);
    process.exitCode = 1;
});
