// Local photo loader for the Photos widget: scans a folder for images,
// orders or shuffles them, and decodes the current photo asynchronously into
// a Cairo.ImageSurface (capped at MAX_DIM px so large camera photos stay fast).

import Cairo from 'cairo';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const MAX_DIM = 1024;
const IMAGE_RE = /\.(jpe?g|png|webp|avif|bmp)$/i;

export function defaultPhotosFolder() {
    return GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES) || GLib.get_home_dir();
}

function cleanCaption(filename) {
    const stem = filename.replace(/\.[^.]+$/, '');
    // Replace underscores/hyphens with spaces and collapse whitespace.
    return stem.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function shuffle(list) {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

export class PhotoDeck {
    constructor() {
        this._entries = []; // [{path, uri, title, dateLabel}]
        this._index = 0;
        this._cancellable = null;
        this._tmpDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'liquidglass-widgets']);
    }

    get count() {
        return this._entries.length;
    }

    get current() {
        return this._entries[this._index] ?? null;
    }

    async scan(folderPath, {doShuffle = true} = {}) {
        const dirPath = (folderPath || '').trim() || defaultPhotosFolder();
        const dir = Gio.File.new_for_path(dirPath);
        const found = [];

        try {
            const enumerator = await new Promise((resolve, reject) => {
                dir.enumerate_children_async(
                    'standard::name,standard::type,time::modified',
                    Gio.FileQueryInfoFlags.NONE,
                    GLib.PRIORITY_LOW,
                    null,
                    (f, res) => {
                        try {
                            resolve(f.enumerate_children_finish(res));
                        } catch (e) {
                            reject(e);
                        }
                    });
            });

            while (true) {
                const infos = await new Promise((resolve, reject) => {
                    enumerator.next_files_async(64, GLib.PRIORITY_LOW, null, (e, res) => {
                        try {
                            resolve(e.next_files_finish(res));
                        } catch (err) {
                            reject(err);
                        }
                    });
                });
                if (!infos || infos.length === 0)
                    break;
                for (const info of infos) {
                    if (info.get_file_type() !== Gio.FileType.REGULAR)
                        continue;
                    const name = info.get_name();
                    if (!IMAGE_RE.test(name))
                        continue;
                    const child = dir.get_child(name);
                    const mtime = info.get_modification_date_time?.();
                    const dateLabel = mtime
                        ? new Date(mtime.to_unix() * 1000).toLocaleDateString(undefined, {
                            month: 'short', day: 'numeric',
                        })
                        : '';
                    found.push({
                        path: child.get_path(),
                        uri: child.get_uri(),
                        title: cleanCaption(name),
                        dateLabel,
                    });
                }
            }
            enumerator.close_async(GLib.PRIORITY_LOW, null, null);
        } catch (e) {
            console.warn(`liquidglass-widgets: photos scan ${dirPath}: ${e.message}`);
        }

        found.sort((a, b) => a.path.localeCompare(b.path));
        this._entries = doShuffle ? shuffle(found) : found;
        this._index = 0;
        return this._entries.length;
    }

    step(delta) {
        if (this._entries.length === 0)
            return null;
        this._index = (this._index + delta + this._entries.length) % this._entries.length;
        return this.current;
    }

    async loadCurrent() {
        const entry = this.current;
        if (!entry)
            return null;

        this._cancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;

        try {
            const file = Gio.File.new_for_path(entry.path);
            const stream = await new Promise((resolve, reject) => {
                file.read_async(GLib.PRIORITY_DEFAULT, cancellable, (f, res) => {
                    try {
                        resolve(f.read_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            const pixbuf = await new Promise((resolve, reject) => {
                GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, MAX_DIM, MAX_DIM, true,
                    cancellable, (_s, res) => {
                        try {
                            resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res));
                        } catch (e) {
                            reject(e);
                        }
                    });
            });
            if (cancellable.is_cancelled())
                return null;
            const oriented = pixbuf.apply_embedded_orientation?.() ?? pixbuf;
            return {entry, surface: this._toSurface(oriented)};
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.warn(`liquidglass-widgets: photo ${entry.path}: ${e.message}`);
            return null;
        } finally {
            if (this._cancellable === cancellable)
                this._cancellable = null;
        }
    }

    _toSurface(pixbuf) {
        GLib.mkdir_with_parents(this._tmpDir, 0o700);
        const path = GLib.build_filenamev([this._tmpDir, `photo-${GLib.uuid_string_random()}.png`]);
        try {
            const [, buffer] = pixbuf.save_to_bufferv('png', [], []);
            GLib.file_set_contents(path, buffer);
            return Cairo.ImageSurface.createFromPNG(path);
        } finally {
            GLib.unlink(path);
        }
    }

    destroy() {
        this._cancellable?.cancel();
        this._cancellable = null;
        this._entries = [];
    }
}
