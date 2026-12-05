'use strict';

const fs = require('fs');
const interfaces = require('./someip-interfaces.json');

const SAMPLE_MS = 34;
const RECONNECT_MS = 2000;
const GETTER_POLL_MS = 2000;
const TELEMETRY_MAX_AGE_MS = 6000;
const TEMPERATURE_MAX_AGE_MS = 60000;
const SWEEP_MS = 2200;
const SWEEP_DELAY_MS = 1200;
const BOOT_SWEEP_DELAY_MS = 500;
const SWEEP_COOLDOWN_MS = 10000;
const IGNITION_WAIT_MS = 3000;
const LOG_MAX_BYTES = 32 * 1024;
const IDLE_FLOOR = 1200;
const TARGET_REDLINE = 6900;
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

function warmupRedline(oil) {
    if (oil === null || oil >= 85) return null;
    if (oil <= 40) return 3800;
    if (oil <= 60) return 3800 + (oil - 40) * (4800 - 3800) / 20;
    if (oil <= 75) return 4800 + (oil - 60) * (5800 - 4800) / 15;
    return 5800 + (oil - 75) * (TARGET_REDLINE - 5800) / 10;
}

function diagnosticLog(log, logPath) {
    return message => {
        log(message);
        try {
            const line = JSON.stringify({ time: new Date().toISOString(), message }) + '\n';
            const fd = fs.openSync(logPath, 'a', 0o600);
            try {
                if (fs.fstatSync(fd).size + Buffer.byteLength(line) > LOG_MAX_BYTES) fs.ftruncateSync(fd, 0);
                fs.writeSync(fd, line, null, 'utf8');
            } finally {
                fs.closeSync(fd);
            }
        } catch (_) {
            // Diagnostics must keep running even when the state directory is unavailable.
        }
    };
}

function telemetry(log = console.log, serialReady = () => false, logPath) {
    if (logPath) log = diagnosticLog(log, logPath);
    const values = {};
    const firstSamples = new Set(['rpm', 'speed', 'coolant', 'oil', 'throttle']);
    let offSince = null;
    let armed = false;
    let pendingBootSweep = false;
    let pendingSweep = null;
    let lastSweep = -Infinity;
    let sweepState = null;
    let loggedRedline = null;

    function get(key, now, fallback) {
        const entry = values[key];
        const maxAge = key === 'oil' || key === 'coolant' ? TEMPERATURE_MAX_AGE_MS : TELEMETRY_MAX_AGE_MS;
        return entry && now - entry.now <= maxAge ? entry.value : fallback;
    }

    function diagnostic(message, now) {
        log(`${message} | rpm=${get('rpm', now, null)} oil=${get('oil', now, null)} ` +
            `speed=${get('speed', now, null)} serial=${serialReady() ? 'open' : 'closed'}`);
    }

    function advanceSweep(now, rpm) {
        if (sweepState === null) return;
        if (now - lastSweep >= SWEEP_MS) {
            if (sweepState === 'active') diagnostic('start sweep: completed', now);
            sweepState = null;
        } else if (sweepState === 'active' && rpm >= 3500) {
            sweepState = 'aborted';
            diagnostic(`start sweep: aborted at ${rpm} RPM`, now);
        }
    }

    function observeRpm(rpm, now, first) {
        if (rpm <= 300) {
            if (offSince === null) offSince = now;
            if (pendingBootSweep && get('rpm', now, null) !== null) {
                pendingBootSweep = false;
                diagnostic('start sweep: skipped (engine stopped)', now);
            }
        }
        if (!armed && ((first && rpm === 0) ||
            (offSince !== null && now - offSince >= (lastSweep === -Infinity ? 1000 : 3000)))) {
            armed = true;
            diagnostic('engine off: sweep armed', now);
        }
        if (rpm > 300) offSince = null;
        if (first && rpm >= 450) pendingBootSweep = true;
        if (rpm >= 450 && armed) {
            armed = false;
            pendingBootSweep = false;
            if (now - lastSweep < SWEEP_COOLDOWN_MS) diagnostic('start sweep: skipped (cooldown)', now);
            else pendingSweep = { ignitionAt: now, delayAt: null };
        }
    }

    function updateSweep(now, rpm) {
        advanceSweep(now, rpm);
        const ready = serialReady();
        const boot = pendingBootSweep || (pendingSweep !== null && pendingSweep.ignitionAt === null);
        const speed = boot ? get('speed', now, null) : null;
        if (boot && speed > 2) {
            pendingBootSweep = false;
            pendingSweep = null;
            diagnostic('start sweep: skipped (vehicle moving)', now);
        } else if (pendingBootSweep && speed !== null && rpm >= 450 && rpm < 3500 && ready) {
            pendingBootSweep = false;
            pendingSweep = { ignitionAt: null, delayAt: now };
            diagnostic(`start sweep: delayed ${BOOT_SWEEP_DELAY_MS} ms (boot)`, now);
        }
        if (pendingSweep === null) return;

        if (rpm === null || rpm <= 300 || rpm >= 3500) {
            pendingSweep = null;
            const reason = rpm >= 3500 ? 'RPM too high' : 'engine stopped';
            diagnostic(`start sweep: skipped (${reason})`, now);
            return;
        }
        if (pendingSweep.delayAt === null) {
            const deadline = pendingSweep.ignitionAt + IGNITION_WAIT_MS;
            if (ready || now >= deadline) {
                pendingSweep.delayAt = Math.min(now, deadline);
                diagnostic(`start sweep: delayed ${SWEEP_DELAY_MS} ms (ignition)`, now);
            }
        }
        const delay = boot ? BOOT_SWEEP_DELAY_MS : SWEEP_DELAY_MS;
        if (ready && pendingSweep.delayAt !== null && now - pendingSweep.delayAt >= delay &&
            (!boot || (speed !== null && rpm >= 450))) {
            pendingSweep = null;
            lastSweep = now;
            sweepState = 'active';
            diagnostic('start sweep: started', now);
        }
    }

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
                    const first = firstSamples.delete(key);
                    if (first) diagnostic(`SOME/IP first ${key}=${value}`, now);
                    if (key === 'rpm') observeRpm(value, now, first);
                } else {
                    delete values[key];
                    if (key === 'rpm' && !firstSamples.has('rpm')) observeRpm(0, now, false);
                }
            }
            updateSweep(now, get('rpm', now, null));
        },
        line(now) {
            if (firstSamples.has('rpm')) return null;
            const realRpm = get('rpm', now, null);
            if (realRpm === null) observeRpm(0, now, false);
            const rpm = realRpm === null ? 0 : realRpm;
            const oil = get('oil', now, null);
            const redline = warmupRedline(oil);
            if (redline !== loggedRedline &&
                (redline === null || loggedRedline === null || Math.abs(redline - loggedRedline) >= 500)) {
                diagnostic(redline === null ? 'oil warm-up: real RPM' : `oil warm-up: redline ${redline.toFixed(0)} RPM`, now);
                loggedRedline = redline;
            }

            let outputRpm = rpm;
            if (redline !== null && rpm > IDLE_FLOOR) {
                outputRpm = Math.min(7200, IDLE_FLOOR + (rpm - IDLE_FLOOR) *
                    (TARGET_REDLINE - IDLE_FLOOR) / (redline - IDLE_FLOOR));
            }
            updateSweep(now, realRpm);
            const elapsed = now - lastSweep;
            if (sweepState === 'active') {
                if (elapsed < 900) outputRpm = 1000 + (7000 - 1000) * elapsed / 900;
                else if (elapsed < 1200) outputRpm = 7000;
                else outputRpm = 7000 + (outputRpm - 7000) * (elapsed - 1200) / (SWEEP_MS - 1200);
            } else if (sweepState === 'aborted' && rpm >= 3500) {
                // Show the driver's actual high RPM for the rest of the interrupted sweep window.
                outputRpm = rpm;
            }
            return `T ${outputRpm} ${get('speed', now, 0)} 0 ${get('coolant', now, 90)} 0 ${oil === null ? 90 : oil} ${get('throttle', now, 0)} 0\n`;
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

    return { send, close, ready: () => fd !== null && !closeWhenIdle };
}

