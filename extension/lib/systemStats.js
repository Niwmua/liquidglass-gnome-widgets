// Lightweight Linux telemetry reader for the System Monitor widget:
// CPU (/proc/stat), RAM (/proc/meminfo), temperature (/sys/class/hwmon or
// /sys/class/thermal), and aggregate network throughput (/proc/net/dev).
// Keeps a rolling history of samples for sparklines, with zero external deps.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const HISTORY_LEN = 24;
const PREFERRED_HWMON = ['coretemp', 'k10temp', 'zenpower', 'cpu_thermal', 'thinkpad', 'acpitz'];

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? new TextDecoder().decode(bytes) : null;
    } catch {
        return null;
    }
}

function readCpuTotals() {
    const text = readText('/proc/stat');
    if (!text)
        return null;
    const first = text.split('\n', 1)[0];
    if (!first?.startsWith('cpu '))
        return null;
    const nums = first.trim().split(/\s+/).slice(1).map(Number);
    const idle = (nums[3] || 0) + (nums[4] || 0); // idle + iowait
    const total = nums.reduce((a, b) => a + (b || 0), 0);
    return {idle, total};
}

function readRamPercent() {
    const text = readText('/proc/meminfo');
    if (!text)
        return 0;
    let total = 0;
    let avail = 0;
    for (const line of text.split('\n')) {
        if (line.startsWith('MemTotal:'))
            total = parseInt(line.split(/\s+/)[1], 10) || 0;
        else if (line.startsWith('MemAvailable:'))
            avail = parseInt(line.split(/\s+/)[1], 10) || 0;
        if (total && avail)
            break;
    }
    if (total <= 0)
        return 0;
    return Math.max(0, Math.min(100, Math.round(((total - avail) / total) * 100)));
}

function findTempPath() {
    const candidates = [];
    try {
        const hwmonDir = Gio.File.new_for_path('/sys/class/hwmon');
        const iter = hwmonDir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = iter.next_file(null))) {
            const base = `/sys/class/hwmon/${info.get_name()}`;
            const name = (readText(`${base}/name`) || '').trim().toLowerCase();
            const tempPath = `${base}/temp1_input`;
            if (GLib.file_test(tempPath, GLib.FileTest.EXISTS)) {
                const rank = PREFERRED_HWMON.indexOf(name);
                candidates.push({path: tempPath, rank: rank >= 0 ? rank : 99});
            }
        }
        iter.close(null);
    } catch {
        // Ignore missing /sys/class/hwmon.
    }
    if (candidates.length > 0) {
        candidates.sort((a, b) => a.rank - b.rank);
        return candidates[0].path;
    }

    // Fallback to /sys/class/thermal/thermal_zone*.
    for (let i = 0; i < 8; i++) {
        const p = `/sys/class/thermal/thermal_zone${i}/temp`;
        if (GLib.file_test(p, GLib.FileTest.EXISTS))
            return p;
    }
    return null;
}

function readNetBytes() {
    const text = readText('/proc/net/dev');
    if (!text)
        return 0;
    let total = 0;
    for (const line of text.split('\n').slice(2)) {
        const idx = line.indexOf(':');
        if (idx < 0)
            continue;
        const iface = line.slice(0, idx).trim();
        if (!iface || iface === 'lo')
            continue;
        const cols = line.slice(idx + 1).trim().split(/\s+/);
        total += (Number(cols[0]) || 0) + (Number(cols[8]) || 0);
    }
    return total;
}

export function formatNetRate(bytesPerSec) {
    if (bytesPerSec >= 1024 * 1024 * 100)
        return {value: String(Math.round(bytesPerSec / (1024 * 1024))), unit: 'MB/s'};
    if (bytesPerSec >= 1024 * 1024)
        return {value: (bytesPerSec / (1024 * 1024)).toFixed(1).replace(/\.0$/, ''), unit: 'MB/s'};
    if (bytesPerSec >= 1024)
        return {value: String(Math.round(bytesPerSec / 1024)), unit: 'KB/s'};
    return {value: String(Math.round(bytesPerSec)), unit: 'B/s'};
}

export class SystemStatsSampler {
    constructor() {
        this._prevCpu = readCpuTotals();
        this._prevNet = readNetBytes();
        this._prevTimeUs = GLib.get_monotonic_time();
        this._tempPath = findTempPath();

        this.cpu = 0;
        this.ram = readRamPercent();
        this.tempC = this._readTempC();
        this.netBps = 0;
        this._netPeak = 1024 * 1024; // 1 MB/s floor so the ring scales smoothly

        this.history = {
            cpu: new Array(HISTORY_LEN).fill(0),
            ram: new Array(HISTORY_LEN).fill(this.ram),
            temp: new Array(HISTORY_LEN).fill(this.tempC ?? 0),
            net: new Array(HISTORY_LEN).fill(0),
        };
    }

    _readTempC() {
        if (!this._tempPath)
            return null;
        const raw = parseInt(readText(this._tempPath) || '', 10);
        if (!Number.isFinite(raw))
            return null;
        return Math.round(raw > 1000 ? raw / 1000 : raw);
    }

    _push(arr, value) {
        arr.push(value);
        if (arr.length > HISTORY_LEN)
            arr.shift();
    }

    sample() {
        const nowUs = GLib.get_monotonic_time();
        const dt = Math.max(0.2, (nowUs - this._prevTimeUs) / 1e6);
        this._prevTimeUs = nowUs;

        const cpuNow = readCpuTotals();
        if (cpuNow && this._prevCpu) {
            const dTotal = cpuNow.total - this._prevCpu.total;
            const dIdle = cpuNow.idle - this._prevCpu.idle;
            if (dTotal > 0)
                this.cpu = Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 100)));
        }
        this._prevCpu = cpuNow;

        this.ram = readRamPercent();
        this.tempC = this._readTempC();

        const netNow = readNetBytes();
        const dNet = Math.max(0, netNow - this._prevNet);
        this._prevNet = netNow;
        this.netBps = dNet / dt;
        // Slowly decay peak so the ring adapts to both light and heavy traffic.
        this._netPeak = Math.max(1024 * 1024, this._netPeak * 0.96, this.netBps);

        this._push(this.history.cpu, this.cpu);
        this._push(this.history.ram, this.ram);
        this._push(this.history.temp, this.tempC ?? 0);
        this._push(this.history.net, this.netBps);
    }

    get netRatio() {
        return Math.max(0, Math.min(1, this.netBps / this._netPeak));
    }
}
