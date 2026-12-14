// Reads GNOME Shell's native Wellbeing screen-time history from
// ~/.local/share/gnome-shell/session-active-history.json (written by
// TimeLimitsManager since GNOME 48) and aggregates active seconds per local
// day for the last 7 days, including live elapsed time for the current session.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const HISTORY_FILE = () => GLib.build_filenamev([
    GLib.get_user_data_dir(), 'gnome-shell', 'session-active-history.json',
]);

// Local YYYY-MM-DD key for a Date.
function dayKey(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

// UserState enum in GNOME Shell's TimeLimitsManager: 0 = INACTIVE, 1 = ACTIVE.
function isActiveState(state) {
    return state === 1 || state === 'active' || state === 'ACTIVE';
}

// Adds [startSec, endSec] (Unix seconds) split across local midnight boundaries
// into the `totals` Map(dayKey -> seconds).
function addInterval(totals, startSec, endSec) {
    if (!(endSec > startSec))
        return;
    let cur = startSec;
    while (cur < endSec) {
        const d = new Date(cur * 1000);
        const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() / 1000;
        const segEnd = Math.min(endSec, nextMidnight);
        const key = dayKey(d);
        totals.set(key, (totals.get(key) ?? 0) + (segEnd - cur));
        cur = segEnd;
    }
}

export function formatDuration(totalSeconds) {
    const mins = Math.max(0, Math.round(totalSeconds / 60));
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h === 0)
        return `${m}m`;
    if (m === 0)
        return `${h}h`;
    return `${h}h ${m}m`;
}

// Parses GNOME's session-active-history.json (transition array or daily-totals
// object) into a 7-day summary ending on `now`.
export function computeWeeklySummary(rawJson, now = new Date()) {
    const totals = new Map();
    const nowSec = Math.floor(now.getTime() / 1000);

    try {
        const parsed = JSON.parse(rawJson);
        const transitions = Array.isArray(parsed)
            ? parsed
            : (Array.isArray(parsed?.transitions) ? parsed.transitions : null);

        if (transitions) {
            const sorted = [...transitions]
                .filter(t => t && Number.isFinite(Number(t.wallTimeSecs ?? t.timestamp)))
                .sort((a, b) => Number(a.wallTimeSecs ?? a.timestamp) - Number(b.wallTimeSecs ?? b.timestamp));

            let activeSince = null;
            for (const t of sorted) {
                const ts = Number(t.wallTimeSecs ?? t.timestamp);
                if (ts > nowSec + 60)
                    continue;
                if (isActiveState(t.newState)) {
                    if (activeSince === null)
                        activeSince = ts;
                } else if (activeSince !== null) {
                    addInterval(totals, activeSince, ts);
                    activeSince = null;
                }
            }
            if (activeSince !== null && activeSince < nowSec)
                addInterval(totals, activeSince, nowSec);
        } else if (parsed && typeof parsed['daily-totals'] === 'object') {
            for (const [k, v] of Object.entries(parsed['daily-totals']))
                totals.set(k, Number(v) || 0);
        }
    } catch {
        // Unreadable or empty history file -> zeros.
    }

    // Rolling 7-day window ending today so the chart stays populated every
    // day of the week (including Monday mornings).
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const letters = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

    const days = [];
    for (let i = 6; i >= 0; i--) {
        const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
        days.push({
            label: letters[d.getDay()],
            seconds: Math.round(totals.get(dayKey(d)) ?? 0),
            isToday: i === 0,
            isFuture: false,
        });
    }

    const activeDays = days.filter(d => d.seconds > 0);
    const avgSeconds = activeDays.length > 0
        ? Math.round(activeDays.reduce((s, d) => s + d.seconds, 0) / activeDays.length)
        : 0;
    const todaySeconds = days[days.length - 1]?.seconds ?? 0;

    let deltaPct = null;
    if (avgSeconds >= 60)
        deltaPct = Math.round(((todaySeconds - avgSeconds) / avgSeconds) * 100);

    return {days, todaySeconds, avgSeconds, deltaPct};
}

export class ScreenTimeStore {
    constructor(onChanged) {
        this._onChanged = onChanged;
        this._monitor = null;
        this._wellbeingSettings = null;
        this.historyEnabled = true;
        this.dailyLimitSeconds = 0;
        this.summary = computeWeeklySummary('[]');

        try {
            this._wellbeingSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.screen-time-limits'});
            this._wellbeingSettings.connectObject(
                'changed::history-enabled', () => this.refresh(),
                'changed::daily-limit-enabled', () => this.refresh(),
                'changed::daily-limit-seconds', () => this.refresh(),
                this);
        } catch {
            // Schema not present on older systems.
        }

        const file = Gio.File.new_for_path(HISTORY_FILE());
        try {
            this._monitor = file.monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._monitor.connect('changed', () => this.refresh());
        } catch {
            // Directory may not exist until Wellbeing writes its first entry.
        }

        this.refresh();
    }

    refresh() {
        if (this._wellbeingSettings) {
            this.historyEnabled = this._wellbeingSettings.get_boolean('history-enabled');
            this.dailyLimitSeconds = this._wellbeingSettings.get_boolean('daily-limit-enabled')
                ? this._wellbeingSettings.get_uint('daily-limit-seconds') : 0;
        }

        let raw = '[]';
        try {
            const [ok, bytes] = GLib.file_get_contents(HISTORY_FILE());
            if (ok)
                raw = new TextDecoder().decode(bytes);
        } catch {
            // Missing file -> empty history.
        }

        this.summary = computeWeeklySummary(raw, new Date());
        this._onChanged();
    }

    destroy() {
        this._wellbeingSettings?.disconnectObject(this);
        this._monitor?.cancel();
        this._monitor = null;
        this._onChanged = () => {};
    }
}