let nativeChain = Promise.resolve();
function nativeTick(fn) {
    const run = () => new Promise((resolve, reject) => setImmediate(() => {
        try { Promise.resolve(fn()).then(resolve, reject); }
        catch (err) { reject(err); }
    }));
    const next = nativeChain.then(run, run);
    nativeChain = next.catch(() => {});
    return next;
}

async function subscribe(binding, receive, log = console.log) {
    const proxies = [];
    const poll = [];
    let running = false;
    let polling = false;
    let timer;

    async function refresh(getters) {
        if (!running || polling) return;
        polling = true;
        for (const pull of getters) {
            if (!running) break;
            await pull();
        }
        polling = false;
    }

    for (const config of interfaces) {
        const proxy = await nativeTick(() => binding.buildProxy(config, '1'));
        await nativeTick(() => proxy.init());
        const getters = [];
        for (const name of Object.keys(config.fields)) {
            await nativeTick(() => proxy.subscribe({ name, onReceive: payload => receive(name, payload) }));
            log(`SOME/IP subscribed ${config.name}.${name}`);
            if (config.fields[name].getter) {
                const pull = () => nativeTick(() => {
                    if (running) return proxy.getValue(name, 3000);
                }).then(payload => {
                    if (running) receive(name, payload);
                }).catch(() => {});
                getters.push(pull);
                poll.push(pull);
            }
        }
        if (getters.length) {
            try {
                await nativeTick(() => proxy.subscribeToAvailability(available => {
                    if (available) return refresh(getters);
                }));
            } catch (_) {
                // Polling also works with bindings that cannot report provider availability.
            }
        }
        proxies.push(proxy);
    }
    return {
        start() {
            running = true;
            timer = setInterval(() => refresh(poll), GETTER_POLL_MS);
            return refresh(poll);
        },
        close() {
            running = false;
            clearInterval(timer);
            return Promise.all(proxies.map(proxy => nativeTick(() => proxy.shutdown())));
        }
    };
}

async function main() {
    const clock = () => process.uptime() * 1000;
    const device = process.env.RPM_BRIDGE_DEV || '/dev/ttyACM0';
    const log = diagnosticLog(console.log, process.env.RPM_BRIDGE_LOG || '/var/opt/id8-widgets/state/rpm-bridge.jsonl');
    const port = serial(device, clock, fs, log);
    const data = telemetry(log, port.ready);
    const stop = new Promise(resolve => {
        process.once('SIGINT', resolve);
        process.once('SIGTERM', resolve);
    });
    const subscriptions = await subscribe(require('/usr/lib/someip.node'), (name, payload) =>
        data.receive(name, payload, clock()));
    const timer = setInterval(() => port.send(data.line(clock())), SAMPLE_MS);
    subscriptions.start();
    log(`mgu-rpm-feeder ready, waiting for ${device}`);

    await stop;
    clearInterval(timer);
    await Promise.all([port.close(), subscriptions.close()]);
    process.stdout.write('mgu-rpm-feeder stopped\n', () => process.exit(0));
}

if (require.main === module) {
    main().catch(err => {
        console.error('mgu-rpm-feeder: ' + err.message);
        process.exit(1);
    });
}

module.exports = { telemetry, serial, subscribe };
