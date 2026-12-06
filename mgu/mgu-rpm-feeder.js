'use strict';

const fs = require('fs');
const { promisify } = require('util');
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
const THEME_POLL_MS = 1000;
const TABLE_REFRESH_MS = 1000;
const TABLE_RATIO = [1700, 1080, 760, 590, 480, 400, 335, 300];
const TABLE_TOLERANCE = [20, 15, 10, 6, 5, 4, 3, 3];
const KNOB_RPM = [
    [900, 1100, 1300, 1500, 2750, 3050, 3300, 3550, 3800],
    [950, 1200, 1500, 1800, 3700, 4100, 4450, 4800, 5200],
    [1000, 1350, 1700, 2050, 4400, 4850, 5300, 5750, 6200],
    [1000, 1400, 1800, 2200, 4900, 5450, 6000, 6500, 7000]
];
const LOAD_STEPS = [0, 12, 22, 32, 42, 52, 62, 72, 82, 95];
// [hot shift-light table, triangle iat]
const SKINS = new Map([
    ['stock', [3, 120]],
    ['touge', [3, 80]],
    ['calibrate', [3, 120]],
    ['cyber', [4, 0]],
    ['cyber_tunnel', [4, 0]],
    ['aerogp', [4, 0]],
    ['mecha_00', [4, 0]],
    ['frame_78', [4, 0]],
    ['bayshore', [4, 0]],
    ['mecha', [5, 40]],
    ['mecha_02', [6, 120]],
    ['frame_uni', [6, 120]],
    ['frame_zero', [7, 80]]
]);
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

function skinTable(theme) {
    return (SKINS.get(theme) || SKINS.get('stock'))[0];
}

function warmupTable(oil) {
    if (oil === null || oil >= 85) return null;
    if (oil < 50) return 0;
    return oil < 68 ? 1 : 2;
}

function flashRpm(table) {
    return KNOB_RPM[Math.min(table, 3)][8];
}

function knobLoad(outputRpm, table) {
    const thresholds = KNOB_RPM[Math.min(table, 3)];
    let step = 0;
    while (step < thresholds.length && outputRpm >= thresholds[step]) ++step;
    return LOAD_STEPS[step];
}

function triangleIat(theme, outputRpm, table) {
    return outputRpm >= flashRpm(table) ? 180 : SKINS.get(theme)[1];
}

function tableSpeed(rpm, table) {
    const numerator = Math.floor(rpm) * 10;
    const ratio = TABLE_RATIO[table];
    const tolerance = TABLE_TOLERANCE[table];
    const lower = Math.floor(ratio * (100 - tolerance) / 100);
    const upper = table === 0 ? Infinity : Math.floor(ratio * (100 + tolerance) / 100);
    const ideal = numerator / ratio;
    const first = Math.max(3, Math.min(254, Math.floor(ideal)));
    const last = Math.max(3, Math.min(254, Math.ceil(ideal)));
    let best = null;
    let error = Infinity;
    for (let speed = first; speed <= last; ++speed) {
        const q = Math.floor(numerator / speed);
        const distance = Math.abs(q - ratio);
        if (q > lower && q < upper && distance < error) {
            best = speed;
            error = distance;
        }
    }
    return best;
}

function watchTheme(file, setTheme, io = fs) {
    const stat = promisify(io.stat);
    const access = promisify(io.access);
    const readFile = promisify(io.readFile);
    let mtimeMs;
    let reading = false;
    let closed = false;

    async function poll() {
        if (closed || reading) return;
        reading = true;
        let theme = 'stock';
        try {
            const info = await stat(file);
            if (info.mtimeMs === mtimeMs) {
                await access(file, fs.constants.R_OK);
                return;
            }
            const text = await readFile(file, 'utf8');
            mtimeMs = info.mtimeMs;
            const config = JSON.parse(text);
            if (config) theme = config.theme;
        } catch (err) {
            if (err.code) mtimeMs = undefined;
        } finally {
            reading = false;
        }
        if (!closed) setTheme(theme);
    }

    poll();
    const timer = setInterval(poll, THEME_POLL_MS);
    return () => {
        closed = true;
        clearInterval(timer);
    };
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
    let loggedWarmup = null;
    let theme = 'stock';
    let kickedTable = null;
    let kickAt = -Infinity;
    let kickSecond = false;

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
        setTheme(next) {
            if (!SKINS.has(next)) next = 'stock';
            if (next === theme) return;
            log(`87 Arcade theme: ${theme} -> ${next}`);
            theme = next;
        },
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
        line(now, emit = frame => frame()) {
            if (firstSamples.has('rpm')) return emit(() => null);
            const realRpm = get('rpm', now, null);
            if (realRpm === null) observeRpm(0, now, false);
            const rpm = realRpm === null ? 0 : realRpm;
            const oil = get('oil', now, null);
            const warmup = warmupTable(oil);
            if (warmup !== loggedWarmup) {
                diagnostic(warmup === null ? 'oil warm-up: skin table' : `oil warm-up: table ${warmup}`, now);
                loggedWarmup = warmup;
            }

            let outputRpm = rpm;
            updateSweep(now, realRpm);
            const elapsed = now - lastSweep;
            if (sweepState === 'active') {
                if (elapsed < 900) outputRpm = 1000 + (7000 - 1000) * elapsed / 900;
                else if (elapsed < 1200) outputRpm = 7000;
                else outputRpm = 7000 + (rpm - 7000) * (elapsed - 1200) / (SWEEP_MS - 1200);
                outputRpm = Math.floor(outputRpm * 4) / 4;
            }
            const table = sweepState === 'active' || warmup === null ? skinTable(theme) : warmup;
            const load = knobLoad(outputRpm, table);
            const iat = triangleIat(theme, outputRpm, table);
            const throttle = Math.max(1, Math.min(99, get('throttle', now, 1)));
            return emit(() => {
                let speed = outputRpm < 500 ? 2 : tableSpeed(outputRpm, table);
                if (speed === null) {
                    // shortcut: use 254 when the requested table is unreachable, wider coverage needs firmware changes.
                    speed = 254;
                    kickedTable = null;
                } else if (outputRpm < 500) {
                    kickedTable = null;
                } else if (table !== kickedTable || (!kickSecond && now - kickAt >= TABLE_REFRESH_MS)) {
                    kickedTable = table;
                    kickAt = now;
                    kickSecond = true;
                    speed = Math.max(2, speed - 1);
                } else {
                    kickSecond = false;
                }
                return `T ${outputRpm} ${speed} ${load} ${get('coolant', now, 90)} 0 ${oil === null ? 90 : oil} ${throttle} ${iat}\n`;
            });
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
        if (now < nextWrite) return;
        line = line();
        if (line === null) return;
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
    const closeTheme = watchTheme(process.env.ARCADE_SETTINGS_FILE ||
        '/var/opt/id8-widgets/state/club-dashboard-settings.json', data.setTheme);
    const subscriptions = await subscribe(require('/usr/lib/someip.node'), (name, payload) =>
        data.receive(name, payload, clock()));
    const timer = setInterval(() => data.line(clock(), port.send), SAMPLE_MS);
    subscriptions.start();
    log(`mgu-rpm-feeder ready, waiting for ${device}`);

    await stop;
    clearInterval(timer);
    closeTheme();
    await Promise.all([port.close(), subscriptions.close()]);
    process.stdout.write('mgu-rpm-feeder stopped\n', () => process.exit(0));
}

if (require.main === module) {
    main().catch(err => {
        console.error('mgu-rpm-feeder: ' + err.message);
        process.exit(1);
    });
}

module.exports = { telemetry, serial, subscribe, watchTheme };
