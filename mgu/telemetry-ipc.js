'use strict';
const fs = require('fs');
const net = require('net');
const path = require('path');

const DEFAULT_SOCKET = '/var/opt/id8-widgets/state/arcade-telemetry/vehicle.sock';
const MAX_QUEUED_BYTES = 64 * 1024;
const socketPath = () => process.env.ID8_TELEMETRY_SOCKET || DEFAULT_SOCKET;
function nowUs() {
    const t = process.hrtime();
    return t[0] * 1000000 + Math.floor(t[1] / 1000);
}

function displayMode(previous, value) {
    const n = value && value.statusDisplayInstrumentPackM;
    if (n === 0 || n === 'KEINE_AENDERUNG') return previous;
    if (n === 1 || n === 'STANDARD_VIEW') return 'road';
    if (n === 2 || n === 3 || n === 'M_VIEW' || n === 'M_VIEW_PLUS') return 'sport';
    return null;
}

function readLines(socket, receive) {
    let input = '';
    socket.setEncoding('utf8');
    socket.on('error', () => socket.destroy());
    socket.on('data', chunk => {
        input += chunk;
        let end;
        while (!socket.destroyed && (end = input.indexOf('\n')) >= 0) {
            let value;
            try { value = JSON.parse(input.slice(0, end)); }
            catch (_) { socket.destroy(); return; }
            input = input.slice(end + 1);
            receive(value);
        }
    });
}

const encode = message => JSON.stringify(message) + '\n';
function write(socket, line) {
    if (socket.destroyed) return;
    // net.Socket owns the ordered write queue. Bound it independently for each peer.
    if (!socket.write(line) && socket.bufferSize > MAX_QUEUED_BYTES) socket.destroy();
}

function checkDirectory(stat, uid) {
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700)
        throw Error('telemetry directory must be owned by the service user with mode 0700');
}

function openDirectory(dir, uid) {
    const before = fs.lstatSync(dir);
    checkDirectory(before, uid);
    const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_DIRECTORY);
    try {
        const after = fs.fstatSync(fd);
        checkDirectory(after, uid);
        if (after.dev !== before.dev || after.ino !== before.ino) throw Error('telemetry directory changed');
        return fd;
    } catch (error) { fs.closeSync(fd); throw error; }
}

function bind(server, file) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(file, () => { server.removeListener('error', reject); resolve(); });
    });
}

async function removeStale(file, inUse) {
    const before = fs.lstatSync(file);
    if (!before.isSocket() || before.uid !== process.getuid()) throw inUse;
    const stale = await new Promise(resolve => {
        const probe = net.connect(file);
        probe.on('connect', () => { probe.destroy(); resolve(false); });
        probe.on('error', error => resolve(error.code === 'ECONNREFUSED'));
    });
    const after = fs.lstatSync(file);
    if (!stale || !after.isSocket() || after.uid !== process.getuid() ||
        after.dev !== before.dev || after.ino !== before.ino) throw inUse;
    fs.unlinkSync(file);
}

async function listen(file, handlers) {
    const dir = path.dirname(file);
    try { fs.mkdirSync(dir, 0o700); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    let fd;
    if (file === DEFAULT_SOCKET) {
        fd = openDirectory(dir, process.getuid());
        file = '/proc/self/fd/' + fd + '/' + path.basename(file);
    } else checkDirectory(fs.lstatSync(dir), process.getuid());
    const peers = new Set();
    const server = net.createServer(socket => {
        peers.add(socket);
        readLines(socket, message => handlers.message(message, socket));
        socket.on('close', () => { peers.delete(socket); handlers.close(socket); });
        handlers.open(message => write(socket, encode(message)));
    });
    try {
        await bind(server, file).catch(async error => {
            if (error.code !== 'EADDRINUSE') throw error;
            await removeStale(file, error);
            await bind(server, file);
        });
        fs.chmodSync(file, 0o600);
    } catch (error) {
        if (server.listening) server.close();
        if (fd !== undefined) fs.closeSync(fd);
        throw error;
    }
    return {
        broadcast(message) {
            const line = encode(message);
            peers.forEach(socket => write(socket, line));
        },
        close() {
            peers.forEach(socket => socket.destroy());
            return new Promise(resolve => server.close(() => {
                if (fd !== undefined) fs.closeSync(fd);
                resolve();
            }));
        }
    };
}

function connect(handlers, ownerUid) {
    let socket, retry, stopped = false;
    function start() {
        let file = socketPath(), fd;
        if (file === DEFAULT_SOCKET && ownerUid !== undefined) {
            try { fd = openDirectory(path.dirname(file), ownerUid); }
            catch (_) { retry = setTimeout(start, 1000); return; }
            // Linux resolves this through the checked directory even if its parent entry moves.
            file = '/proc/self/fd/' + fd + '/' + path.basename(file);
        }
        const peer = socket = net.connect(file);
        readLines(peer, handlers.message);
        peer.on('connect', () => {
            if (handlers.open) handlers.open(message => write(peer, encode(message)));
        });
        peer.on('close', () => {
            if (fd !== undefined) fs.closeSync(fd);
            socket = null;
            if (!stopped) retry = setTimeout(start, 1000);
        });
    }
    start();
    return {
        send(message) { if (socket && !socket.connecting) write(socket, encode(message)); },
        close() {
            stopped = true;
            clearTimeout(retry);
            if (socket) socket.destroy();
        }
    };
}

module.exports = { DEFAULT_SOCKET, socketPath, nowUs, displayMode, listen, connect, openDirectory };
