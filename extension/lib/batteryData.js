// Live battery levels from UPower (org.freedesktop.UPower on the system bus):
// laptop batteries and connected wireless peripherals (headphones, headsets,
// mice, keyboards, controllers, phones, etc.).
//
// Uses Gio.DBusProxy directly so there is no extra GIR dependency beyond GLib
// and Gio. Emits 'changed' whenever devices appear, vanish or change level.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Signals from 'resource:///org/gnome/shell/misc/signals.js';

const UPOWER_BUS = 'org.freedesktop.UPower';
const UPOWER_PATH = '/org/freedesktop/UPower';

const UPOWER_IFACE = `
<node>
  <interface name="org.freedesktop.UPower">
    <method name="EnumerateDevices">
      <arg type="ao" direction="out" name="devices"/>
    </method>
    <signal name="DeviceAdded">
      <arg type="o" name="device"/>
    </signal>
    <signal name="DeviceRemoved">
      <arg type="o" name="device"/>
    </signal>
  </interface>
</node>`;

const DEVICE_IFACE = `
<node>
  <interface name="org.freedesktop.UPower.Device">
    <property name="Type" type="u" access="read"/>
    <property name="State" type="u" access="read"/>
    <property name="Percentage" type="d" access="read"/>
    <property name="IsPresent" type="b" access="read"/>
    <property name="PowerSupply" type="b" access="read"/>
    <property name="Model" type="s" access="read"/>
    <property name="NativePath" type="s" access="read"/>
    <property name="BatteryLevel" type="u" access="read"/>
  </interface>
</node>`;

const UPowerProxy = Gio.DBusProxy.makeProxyWrapper(UPOWER_IFACE);
const DeviceProxy = Gio.DBusProxy.makeProxyWrapper(DEVICE_IFACE);

// UPower device types (from libupower-glib up-types.h).
export const DeviceKind = {
    LAPTOP: 'laptop',
    HEADPHONES: 'headphones',
    MOUSE: 'mouse',
    KEYBOARD: 'keyboard',
    PHONE: 'phone',
    TABLET: 'tablet',
    CONTROLLER: 'controller',
    SPEAKER: 'speaker',
    WATCH: 'watch',
    OTHER: 'other',
};

// UPower battery states.
export const BatteryState = {
    UNKNOWN: 0,
    CHARGING: 1,
    DISCHARGING: 2,
    EMPTY: 3,
    FULLY_CHARGED: 4,
    PENDING_CHARGE: 5,
    PENDING_DISCHARGE: 6,
};

// Approximate percentage when a peripheral only reports coarse BatteryLevel.
const COARSE_LEVEL_PCT = {
    3: 10,  // LOW
    4: 55,  // NORMAL
    6: 90,  // HIGH
    7: 100, // FULL
};

function classifyType(type, model) {
    const m = (model ?? '').toLowerCase();
    switch (type) {
    case 2: return DeviceKind.LAPTOP;
    case 5: return DeviceKind.MOUSE;
    case 6: return DeviceKind.KEYBOARD;
    case 7: case 11: case 12: return DeviceKind.PHONE;
    case 15: case 21: return DeviceKind.TABLET;
    case 17: case 19: case 24: case 25: case 26: return DeviceKind.HEADPHONES;
    case 18: return DeviceKind.SPEAKER;
    case 13: case 22: return DeviceKind.CONTROLLER;
    case 16: return DeviceKind.WATCH;
    default:
        if (/headphone|headset|airpod|buds|earbud|wh-|wf-|qc\d/.test(m))
            return DeviceKind.HEADPHONES;
        if (/mouse|trackpad|mx master|g pro/.test(m))
            return DeviceKind.MOUSE;
        if (/keyboard|keychron|hhkb/.test(m))
            return DeviceKind.KEYBOARD;
        if (/controller|dualsense|dualshock|xbox|gamepad/.test(m))
            return DeviceKind.CONTROLLER;
        return DeviceKind.OTHER;
    }
}

function defaultLabel(kind) {
    switch (kind) {
    case DeviceKind.LAPTOP: return 'Laptop';
    case DeviceKind.HEADPHONES: return 'Headphones';
    case DeviceKind.MOUSE: return 'Mouse';
    case DeviceKind.KEYBOARD: return 'Keyboard';
    case DeviceKind.PHONE: return 'Phone';
    case DeviceKind.TABLET: return 'Tablet';
    case DeviceKind.CONTROLLER: return 'Controller';
    case DeviceKind.SPEAKER: return 'Speaker';
    case DeviceKind.WATCH: return 'Watch';
    default: return 'Battery';
    }
}

