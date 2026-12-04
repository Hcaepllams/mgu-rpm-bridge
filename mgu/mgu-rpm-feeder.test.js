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
