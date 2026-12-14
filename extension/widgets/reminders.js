// macOS-style Reminders widget: interactive checklist backed by Evolution Data
// Server tasks (VTODO, via helpers/eds-tasks.js) and/or built-in local items
// stored in GSettings (lib/remindersData.js).
//
// Layouts:
//   0 = Small (square)
//   1 = Wide  (2.15x width)
//   2 = Large (tall list)

import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {rgba} from '../lib/colors.js';
import {DesktopWidget} from '../lib/desktopWidget.js';
import {setSource, TextPainter} from '../lib/draw.js';
import {RemindersStore} from '../lib/remindersData.js';

const PREFIX = 'reminders';
const FONT_FAMILY = 'SF Pro Display';
const LAYOUT_SMALL = 0;
const LAYOUT_WIDE = 1;
const LAYOUT_LARGE = 2;

const ACCENT_BLUE = rgba('#4FA8FF');
const OVERDUE_RED = rgba('#FF5E57');

function roundedRect(cr, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
}

function formatDue(item) {
    if (item.dueLabel)
        return {text: item.dueLabel, overdue: false};
    if (!item.due)
        return {text: '', overdue: false};

    const due = new Date(item.due * 1000);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const dueDay = new Date(due.getFullYear(), due.getMonth(), due.getDate());
    const diffDays = Math.round((dueDay - today) / 86400000);
    const overdue = !item.completed && due < now;

    if (diffDays === 0) {
        if (due.getHours() === 23 && due.getMinutes() === 59)
            return {text: _('Today'), overdue};
        const h = due.getHours() % 12 || 12;
        const m = String(due.getMinutes()).padStart(2, '0');
        return {text: `${h}:${m} ${due.getHours() < 12 ? _('AM') : _('PM')}`, overdue};
    }
    if (diffDays === 1)
        return {text: _('Tomorrow'), overdue: false};
    if (diffDays === -1)
        return {text: _('Yesterday'), overdue};
    return {
        text: due.toLocaleDateString(undefined, {month: 'short', day: 'numeric'}),
        overdue,
    };
}

