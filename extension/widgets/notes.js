// macOS-style Quick Notes widget: warm golden header bar over a Liquid Glass
// body showing either a built-in scratchpad (edited in Widget Settings) or a
// live-monitored local Markdown / plain-text file.
//
// Layouts:
//   0 = Small (square)
//   1 = Wide  (1.85x)
//   2 = Large (1.65x tall)

import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {rgba} from '../lib/colors.js';
import {DesktopWidget} from '../lib/desktopWidget.js';
import {setSource, TextPainter} from '../lib/draw.js';

const PREFIX = 'notes';
const FONT_FAMILY = 'SF Pro Display';
const LAYOUT_WIDE = 1;
const LAYOUT_LARGE = 2;

const HEADER_GOLD = rgba('#C89B32');

function drawNoteIcon(cr, x, y, size, color) {
    cr.save();
    setSource(cr, color, 0.95);
    const lw = Math.max(1.2, size * 0.10);
    cr.setLineWidth(lw);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);

    const r = size * 0.16;
    cr.newSubPath();
    cr.arc(x + size - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + size - r, y + size - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + size - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
    cr.stroke();

    // Three mini horizontal lines inside the page.
    for (let i = 0; i < 3; i++) {
        const ly = y + size * (0.30 + i * 0.20);
        const w = i === 2 ? size * 0.36 : size * 0.54;
        cr.moveTo(x + size * 0.23, ly);
        cr.lineTo(x + size * 0.23 + w, ly);
    }
    cr.stroke();
    cr.restore();
}