// Short, readable display name for a UPower device.
function friendlyName(kind, model, powerSupply) {
    if (kind === DeviceKind.LAPTOP && powerSupply)
        return 'Laptop';
    const raw = (model ?? '').trim();
    if (!raw || /^bat\d*$/i.test(raw) || raw.length > 26 && /^[0-9a-z_-]+$/i.test(raw))
        return defaultLabel(kind);
    return raw;
}

export class BatteryWatcher extends Signals.EventEmitter {
    constructor() {
        super();
        this._devices = new Map(); // objectPath -> {proxy, propsId, info}
        this._cancellable = new Gio.Cancellable();
        this._addedId = 0;
        this._removedId = 0;
        this._upower = null;

        try {
            this._upower = new UPowerProxy(Gio.DBus.system, UPOWER_BUS, UPOWER_PATH, (proxy, error) => {
                if (error) {
                    if (!error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`liquidglass-widgets: UPower: ${error.message}`);
                    return;
                }
                this._addedId = proxy.connectSignal('DeviceAdded', (_p, _s, [path]) => this._addDevice(path));
                this._removedId = proxy.connectSignal('DeviceRemoved', (_p, _s, [path]) => this._removeDevice(path));
                this.refresh();
            }, this._cancellable);
        } catch (e) {
            console.warn(`liquidglass-widgets: UPower init: ${e.message}`);
        }
    }

    // Sorted list of present battery devices: laptop/power-supply first, then
    // peripherals ordered by path for stable slot assignment.
    get devices() {
        return [...this._devices.values()]
            .map(entry => entry.info)
            .filter(Boolean)
            .sort((a, b) => Number(b.powerSupply) - Number(a.powerSupply) || a.path.localeCompare(b.path));
    }

    refresh() {
        if (!this._upower)
            return;
        this._upower.EnumerateDevicesRemote(([paths] = [[]], error) => {
            if (error) {
                if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    console.warn(`liquidglass-widgets: UPower enumerate: ${error.message}`);
                return;
            }
            const next = new Set(paths);
            for (const path of [...this._devices.keys()]) {
                if (!next.has(path))
                    this._removeDevice(path);
            }
            for (const path of paths)
                this._addDevice(path);
        }, this._cancellable);
    }

    _addDevice(path) {
        if (this._devices.has(path) || path.endsWith('/DisplayDevice'))
            return;
        const entry = {proxy: null, propsId: 0, info: null};
        this._devices.set(path, entry);

        entry.proxy = new DeviceProxy(Gio.DBus.system, UPOWER_BUS, path, (proxy, error) => {
            if (error || !this._devices.has(path))
                return;
            entry.info = this._readDevice(path, proxy);
            entry.propsId = proxy.connect('g-properties-changed', () => {
                entry.info = this._readDevice(path, proxy);
                this.emit('changed');
            });
            this.emit('changed');
        }, this._cancellable);
    }

    _removeDevice(path) {
        const entry = this._devices.get(path);
        if (!entry)
            return;
        if (entry.proxy && entry.propsId)
            entry.proxy.disconnect(entry.propsId);
        this._devices.delete(path);
        this.emit('changed');
    }

    _readDevice(path, proxy) {
        const type = Number(proxy.Type ?? 0);
        // Ignore AC line power (1) and non-present batteries.
        if (type === 1 || type === 0 || !proxy.IsPresent)
            return null;

        const state = Number(proxy.State ?? 0);
        const rawPct = Number(proxy.Percentage ?? -1);
        const coarse = COARSE_LEVEL_PCT[Number(proxy.BatteryLevel ?? 0)];
        const percentage = rawPct > 0 || (rawPct === 0 && !coarse)
            ? Math.max(0, Math.min(100, Math.round(rawPct)))
            : (coarse ?? 0);

        const powerSupply = Boolean(proxy.PowerSupply);
        const kind = classifyType(type, proxy.Model);
        return {
            path,
            kind,
            name: friendlyName(kind, proxy.Model, powerSupply),
            percentage,
            charging: state === BatteryState.CHARGING || state === BatteryState.PENDING_CHARGE,
            fullyCharged: state === BatteryState.FULLY_CHARGED,
            powerSupply,
        };
    }

    destroy() {
        this._cancellable.cancel();
        if (this._upower) {
            if (this._addedId)
                this._upower.disconnectSignal(this._addedId);
            if (this._removedId)
                this._upower.disconnectSignal(this._removedId);
        }
        for (const entry of this._devices.values()) {
            if (entry.proxy && entry.propsId)
                entry.proxy.disconnect(entry.propsId);
        }
        this._devices.clear();
        this.disconnectAll();
    }
}
