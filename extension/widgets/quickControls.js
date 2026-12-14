// macOS Control Center-style Quick Controls widget: frosted glass pill toggles
// for Dark Mode, Focus (Do Not Disturb), Night Light and Keep Awake (Caffeine),
// synced live with GNOME Settings and org.gnome.SessionManager.
//
// Layouts:
//   0 = Grid (2x2 pill tiles)
//   1 = Bar  (4 tiles in one horizontal row)

import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {rgba} from '../lib/colors.js';
import {DesktopWidget} from '../lib/desktopWidget.js';
import {setSource, TextPainter} from '../lib/draw.js';
import {KeepAwakeInhibitor} from '../lib/inhibit.js';

const PREFIX = 'controls';
const FONT_FAMILY = 'SF Pro Display';
const LAYOUT_BAR = 1;

const TINT_DARK = rgba('#5A9BFF');
const TINT_FOCUS = rgba('#A875FF');
const TINT_NIGHT = rgba('#F59E0B');
const TINT_AWAKE = rgba('#E09B3E');

function roundedRect(cr, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
}

function drawControlGlyph(cr, id, cx, cy, r, fg) {
    cr.save();
    setSource(cr, fg, 0.96);
    const lw = Math.max(1.3, r * 0.16);
    cr.setLineWidth(lw);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);

    switch (id) {
    case 'dark': {
        // Contrast circle (half filled).
        cr.arc(cx, cy, r * 0.72, 0, 2 * Math.PI);
        cr.stroke();
        cr.arc(cx, cy, r * 0.72, -Math.PI / 2, Math.PI / 2);
        cr.closePath();
        cr.fill();
        break;
    }
    case 'focus': {
        // Crescent moon.
        cr.save();
        cr.arc(cx + r * 0.04, cy, r * 0.72, 0.35 * Math.PI, 1.80 * Math.PI);
        cr.arcNegative(cx + r * 0.36, cy - r * 0.16, r * 0.56, 1.55 * Math.PI, 0.55 * Math.PI);
        cr.closePath();
        cr.fill();
        cr.restore();
        break;
    }
    case 'night': {
        // Sun with 8 short rays.
        const inner = r * 0.36;
        cr.arc(cx, cy, inner, 0, 2 * Math.PI);
        cr.fill();
        for (let i = 0; i < 8; i++) {
            const a = (i * Math.PI) / 4;
            cr.moveTo(cx + Math.cos(a) * r * 0.56, cy + Math.sin(a) * r * 0.56);
            cr.lineTo(cx + Math.cos(a) * r * 0.80, cy + Math.sin(a) * r * 0.80);
        }
        cr.stroke();
        break;
    }
    case 'awake': {
        // Coffee cup with two steam wisps.
        const w = r * 0.94;
        const h = r * 0.76;
        const left = cx - w * 0.54;
        const top = cy - h * 0.20;
        roundedRect(cr, left, top, w, h, r * 0.18);
        cr.fill();
        // Handle.
        cr.arc(left + w, top + h * 0.44, h * 0.28, -Math.PI / 2, Math.PI / 2);
        cr.stroke();
        // Saucer line.
        cr.moveTo(left - r * 0.08, top + h + r * 0.14);
        cr.lineTo(left + w + r * 0.08, top + h + r * 0.14);
        cr.stroke();
        // Steam wisps.
        for (const ox of [-r * 0.18, r * 0.14]) {
            cr.moveTo(cx + ox - r * 0.06, top - r * 0.14);
            cr.lineTo(cx + ox - r * 0.02, top - r * 0.42);
        }
        cr.stroke();
        break;
    }
    }
    cr.restore();
}

function trySettings(schemaId) {
    try {
        return new Gio.Settings({schema_id: schemaId});
    } catch {
        return null;
    }
}

