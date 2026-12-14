// Session idle + suspend inhibitor (Keep Awake / Caffeine) via
// org.gnome.SessionManager over the session D-Bus. Releases its cookie cleanly
// on disable or destroy so the desktop never stays stuck awake.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const SM_BUS = 'org.gnome.SessionManager';
const SM_PATH = '/org/gnome/SessionManager';
const SM_IFACE = 'org.gnome.SessionManager';
// 4 = inhibit suspend, 8 = inhibit marking the session as idle.
const INHIBIT_FLAGS = 4 | 8;

export class KeepAwakeInhibitor {
    constructor(onChanged) {
        this._onChanged = onChanged;
        this._cookie = 0;
        this._pending = false;
        this._wanted = false;
    }

    get active() {
        return this._wanted;
    }

    setActive(on) {
        const want = Boolean(on);
        if (want === this._wanted)
            return;
        this._wanted = want;
        this._onChanged();

        if (want)
            this._acquire();
        else
            this._release();
    }

    toggle() {
        this.setActive(!this._wanted);
    }

    _acquire() {
        if (this._cookie || this._pending)
            return;
        this._pending = true;
        Gio.DBus.session.call(
            SM_BUS, SM_PATH, SM_IFACE, 'Inhibit',
            new GLib.Variant('(susu)', ['Liquid Glass Widgets', 0, 'Keep Awake enabled', INHIBIT_FLAGS]),
            new GLib.VariantType('(u)'),
            Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                this._pending = false;
                try {
                    const [cookie] = conn.call_finish(res).deepUnpack();
                    this._cookie = cookie;
                    if (!this._wanted)
                        this._release();
                } catch (e) {
                    console.warn(`liquidglass-widgets: keep awake inhibit: ${e.message}`);
                    this._wanted = false;
                    this._onChanged();
                }
            });
    }

    _release() {
        if (!this._cookie)
            return;
        const cookie = this._cookie;
        this._cookie = 0;
        Gio.DBus.session.call(
            SM_BUS, SM_PATH, SM_IFACE, 'Uninhibit',
            new GLib.Variant('(u)', [cookie]),
            null,
            Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    console.warn(`liquidglass-widgets: keep awake uninhibit: ${e.message}`);
                }
            });
    }

    destroy() {
        this._wanted = false;
        this._release();
        this._onChanged = () => {};
    }
}
