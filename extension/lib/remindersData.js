// Reminders backend combining built-in local reminders (stored in GSettings)
// with optional Evolution Data Server (GNOME Tasks / CalDAV / Nextcloud) tasks
// read via helpers/eds-tasks.js in a separate process.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const REFRESH_MINUTES = 10;
const HELPER_TIMEOUT_SECONDS = 60;

export function parseLocalReminders(raw) {
    if (!raw)
        return [];
    try {
        const list = JSON.parse(raw);
        if (!Array.isArray(list))
            return [];
        return list
            .filter(item => item && typeof item.title === 'string' && item.title.trim())
            .map((item, idx) => ({
                id: String(item.id || `local-${idx}`),
                title: item.title.trim(),
                dueLabel: typeof item.dueLabel === 'string' ? item.dueLabel.trim() : '',
                completed: Boolean(item.completed),
                source: 'local',
                due: 0,
                color: '',
            }));
    } catch {
        return [];
    }
}

export class RemindersStore {
    constructor(extension, settings, onChanged) {
        this._settings = settings;
        this._onChanged = onChanged;
        this._helper = extension.dir.get_child('helpers').get_child('eds-tasks.js').get_path();
        this._gjs = GLib.find_program_in_path('gjs');
        this._edsTasks = [];
        this._subprocess = null;
        this._timeoutId = 0;
        this._refreshId = 0;
        this.edsLoaded = false;

        this._settings.connectObject(
            'changed::reminders-local-items', () => this._notify(),
            'changed::reminders-use-eds', () => {
                if (this._useEds)
                    this.refreshEds();
                else
                    this._edsTasks = [];
                this._notify();
            },
            this);
    }

    get _useEds() {
        return this._settings.get_boolean('reminders-use-eds');
    }

    start() {
        if (this._useEds)
            this.refreshEds();
        if (!this._refreshId) {
            this._refreshId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, REFRESH_MINUTES * 60, () => {
                if (this._useEds)
                    this.refreshEds();
                return GLib.SOURCE_CONTINUE;
            });
        }
    }

    // Returns combined local + EDS items sorted with open items first, then due date.
    getItems({includeCompleted = true} = {}) {
        const local = parseLocalReminders(this._settings.get_string('reminders-local-items'));
        const eds = this._useEds ? this._edsTasks : [];
        let all = [...local, ...eds];
        if (!includeCompleted)
            all = all.filter(item => !item.completed);
        all.sort((a, b) => {
            if (a.completed !== b.completed)
                return Number(a.completed) - Number(b.completed);
            if (a.due && b.due)
                return a.due - b.due;
            if (a.due || b.due)
                return a.due ? -1 : 1;
            return 0;
        });
        return all;
    }

    get openCount() {
        const local = parseLocalReminders(this._settings.get_string('reminders-local-items'));
        const eds = this._useEds ? this._edsTasks : [];
        return [...local, ...eds].filter(i => !i.completed).length;
    }

    toggleItem(item) {
        const nextCompleted = !item.completed;
        if (item.source === 'local') {
            const list = parseLocalReminders(this._settings.get_string('reminders-local-items'));
            const target = list.find(x => x.id === item.id);
            if (!target)
                return;
            target.completed = nextCompleted;
            this._settings.set_string('reminders-local-items', JSON.stringify(list.map(x => ({
                id: x.id,
                title: x.title,
                dueLabel: x.dueLabel,
                completed: x.completed,
            }))));
            return;
        }

        // Optimistically update EDS task in memory, then persist out of process.
        const target = this._edsTasks.find(x => x.sourceUid === item.sourceUid && x.uid === item.uid);
        if (target)
            target.completed = nextCompleted;
        this._notify();

        if (!this._gjs || !item.sourceUid || !item.uid)
            return;
        try {
            const proc = Gio.Subprocess.new(
                [this._gjs, '-m', this._helper, 'toggle', item.sourceUid, item.uid, nextCompleted ? '1' : '0'],
                Gio.SubprocessFlags.STDERR_PIPE);
            proc.communicate_utf8_async(null, null, (p, res) => {
                try {
                    const [, , stderr] = p.communicate_utf8_finish(res);
                    if (!p.get_successful()) {
                        console.warn(`liquidglass-widgets: toggle reminder: ${stderr?.trim() || 'failed'}`);
                        this.refreshEds();
                    }
                } catch (e) {
                    console.warn(`liquidglass-widgets: toggle reminder: ${e.message}`);
                }
            });
        } catch (e) {
            console.warn(`liquidglass-widgets: toggle reminder: ${e.message}`);
        }
    }

    refreshEds() {
        if (this._subprocess || !this._gjs || !this._useEds)
            return;
        let proc;
        try {
            proc = Gio.Subprocess.new(
                [this._gjs, '-m', this._helper, 'list'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (e) {
            console.warn(`liquidglass-widgets: reminders helper: ${e.message}`);
            return;
        }

        this._subprocess = proc;
        this._timeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, HELPER_TIMEOUT_SECONDS, () => {
            this._timeoutId = 0;
            proc.force_exit();
            return GLib.SOURCE_REMOVE;
        });

        proc.communicate_utf8_async(null, null, (p, res) => {
            if (this._timeoutId)
                GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
            this._subprocess = null;
            try {
                const [, stdout, stderr] = p.communicate_utf8_finish(res);
                if (stderr?.trim())
                    console.warn(`liquidglass-widgets: reminders: ${stderr.trim()}`);
                if (!p.get_successful())
                    return;
                const raw = JSON.parse(stdout || '[]');
                this._edsTasks = raw.map(t => ({
                    id: `eds:${t.sourceUid}:${t.uid}`,
                    uid: t.uid,
                    sourceUid: t.sourceUid,
                    title: t.title || 'Untitled reminder',
                    completed: Boolean(t.completed),
                    due: Number(t.due || 0),
                    dueLabel: '',
                    color: t.color || '',
                    source: 'eds',
                }));
                this.edsLoaded = true;
                this._notify();
            } catch (e) {
                console.warn(`liquidglass-widgets: reminders parse: ${e.message}`);
            }
        });
    }

    _notify() {
        this._onChanged();
    }

    destroy() {
        this._settings.disconnectObject(this);
        if (this._refreshId)
            GLib.source_remove(this._refreshId);
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._refreshId = this._timeoutId = 0;
        this._subprocess?.force_exit();
        this._subprocess = null;
        this._onChanged = () => {};
    }
}