export const QuickControlsWidget = GObject.registerClass(
class QuickControlsWidget extends DesktopWidget {
    _init(extension, settings) {
        super._init(extension, settings, PREFIX);

        this._notifSettings = trySettings('org.gnome.desktop.notifications');
        this._colorSettings = trySettings('org.gnome.settings-daemon.plugins.color');
        this._inhibitor = new KeepAwakeInhibitor(() => this._canvas.queue_repaint());

        this._tileRects = [];
        this._hoverId = null;
        this._pressedId = null;

        this._canvas = new St.DrawingArea({reactive: true});
        this._canvas.connect('repaint', () => {
            const cr = this._canvas.get_context();
            this._paint(cr);
            cr.$dispose();
        });
        this._canvas.connect('motion-event', (_a, event) => this._onMotion(event));
        this._canvas.connect('leave-event', () => {
            if (this._hoverId || this._pressedId) {
                this._hoverId = null;
                this._pressedId = null;
                this._canvas.queue_repaint();
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._canvas.connect('button-press-event', (_a, event) => this._onPress(event));
        this._canvas.connect('button-release-event', (_a, event) => this._onRelease(event));
        this.body.add_child(this._canvas);

        this._interfaceSettings.connectObject('changed::color-scheme',
            () => this._canvas.queue_repaint(), this);
        this._notifSettings?.connectObject('changed::show-banners',
            () => this._canvas.queue_repaint(), this);
        this._colorSettings?.connectObject('changed::night-light-enabled',
            () => this._canvas.queue_repaint(), this);
        settings.connectObject(`changed::${PREFIX}-layout`, () => this._loadGeometry(), this);

        this.start();
    }

    get _isBar() {
        return this._settings.get_int(`${PREFIX}-layout`) === LAYOUT_BAR;
    }

    // --- DesktopWidget hooks ---

    sizeKeys() {
        return ['size', 'layout'];
    }

    readSize() {
        const size = this._settings.get_int(`${PREFIX}-size`);
        return this._isBar
            ? [Math.round(size * 2.55), Math.round(size * 0.62)]
            : [Math.round(size * 1.95), size];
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

    _onDestroy() {
        this._notifSettings?.disconnectObject(this);
        this._colorSettings?.disconnectObject(this);
        this._inhibitor.destroy();
        super._onDestroy();
    }

    // --- Controls model ---

    _tiles() {
        const dark = this._interfaceSettings.get_string('color-scheme') === 'prefer-dark';
        const dnd = this._notifSettings ? !this._notifSettings.get_boolean('show-banners') : false;
        const night = this._colorSettings ? this._colorSettings.get_boolean('night-light-enabled') : false;
        const awake = this._inhibitor.active;

        return [
            {
                id: 'dark',
                title: _('Dark Mode'),
                status: dark ? _('On') : _('Off'),
                active: dark,
                tint: TINT_DARK,
                toggle: () => this._interfaceSettings.set_string('color-scheme', dark ? 'default' : 'prefer-dark'),
            },
            {
                id: 'focus',
                title: _('Focus'),
                status: dnd ? _('DND') : _('Off'),
                active: dnd,
                tint: TINT_FOCUS,
                toggle: () => this._notifSettings?.set_boolean('show-banners', dnd),
            },
            {
                id: 'night',
                title: _('Night Light'),
                status: night ? _('On') : _('Off'),
                active: night,
                tint: TINT_NIGHT,
                toggle: () => this._colorSettings?.set_boolean('night-light-enabled', !night),
            },
            {
                id: 'awake',
                title: _('Keep Awake'),
                status: awake ? _('On') : _('Off'),
                active: awake,
                tint: TINT_AWAKE,
                toggle: () => this._inhibitor.toggle(),
            },
        ];
    }

    // --- Pointer interaction ---

    _hitTest(event) {
        const [sx, sy] = event.get_coords();
        const [ok, lx, ly] = this._canvas.transform_stage_point(sx, sy);
        if (!ok)
            return null;
        return this._tileRects.find(r =>
            lx >= r.x && lx <= r.x + r.w && ly >= r.y && ly <= r.y + r.h) ?? null;
    }

    _onMotion(event) {
        const hit = this._hitTest(event);
        const nextId = hit?.tile.id ?? null;
        if (nextId !== this._hoverId) {
            this._hoverId = nextId;
            this._canvas.queue_repaint();
        }
        return Clutter.EVENT_PROPAGATE;
    }

    _onPress(event) {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;
        const hit = this._hitTest(event);
        if (!hit)
            return Clutter.EVENT_PROPAGATE;
        this._pressedId = hit.tile.id;
        this._canvas.queue_repaint();
        return Clutter.EVENT_STOP;
    }

    _onRelease(event) {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY || !this._pressedId)
            return Clutter.EVENT_PROPAGATE;
        const pressed = this._pressedId;
        this._pressedId = null;
        const hit = this._hitTest(event);
        if (hit && hit.tile.id === pressed)
            hit.tile.toggle();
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
        const tiles = this._tiles();
        this._tileRects = [];

        const cols = this._isBar ? 4 : 2;
        const rows = this._isBar ? 1 : 2;
        const base = this._isBar ? height : Math.min(width, height);
        const padX = Math.round(base * 0.095);
        const padY = Math.round(base * 0.085);

        let gridTop = padY;
        if (!this._isBar) {
            const headerSize = Math.max(11, Math.round(base * 0.09));
            setSource(cr, fg, 0.88);
            text.draw(_('Quick Controls'), padX, padY, {
                family: FONT_FAMILY,
                size: headerSize,
                weight: Pango.Weight.MEDIUM,
            }, {align: 0, valign: 0});
            gridTop = padY + headerSize + Math.round(base * 0.065);
        }

        const gap = Math.max(8, Math.round(base * 0.06));
        const tileW = (width - padX * 2 - gap * (cols - 1)) / cols;
        const tileH = (height - gridTop - padY - gap * (rows - 1)) / rows;
        const tileR = Math.min(18, Math.round(tileH * 0.30));

        tiles.forEach((tile, i) => {
            const col = i % cols;
            const row = Math.floor(i / cols);
            const x = padX + col * (tileW + gap);
            const y = gridTop + row * (tileH + gap);
            this._tileRects.push({x, y, w: tileW, h: tileH, tile});

            const hovered = this._hoverId === tile.id;
            const pressed = this._pressedId === tile.id;

            // Pill fill: glowing accent tint when active, subtle glass card when off.
            roundedRect(cr, x, y, tileW, tileH, tileR);
            if (tile.active) {
                const alpha = pressed ? 0.42 : (hovered ? 0.56 : 0.46);
                setSource(cr, tile.tint, c.isSolid ? (c.isLight ? 0.22 : 0.36) : alpha);
                cr.fillPreserve();
                setSource(cr, tile.tint, hovered ? 0.85 : 0.60);
                cr.setLineWidth(1.1);
                cr.stroke();
            } else {
                const alpha = pressed ? c.cardPressOpacity
                    : (hovered ? c.cardHoverOpacity : c.cardBackgroundOpacity);
                setSource(cr, c.cardBackground, alpha);
                cr.fillPreserve();
                setSource(cr, fg, hovered ? 0.24 : 0.14);
                cr.setLineWidth(1);
                cr.stroke();
            }

            // Circular icon badge on left.
            const badgeR = Math.min(tileH * 0.31, tileW * 0.17);
            const iconCx = x + badgeR + Math.round(tileH * 0.18);
            const iconCy = y + tileH / 2;

            cr.newPath();
            cr.arc(iconCx, iconCy, badgeR, 0, 2 * Math.PI);
            if (tile.active)
                setSource(cr, tile.tint, 0.90);
            else
                setSource(cr, fg, c.isLight || c.glassIsLight ? 0.12 : 0.16);
            cr.fill();

            const glyphColor = tile.active ? rgba('#ffffff') : fg;
            drawControlGlyph(cr, tile.id, iconCx, iconCy, badgeR * 0.62, glyphColor);

            // Label + status text.
            const textX = iconCx + badgeR + Math.round(tileH * 0.15);
            const maxW = Math.max(16, x + tileW - textX - 8);
            const titleSize = Math.max(10, Math.round(tileH * 0.25));
            const statusSize = Math.max(9, Math.round(tileH * 0.19));

            setSource(cr, fg, tile.active ? 0.98 : 0.88);
            text.draw(tile.title, textX, iconCy - statusSize * 0.55, {
                family: FONT_FAMILY,
                size: titleSize,
                weight: Pango.Weight.SEMIBOLD,
            }, {align: 0, valign: 0.5, maxWidth: maxW});

            setSource(cr, fg, tile.active ? 0.80 : 0.55);
            text.draw(tile.status, textX, iconCy + titleSize * 0.58, {
                family: FONT_FAMILY,
                size: statusSize,
                weight: Pango.Weight.NORMAL,
            }, {align: 0, valign: 0.5, maxWidth: maxW});
        });
    }
});