export const RemindersWidget = GObject.registerClass(
class RemindersWidget extends DesktopWidget {
    _init(extension, settings) {
        super._init(extension, settings, PREFIX);

        this._scroll = 0;
        this._hoverIndex = -1;
        this._rowRects = []; // [{x, y, w, h, item}]

        this._canvas = new St.DrawingArea({reactive: true});
        this._canvas.connect('repaint', () => {
            const cr = this._canvas.get_context();
            this._paint(cr);
            cr.$dispose();
        });
        this._canvas.connect('scroll-event', (_a, event) => this._onScroll(event));
        this._canvas.connect('motion-event', (_a, event) => this._onMotion(event));
        this._canvas.connect('leave-event', () => {
            if (this._hoverIndex !== -1) {
                this._hoverIndex = -1;
                this._canvas.queue_repaint();
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._canvas.connect('button-press-event', (_a, event) => this._onPress(event));
        this.body.add_child(this._canvas);

        this._store = new RemindersStore(extension, settings, () => this._canvas.queue_repaint());

        settings.connectObject(
            `changed::${PREFIX}-layout`, () => this._loadGeometry(),
            `changed::${PREFIX}-show-completed`, () => {
                this._scroll = 0;
                this._canvas.queue_repaint();
            },
            this);

        this.start();
        this._store.start();
    }

    get _layout() {
        return this._settings.get_int(`${PREFIX}-layout`);
    }

    get _showCompleted() {
        return this._settings.get_boolean(`${PREFIX}-show-completed`);
    }

    // --- DesktopWidget hooks ---

    sizeKeys() {
        return ['size', 'layout'];
    }

    readSize() {
        const size = this._settings.get_int(`${PREFIX}-size`);
        if (this._layout === LAYOUT_WIDE)
            return [Math.round(size * 2.15), size];
        if (this._layout === LAYOUT_LARGE)
            return [Math.round(size * 1.65), Math.round(size * 1.7)];
        return [size, size];
    }

    defaultPosition(area, width, _height, margin) {
        return [area.x + area.width - width - margin, area.y + margin];
    }

    styleChanged() {
        this._canvas.queue_repaint();
    }

    layoutContent(width, height) {
        this._canvas.set_size(width, height);
        this._canvas.queue_repaint();
    }

    addMenuItems(menu) {
        menu.addAction(_('Refresh Tasks'), () => this._store.refreshEds());
        menu.addAction(_('Manage Reminders…'), () => this._extension.openPreferences());
    }

    _onDestroy() {
        this._store.destroy();
        super._onDestroy();
    }

    // --- Interaction ---

    _hitTest(event) {
        const [sx, sy] = event.get_coords();
        const [ok, lx, ly] = this._canvas.transform_stage_point(sx, sy);
        if (!ok)
            return -1;
        return this._rowRects.findIndex(r =>
            lx >= r.x && lx <= r.x + r.w && ly >= r.y && ly <= r.y + r.h);
    }

    _onMotion(event) {
        const idx = this._hitTest(event);
        if (idx !== this._hoverIndex) {
            this._hoverIndex = idx;
            this._canvas.queue_repaint();
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _onPress(event) {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        const idx = this._hitTest(event);
        if (idx < 0)
            return Clutter.EVENT_PROPAGATE;
        this._store.toggleItem(this._rowRects[idx].item);
        return Clutter.EVENT_STOP;
    }

    _onScroll(event) {
        let delta = 0;
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.UP: delta = -26; break;
        case Clutter.ScrollDirection.DOWN: delta = 26; break;
        case Clutter.ScrollDirection.SMOOTH: delta = event.get_scroll_delta()[1] * 26; break;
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

        const fg = c.foreground;
        const text = new TextPainter(cr);
        const padX = Math.round(Math.min(width, height) * 0.095);
        const padY = Math.round(Math.min(width, height) * 0.085);
        const base = Math.min(width, height);
        const headerSize = Math.max(12, Math.round(base * 0.098));

        // Header: title on left, open count in sky blue on right.
        setSource(cr, fg, 0.95);
        text.draw(_('Reminders'), padX, padY, {
            family: FONT_FAMILY,
            size: headerSize,
            weight: Pango.Weight.SEMIBOLD,
        }, {align: 0, valign: 0});

        setSource(cr, ACCENT_BLUE, 0.95);
        text.draw(String(this._store.openCount), width - padX, padY, {
            family: FONT_FAMILY,
            size: headerSize,
            weight: Pango.Weight.SEMIBOLD,
        }, {align: 1, valign: 0});

        const items = this._store.getItems({includeCompleted: this._showCompleted});
        const listTop = padY + headerSize + Math.round(base * 0.065);
        const listHeight = height - listTop - padY;
        const listWidth = width - padX * 2;
        this._rowRects = [];

        if (items.length === 0) {
            this._maxScroll = 0;
            this._scroll = 0;
            setSource(cr, fg, 0.55);
            text.draw(_('No reminders — add some in Widget Settings'), width / 2, listTop + listHeight * 0.45, {
                family: FONT_FAMILY,
                size: Math.max(11, Math.round(base * 0.072)),
            }, {align: 0.5, valign: 0.5, maxWidth: listWidth});
            return;
        }

        const rowH = Math.max(24, Math.round(base * 0.145));
        const rowGap = Math.max(4, Math.round(base * 0.028));
        const step = rowH + rowGap;
        const totalH = items.length * step - rowGap;
        this._maxScroll = Math.max(0, totalH - listHeight);
        this._scroll = Math.max(0, Math.min(this._maxScroll, this._scroll));

        cr.save();
        cr.rectangle(padX, listTop, listWidth, listHeight);
        cr.clip();

        const titleSize = Math.max(11, Math.round(base * 0.075));
        const dueSize = Math.max(10, Math.round(base * 0.066));
        const checkR = Math.max(6, Math.round(rowH * 0.27));
        const pillR = Math.round(rowH * 0.48);

        for (let i = 0; i < items.length; i++) {
            const y = listTop + i * step - this._scroll;
            if (y + rowH < listTop || y > listTop + listHeight)
                continue;

            const item = items[i];
            const rect = {x: padX, y, w: listWidth, h: rowH, item};
            const visibleIdx = this._rowRects.length;
            this._rowRects.push(rect);

            // Translucent pill background.
            const bgOpacity = visibleIdx === this._hoverIndex
                ? c.cardHoverOpacity : c.cardBackgroundOpacity;
            roundedRect(cr, padX, y, listWidth, rowH, pillR);
            setSource(cr, c.cardBackground, bgOpacity);
            cr.fill();

            // Circular checkbox.
            const cx = padX + checkR + Math.round(rowH * 0.30);
            const cy = y + rowH / 2;
            const ringAccent = /^#[0-9a-f]{6}/i.test(item.color ?? '')
                ? rgba(item.color.slice(0, 7)) : ACCENT_BLUE;

            if (item.completed) {
                cr.newPath();
                setSource(cr, ringAccent, 0.95);
                cr.arc(cx, cy, checkR, 0, 2 * Math.PI);
                cr.fill();

                cr.save();
                setSource(cr, rgba('#ffffff'), 0.98);
                cr.setLineWidth(Math.max(1.5, checkR * 0.24));
                cr.setLineCap(Cairo.LineCap.ROUND);
                cr.setLineJoin(Cairo.LineJoin.ROUND);
                cr.moveTo(cx - checkR * 0.42, cy + checkR * 0.02);
                cr.lineTo(cx - checkR * 0.10, cy + checkR * 0.34);
                cr.lineTo(cx + checkR * 0.44, cy - checkR * 0.30);
                cr.stroke();
                cr.restore();
            } else {
                cr.save();
                cr.newPath();
                setSource(cr, fg, 0.65);
                cr.setLineWidth(Math.max(1.3, checkR * 0.20));
                cr.arc(cx, cy, checkR - 0.8, 0, 2 * Math.PI);
                cr.stroke();
                cr.restore();
            }

            // Optional right-aligned due label (Wide / Large).
            const due = this._layout !== LAYOUT_SMALL ? formatDue(item) : {text: '', overdue: false};
            let dueWidth = 0;
            const rightPad = Math.round(rowH * 0.38);
            if (due.text) {
                const dueFont = {family: FONT_FAMILY, size: dueSize, weight: Pango.Weight.NORMAL};
                dueWidth = text.width(due.text, dueFont) + 10;
                setSource(cr, due.overdue ? OVERDUE_RED : fg, due.overdue ? 0.95 : 0.60);
                text.draw(due.text, padX + listWidth - rightPad, cy, dueFont, {align: 1, valign: 0.5});
            }

            // Task title.
            const textX = cx + checkR + Math.round(rowH * 0.28);
            const maxTitleW = Math.max(20, padX + listWidth - rightPad - dueWidth - textX);
            setSource(cr, fg, item.completed ? 0.48 : 0.94);
            text.draw(item.title, textX, cy, {
                family: FONT_FAMILY,
                size: titleSize,
                weight: Pango.Weight.NORMAL,
            }, {align: 0, valign: 0.5, maxWidth: maxTitleW});
        }

        cr.restore();
    }
});
