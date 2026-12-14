// Reads and toggles tasks (VTODO) in Evolution Data Server for the Reminders
// widget, running in its own process so a slow online account can never stall
// GNOME Shell (same design as helpers/calendar-events.js):
//
//   gjs -m eds-tasks.js list
//   gjs -m eds-tasks.js toggle <sourceUid> <taskUid> <0|1>
//
// Output of `list`: [{uid, sourceUid, listName, title, completed, due, color}]
// where `due` is epoch seconds (or 0 when unset).

import ECal from 'gi://ECal?version=2.0';
import EDataServer from 'gi://EDataServer?version=1.2';
import GLib from 'gi://GLib';
import ICalGLib from 'gi://ICalGLib?version=3.0';
import System from 'system';

const CONNECT_TIMEOUT_SECONDS = 15;

function toEpoch(time) {
    if (!time || time.is_null_time())
        return 0;
    if (time.is_date()) {
        return GLib.DateTime.new_local(time.get_year(), time.get_month(), time.get_day(), 23, 59, 0)
            .to_unix();
    }
    if (time.is_utc())
        return time.as_timet();
    const zone = time.get_timezone();
    if (zone)
        return time.as_timet_with_zone(zone);
    return GLib.DateTime.new_local(time.get_year(), time.get_month(), time.get_day(),
        time.get_hour(), time.get_minute(), time.get_second()).to_unix();
}

function listTasks(registry) {
    const localZone = ICalGLib.Timezone.get_builtin_timezone(GLib.TimeZone.new_local().get_identifier());
    const tasks = [];
    const clients = [];

    for (const source of registry.list_enabled(EDataServer.SOURCE_EXTENSION_TASK_LIST)) {
        const ext = source.get_extension(EDataServer.SOURCE_EXTENSION_TASK_LIST);
        if (ext.get_selected && !ext.get_selected())
            continue;

        let client;
        try {
            client = ECal.Client.connect_sync(source, ECal.ClientSourceType.TASKS,
                CONNECT_TIMEOUT_SECONDS, null);
            clients.push(client);
            if (localZone)
                client.set_default_timezone(localZone);
        } catch (e) {
            printerr(`${source.get_display_name()}: ${e.message}`);
            continue;
        }

        const sourceUid = source.get_uid();
        const listName = source.get_display_name();
        const color = ext.get_color?.() || '';

        try {
            const [, comps] = client.get_object_list_sync('#t', null);
            for (const comp of comps ?? []) {
                const status = comp.get_status();
                if (status === ICalGLib.PropertyStatus.CANCELLED)
                    continue;
                const completed = status === ICalGLib.PropertyStatus.COMPLETED ||
                    (comp.get_percentcomplete?.() ?? 0) >= 100;
                const due = toEpoch(comp.get_due?.());
                tasks.push({
                    uid: comp.get_uid() ?? '',
                    sourceUid,
                    listName,
                    title: comp.get_summary() ?? '',
                    completed,
                    due,
                    color,
                });
            }
        } catch (e) {
            printerr(`${listName}: ${e.message}`);
        }
    }

    print(JSON.stringify(tasks));
    return 0;
}

function toggleTask(registry, sourceUid, taskUid, completed) {
    const source = registry.ref_source(sourceUid);
    if (!source) {
        printerr(`unknown task list ${sourceUid}`);
        return 1;
    }

    const client = ECal.Client.connect_sync(source, ECal.ClientSourceType.TASKS,
        CONNECT_TIMEOUT_SECONDS, null);
    const [, icomp] = client.get_object_sync(taskUid, null, null);
    if (!icomp) {
        printerr(`task ${taskUid} not found`);
        return 1;
    }

    if (completed) {
        icomp.set_status(ICalGLib.PropertyStatus.COMPLETED);
        icomp.set_percentcomplete?.(100);
        const now = ICalGLib.Time.new_current_with_zone(ICalGLib.Timezone.get_utc_timezone());
        icomp.set_completed?.(now);
    } else {
        icomp.set_status(ICalGLib.PropertyStatus.NEEDSACTION);
        icomp.set_percentcomplete?.(0);
    }

    client.modify_object_sync(icomp, ECal.ObjModType.THIS, ECal.OperationFlags.NONE, null);
    return 0;
}

function main(args) {
    const [cmd, ...rest] = args;
    const registry = EDataServer.SourceRegistry.new_sync(null);
    try {
        if (cmd === 'list')
            return listTasks(registry);
        if (cmd === 'toggle' && rest.length >= 3)
            return toggleTask(registry, rest[0], rest[1], rest[2] === '1');
        printerr('usage: eds-tasks.js list | toggle <sourceUid> <taskUid> <0|1>');
        return 2;
    } catch (e) {
        printerr(e.message);
        return 1;
    } finally {
        registry.run_dispose();
    }
}

System.exit(main(ARGV));