// Formats raw note text into renderable lines (heading vs regular/bullet).
function parseNoteLines(raw) {
    const lines = raw.replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let firstSeen = false;

    for (const line of lines) {
        const trimmed = line.trimEnd();
        if (!trimmed.trim()) {
            if (out.length > 0)
                out.push({text: '', heading: false});
            continue;
        }
        const mdHeading = trimmed.match(/^#{1,3}\s+(.*)$/);
        if (mdHeading) {
            firstSeen = true;
            out.push({text: mdHeading[1].trim(), heading: true});
            continue;
        }
        const bullet = trimmed.match(/^\s*[-*•]\s+(.*)$/);
        if (bullet) {
            firstSeen = true;
            out.push({text: `• ${bullet[1]}`, heading: false});
            continue;
        }
        if (!firstSeen) {
            firstSeen = true;
            out.push({text: trimmed.trim(), heading: true});
        } else {
            out.push({text: trimmed.trim(), heading: false});
        }
    }
    return out;
}

export const NotesWidget = GObject.registerClass(
class NotesWidget extends DesktopWidget {
    _init(extension, settings) {
        super._init(extension, settings, PREFIX);

        this._scroll = 0;
        this._maxScroll = 0;
        this._fileMonitor = null;
        this._fileText = null;

        this._canvas = new St.DrawingArea({reactive: true});
        this._canvas.connect('repaint', () => {
            const cr = this._canvas.get_context();
            this._paint(cr);
            cr.$dispose();
        });
        this._canvas.connect('scroll-event', (_a, event) => this._onScroll(event));
        this.body.add_child(this._canvas);

        settings.connectObject(
            `changed::${PREFIX}-layout`, () => this._loadGeometry(),
            `changed::${PREFIX}-title`, () => this._canvas.queue_repaint(),
            `changed::${PREFIX}-content`, () => this._canvas.queue_repaint(),
            `changed::${PREFIX}-file-path`, () => this._watchFile(),
            this);

        this.start();
        this._watchFile();
    }

    get _layout() {
        return this._settings.get_int(`${PREFIX}-layout`);
    }

    get _filePath() {
        return this._settings.get_string(`${PREFIX}-file-path`).trim();
    }

    // --- DesktopWidget hooks ---

    sizeKeys() {
        return ['size', 'layout'];
    }

    readSize() {
        const size = this._settings.get_int(`${PREFIX}-size`);
        if (this._layout === LAYOUT_WIDE)
            return [Math.round(size * 1.85), size];
        if (this._layout === LAYOUT_LARGE)
            return [Math.round(size * 1.65), Math.round(size * 1.65)];
        return [size, size];
    }

    defaultPosition(area, width, height, margin) {
        return [area.x + area.width - width - margin, area.y + area.height - height - margin];
    }

    styleChanged() {
        this._canvas.queue_repaint();
    }

    layoutContent(width, height) {
        this._canvas.set_size(width, height);
        this._canvas.queue_repaint();
    }

    addMenuItems(menu) {
        if (this._filePath) {
            menu.addAction(_('Open Note File'), () => {
                try {
                    const uri = Gio.File.new_for_path(this._filePath).get_uri();
                    Gio.AppInfo.launch_default_for_uri(uri, null);
                } catch (e) {
                    console.warn(`liquidglass-widgets: open note file: ${e.message}`);
                }
            });
        }
        menu.addAction(_('Edit Note…'), () => this._extension.openPreferences());
    }

    _onDestroy() {
        this._clearMonitor();
        super._onDestroy();
    }

    // --- File monitoring ---

    _clearMonitor() {
        this._fileMonitor?.cancel();
        this._fileMonitor = null;
    }

    _watchFile() {
        this._clearMonitor();
        this._fileText = null;
        this._scroll = 0;

        const path = this._filePath;
        if (!path) {
            this._canvas.queue_repaint();
            return;
        }

        const file = Gio.File.new_for_path(path);
        this._readFile(file);
        try {
            this._fileMonitor = file.monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._fileMonitor.connect('changed', (_m, _f, _other, eventType) => {
                if (eventType === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
                    eventType === Gio.FileMonitorEvent.CREATED ||
                    eventType === Gio.FileMonitorEvent.CHANGED)
                    this._readFile(file);
            });
        } catch (e) {
            console.warn(`liquidglass-widgets: watch note ${path}: ${e.message}`);
        }
    }

    _readFile(file) {
        try {
            const [, bytes] = file.load_contents(null);
            this._fileText = new TextDecoder().decode(bytes);
        } catch (e) {
            console.warn(`liquidglass-widgets: read note: ${e.message}`);
            this._fileText = '';
        }
        this._canvas.queue_repaint();
    }

    _onScroll(event) {
        let delta = 0;
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP: delta = -24; break;
        case Clutter.ScrollDirection.DOWN: delta = 24; break;
        case Clutter.ScrollDirection.SMOOTH: delta = event.get_scroll_delta()[1] * 24; break;
        default: return Clutter.EVENT_PROPAGATE;
        }
        if (this._maxScroll <= 0)
            return Clutter.EVENT_PROPAGATE;
        this._scroll = Math.max(0, Math.min(this._maxScroll, this._scroll + delta));
        this._canvas.queue_repaint();
        return Clutter.EVENT_STOP;
    }

    // --- Painting ---

    _paint(cr) {
        const [width, height] = this._canvas.get_surface_size();
        const c = this.colors;
        if (!c || width < 1 || height < 1)
            return;

        const base = Math.min(width, height);
        const headerH = Math.max(32, Math.round(base * 0.22));
        const padX = Math.round(base * 0.095);
        const cornerR = Math.min(this._settings.get_int('corner-radius') * 0.34, base * 0.16);

        // Clip entire card to rounded silhouette so the gold header follows the top edge.
        cr.save();
        cr.newSubPath();
        cr.arc(width - cornerR, cornerR, cornerR, -Math.PI / 2, 0);
        cr.arc(width - cornerR, height - cornerR, cornerR, 0, Math.PI / 2);
        cr.arc(cornerR, height - cornerR, cornerR, Math.PI / 2, Math.PI);
        cr.arc(cornerR, cornerR, cornerR, Math.PI, 3 * Math.PI / 2);
        cr.closePath();
        cr.clip();

        // Warm macOS Notes golden-amber header band.
        const headerAlpha = c.isGlass ? 0.72 : 0.94;
        setSource(cr, HEADER_GOLD, headerAlpha);
        cr.rectangle(0, 0, width, headerH);
        cr.fill();

        const headerTextColor = rgba('#ffffff');
        const iconSize = Math.round(headerH * 0.44);
        drawNoteIcon(cr, padX, (headerH - iconSize) / 2, iconSize, headerTextColor);

        const text = new TextPainter(cr);
        const title = this._settings.get_string(`${PREFIX}-title`).trim() || _('Quick Notes');
        setSource(cr, headerTextColor, 0.96);
        text.draw(title, padX + iconSize + Math.round(base * 0.045), headerH / 2, {
            family: FONT_FAMILY,
            size: Math.max(12, Math.round(base * 0.095)),
            weight: Pango.Weight.SEMIBOLD,
        }, {align: 0, valign: 0.5, maxWidth: width - padX * 2 - iconSize - 10});

        // Body text region.
        const bodyTop = headerH + Math.round(base * 0.065);
        const bodyPadBottom = Math.round(base * 0.07);
        const bodyH = Math.max(10, height - bodyTop - bodyPadBottom);
        const bodyW = Math.max(20, width - padX * 2);

        const raw = this._filePath
            ? (this._fileText ?? '')
            : this._settings.get_string(`${PREFIX}-content`);
        const lines = parseNoteLines(raw);

        if (lines.length === 0) {
            this._maxScroll = 0;
            this._scroll = 0;
            setSource(cr, c.foreground, 0.55);
            text.draw(_('Write a note or link a Markdown file in Widget Settings'), width / 2, bodyTop + bodyH * 0.45, {
                family: FONT_FAMILY,
                size: Math.max(11, Math.round(base * 0.072)),
            }, {align: 0.5, valign: 0.5, maxWidth: bodyW});
            cr.restore();
            return;
        }

        const fontSize = Math.max(11, Math.round(base * 0.076));
        const lineGap = Math.max(4, Math.round(fontSize * 0.34));
        const layout = PangoCairo.create_layout(cr);
        layout.set_width(Math.round(bodyW * Pango.SCALE));
        layout.set_wrap(Pango.WrapMode.WORD_CHAR);

        // Measure total height first for smooth clamping.
        const measured = [];
        let totalH = 0;
        for (const item of lines) {
            if (!item.text) {
                const gap = Math.round(fontSize * 0.6);
                measured.push({item, h: gap});
                totalH += gap;
                continue;
            }
            const desc = new Pango.FontDescription();
            desc.set_family(FONT_FAMILY);
            desc.set_weight(item.heading ? Pango.Weight.SEMIBOLD : Pango.Weight.NORMAL);
            desc.set_absolute_size(fontSize * Pango.SCALE);
            layout.set_font_description(desc);
            layout.set_text(item.text, -1);
            const [, logical] = layout.get_pixel_extents();
            const h = logical.height + lineGap;
            measured.push({item, h, desc});
            totalH += h;
        }

        this._maxScroll = Math.max(0, totalH - bodyH);
        this._scroll = Math.max(0, Math.min(this._maxScroll, this._scroll));

        cr.save();
        cr.rectangle(padX, bodyTop, bodyW, bodyH);
        cr.clip();

        let y = bodyTop - this._scroll;
        for (const row of measured) {
            if (row.item.text && y + row.h >= bodyTop && y <= bodyTop + bodyH) {
                layout.set_font_description(row.desc);
                layout.set_text(row.item.text, -1);
                setSource(cr, c.foreground, row.item.heading ? 0.96 : 0.84);
                cr.moveTo(padX, y);
                PangoCairo.show_layout(cr, layout);
            }
            y += row.h;
        }

        cr.restore();
        cr.restore();
    }
});
