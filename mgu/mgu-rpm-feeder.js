'use strict';

const fs = require('fs');
const interfaces = require('./someip-interfaces.json');

const SAMPLE_MS = 34;
const RECONNECT_MS = 2000;
const definitions = {
    statusEngineSpeed2: [
        ['rpm', 'actualValueRPMEngineCrankshaft', 4, 0, 65535, 0, 10000]
    ],
    statusCarSpeed2: [
        ['speed', 'speedVehicleCentreOfGravity', 64, 0, 65535, 0, 400]
    ],
    statusEngineTemperature: [
        ['coolant', 'temperatureEngineDrive', 1, -48, 255, -48, 160],
        ['oil', 'temperatureEngineOilDrive', 1, -48, 255, -48, 170]
    ],
    AngleAcceleratorPedal: [
        ['throttle', 'actualValueAngleAcceleratorPedal', 40, 0, 65536, -2, 102]
    ]
};

function telemetry(log = console.log) {
    const values = {};
    const firstSamples = new Set(['rpm', 'speed', 'coolant', 'oil', 'throttle']);

    return {
        receive(name, payload, now) {
            for (const [key, member, divisor, offset, invalid, min, max] of definitions[name]) {
                const raw = payload && payload[member];
                const qualifier = payload && payload.qualifierActualValueAngleAcceleratorPedal;
                const qualified = key !== 'throttle' || qualifier === 1 ||
                    (typeof qualifier === 'string' && /^SIGNALWERT_IST_GUELTIG(?:_|$)/.test(qualifier));
                const value = raw / divisor + offset;
                if (qualified && Number.isFinite(raw) && raw >= 0 && raw < invalid && value >= min && value <= max) {
                    values[key] = { value, now };
                    if (firstSamples.delete(key)) log(`SOME/IP first ${key}=${value}`);
                } else {
                    delete values[key];
                }
            }
        },
        line(now) {
            if (firstSamples.has('rpm')) return null;
            const get = (key, fallback) => {
                const entry = values[key];
                return entry && now - entry.now <= 6000 ? entry.value : fallback;
            };
            return `T ${get('rpm', 0)} ${get('speed', 0)} 0 ${get('coolant', 90)} 0 ${get('oil', 90)} ${get('throttle', 0)} 0\n`;
        }
    };
}

function serial(device, clock, io = fs, log = console.log) {
    const flags = fs.constants.O_WRONLY | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK;
    let fd = null;
    let pending = false;
    let nextOpen = 0;
    let nextWrite = 0;
    let closeWhenIdle = null;

    function idle() {
        pending = false;
        if (closeWhenIdle) closeWhenIdle();
    }

    function write(buffer, offset) {
        io.write(fd, buffer, offset, buffer.length - offset, null, (err, count) => {
            if (err || count === 0) {
                nextOpen = clock() + RECONNECT_MS;
                const disconnected = fd;
                fd = null;
                io.close(disconnected, idle);
                log(`serial disconnected ${device}`);
            } else if (offset + count < buffer.length) {
                write(buffer, offset + count);
            } else {
                idle();
            }
        });
    }

    function send(line) {
        const now = clock();
        if (pending || closeWhenIdle) return;
        if (fd === null) {
            if (now < nextOpen) return;
            pending = true;
            io.open(device, flags, (err, openFd) => {
                if (err) nextOpen = clock() + RECONNECT_MS;
                else {
                    fd = openFd;
                    log(`serial opened ${device}`);
                }
                idle();
            });
            return;
        }
        if (line === null || now < nextWrite) return;
        nextWrite = now + SAMPLE_MS;
        pending = true;
        write(Buffer.from(line, 'ascii'), 0);
    }

    function close() {
        return new Promise(resolve => {
            closeWhenIdle = () => {
                if (fd === null) resolve();
                else io.close(fd, resolve);
            };
            if (!pending) closeWhenIdle();
        });
    }

    return { send, close };
}

function nativeTick(fn) {
    return new Promise(resolve => setImmediate(resolve)).then(fn);
}

async function subscribe(binding, receive, log = console.log) {
    const proxies = [];
    for (const config of interfaces) {
        const proxy = await nativeTick(() => binding.buildProxy(config, '1'));
        await nativeTick(() => proxy.init());
        for (const name of Object.keys(config.fields)) {
            await nativeTick(() => proxy.subscribe({ name, onReceive: payload => receive(name, payload) }));
            log(`SOME/IP subscribed ${config.name}.${name}`);
        }
        proxies.push(proxy);
    }
    return proxies;
}

async function main() {
    const clock = () => process.uptime() * 1000;
    const data = telemetry();
    const device = process.env.RPM_BRIDGE_DEV || '/dev/ttyACM0';
    const port = serial(device, clock);
    const stop = new Promise(resolve => {
        process.once('SIGINT', resolve);
        process.once('SIGTERM', resolve);
    });
    const proxies = await subscribe(require('/usr/lib/someip.node'), (name, payload) =>
        data.receive(name, payload, clock()));
    const timer = setInterval(() => port.send(data.line(clock())), SAMPLE_MS);
    console.log(`mgu-rpm-feeder ready, waiting for ${device}`);

    await stop;
    clearInterval(timer);
    await Promise.all([port.close(), ...proxies.map(proxy => nativeTick(() => proxy.shutdown()))]);
    process.stdout.write('mgu-rpm-feeder stopped\n', () => process.exit(0));
}

if (require.main === module) {
    main().catch(err => {
        console.error('mgu-rpm-feeder: ' + err.message);
        process.exit(1);
    });
}

module.exports = { telemetry, serial, subscribe };
