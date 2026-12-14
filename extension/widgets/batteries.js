// macOS-style Batteries widget: circular colored rings (green / amber / red
// with a charging bolt) for the laptop battery and connected wireless devices
// reported by UPower (lib/batteryData.js).
//
// Layouts:
//   0 = Small (square 2x2 ring grid)
//   1 = Wide  (up to 4 rings in a row with device names and percentages)

import Cairo from 'cairo';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {BatteryWatcher, DeviceKind} from '../lib/batteryData.js';
import {rgba} from '../lib/colors.js';
import {DesktopWidget} from '../lib/desktopWidget.js';
import {setSource, TextPainter} from '../lib/draw.js';

const PREFIX = 'batteries';
const FONT_FAMILY = 'SF Pro Display';
const LAYOUT_WIDE = 1;
const WIDE_FACTOR = 2.15;
const MAX_DEVICES = 4;

const RING_GREEN = rgba('#34D361');
const RING_AMBER = rgba('#FACC15');
const RING_RED = rgba('#FF453A');

function ringColor(pct) {
    if (pct <= 20)
        return RING_RED;
    if (pct <= 40)
        return RING_AMBER;
    return RING_GREEN;
}

function roundedRect(cr, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
}

// Crisp minimal device silhouette drawn centered at (cx, cy) inside a radius `r`.
function drawDeviceGlyph(cr, kind, cx, cy, r, fg) {
    cr.save();
    cr.newPath();
    setSource(cr, fg, 0.92);
    const lw = Math.max(1.2, r * 0.13);
    cr.setLineWidth(lw);
    cr.setLineCap(Cairo.LineCap.ROUND);
    cr.setLineJoin(Cairo.LineJoin.ROUND);

    switch (kind) {
    case DeviceKind.LAPTOP: {
        const w = r * 1.15;
        const h = r * 0.72;
        roundedRect(cr, cx - w / 2, cy - h / 2 - r * 0.08, w, h, r * 0.12);
        cr.stroke();
        cr.moveTo(cx - w * 0.68, cy + h / 2 + r * 0.08);
        cr.lineTo(cx + w * 0.68, cy + h / 2 + r * 0.08);
        cr.stroke();
        break;
    }
    case DeviceKind.HEADPHONES: {
        const ar = r * 0.56;
        cr.arc(cx, cy - r * 0.02, ar, Math.PI, 0);
        cr.stroke();
        const cupW = r * 0.28;
        const cupH = r * 0.52;
        roundedRect(cr, cx - ar - cupW * 0.45, cy - r * 0.02, cupW, cupH, cupW * 0.45);
        cr.fill();
        roundedRect(cr, cx + ar - cupW * 0.55, cy - r * 0.02, cupW, cupH, cupW * 0.45);
        cr.fill();
        break;
    }
    case DeviceKind.MOUSE: {
        const w = r * 0.72;
        const h = r * 1.12;
        roundedRect(cr, cx - w / 2, cy - h / 2, w, h, w / 2);
        cr.fill();
        cr.save();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.moveTo(cx, cy - h * 0.32);
        cr.lineTo(cx, cy - h * 0.06);
        cr.setLineWidth(Math.max(1.3, r * 0.14));
        cr.stroke();
        cr.restore();
        break;
    }
    case DeviceKind.KEYBOARD: {
        const w = r * 1.24;
        const h = r * 0.74;
        roundedRect(cr, cx - w / 2, cy - h / 2, w, h, r * 0.14);
        cr.stroke();
        // Two rows of tiny key dots + spacebar.
        const cols = 4;
        const dotR = Math.max(0.9, r * 0.065);
        for (let row = 0; row < 2; row++) {
            const ky = cy - h * 0.18 + row * h * 0.24;
            for (let col = 0; col < cols; col++) {
                const kx = cx - w * 0.30 + col * (w * 0.60 / (cols - 1));
                cr.arc(kx, ky, dotR, 0, 2 * Math.PI);
                cr.fill();
            }
        }
        cr.moveTo(cx - w * 0.22, cy + h * 0.25);
        cr.lineTo(cx + w * 0.22, cy + h * 0.25);
        cr.stroke();
        break;
    }
    case DeviceKind.PHONE: {
        const w = r * 0.68;
        const h = r * 1.14;
        roundedRect(cr, cx - w / 2, cy - h / 2, w, h, r * 0.15);
        cr.stroke();
        cr.moveTo(cx - w * 0.16, cy + h * 0.32);
        cr.lineTo(cx + w * 0.16, cy + h * 0.32);
        cr.stroke();
        break;
    }
    case DeviceKind.TABLET: {
        const w = r * 0.96;
        const h = r * 1.16;
        roundedRect(cr, cx - w / 2, cy - h / 2, w, h, r * 0.14);
        cr.stroke();
        cr.arc(cx, cy + h * 0.34, Math.max(1, r * 0.06), 0, 2 * Math.PI);
        cr.fill();
        break;
    }
    case DeviceKind.CONTROLLER: {
        const w = r * 1.22;
        const h = r * 0.72;
        roundedRect(cr, cx - w / 2, cy - h / 2, w, h, h * 0.45);
        cr.stroke();
        // D-pad + buttons.
        cr.moveTo(cx - w * 0.26, cy - h * 0.12);
        cr.lineTo(cx - w * 0.26, cy + h * 0.12);
        cr.moveTo(cx - w * 0.34, cy);
        cr.lineTo(cx - w * 0.18, cy);
        cr.stroke();
        cr.arc(cx + w * 0.22, cy - h * 0.08, Math.max(1, r * 0.07), 0, 2 * Math.PI);
        cr.fill();
        cr.arc(cx + w * 0.30, cy + h * 0.08, Math.max(1, r * 0.07), 0, 2 * Math.PI);
        cr.fill();
        break;
    }
    default: {
        // Generic battery cell silhouette.
        const w = r * 1.12;
        const h = r * 0.62;
        roundedRect(cr, cx - w / 2 - r * 0.06, cy - h / 2, w, h, r * 0.14);
        cr.stroke();
        roundedRect(cr, cx + w / 2 - r * 0.01, cy - h * 0.22, r * 0.14, h * 0.44, r * 0.05);
        cr.fill();
        break;
    }
    }
    cr.restore();
}

// Small charging lightning bolt centered at (cx, cy).
function drawBolt(cr, cx, cy, size, fg) {
    cr.save();
    setSource(cr, fg, 0.96);
    cr.moveTo(cx + size * 0.10, cy - size * 0.55);
    cr.lineTo(cx - size * 0.36, cy + size * 0.06);
    cr.lineTo(cx - size * 0.02, cy + size * 0.06);
    cr.lineTo(cx - size * 0.12, cy + size * 0.55);
    cr.lineTo(cx + size * 0.36, cy - size * 0.06);
    cr.lineTo(cx + size * 0.02, cy - size * 0.06);
    cr.closePath();
    cr.fill();
    cr.restore();
}

export const BatteriesWidget = GObject.registerClass(
class BatteriesWidget extends DesktopWidget {
    _init(extension, settings) {
        super._init(extension, settings, PREFIX);

        this._canvas = new St.DrawingArea();
        this._canvas.connect('repaint', () => {
            const cr = this._canvas.get_context();
            this._paint(cr);
            cr.$dispose();
        });
        this.body.add_child(this._canvas);

        this._watcher = new BatteryWatcher();
        this._watcher.connect('changed', () => this._canvas.queue_repaint());

        settings.connectObject(`changed::${PREFIX}-layout`, () => this._loadGeometry(), this);

        this.start();
    }

    get _wide() {
        return this._settings.get_int(`${PREFIX}-layout`) === LAYOUT_WIDE;
    }

    // --- DesktopWidget hooks ---

    sizeKeys() {
        return ['size', 'layout'];
    }

    readSize() {
        const size = this._settings.get_int(`${PREFIX}-size`);
        return this._wide ? [Math.round(size * WIDE_FACTOR), size] : [size, size];
    }

    defaultPosition(area, width, height, margin) {
        return [area.x + margin, area.y + margin];
    }

    styleChanged() {
        this._canvas.queue_repaint();
    }

    layoutContent(width, height) {
        this._canvas.set_size(width, height);
        this._canvas.queue_repaint();
    }

    addMenuItems(menu) {
        menu.addAction(_('Refresh Devices'), () => this._watcher.refresh());
        menu.addAction(_('Power Settings…'), () => {
            try {
                Gio.Subprocess.new(['gnome-control-center', 'power'], Gio.SubprocessFlags.NONE);
            } catch (e) {
                console.warn(`liquidglass-widgets: power settings: ${e.message}`);
            }
        });
    }

    _onDestroy() {
        this._watcher.destroy();
        super._onDestroy();
    }

    // --- Painting ---

    _drawRing(cr, cx, cy, radius, thickness, device, fg, trackAlpha) {
        const pct = device ? device.percentage : 0;
        const startAngle = -Math.PI / 2;

        // Track ring.
        cr.save();
        cr.newPath();
        setSource(cr, fg, trackAlpha);
        cr.setLineWidth(thickness);
        cr.arc(cx, cy, radius, 0, 2 * Math.PI);
        cr.stroke();

        if (device) {
            const sweep = (Math.max(1, pct) / 100) * 2 * Math.PI;
            // Leave a tiny gap at the top when charging so the bolt reads cleanly.
            const gap = device.charging ? 0.22 : 0;
            cr.newPath();
            setSource(cr, ringColor(pct), 0.96);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setLineWidth(thickness);
            cr.arc(cx, cy, radius, startAngle + gap, startAngle + Math.max(gap + 0.05, sweep - gap));
            cr.stroke();

            drawDeviceGlyph(cr, device.kind, cx, cy, radius * 0.52, fg);
            if (device.charging)
                drawBolt(cr, cx, cy - radius, thickness * 1.7, fg);
        }
        cr.restore();
    }

    _paint(cr) {
        const [width, height] = this._canvas.get_surface_size();
        const c = this.colors;
        if (!c || width < 1 || height < 1)
            return;

        const fg = c.foreground;
        const text = new TextPainter(cr);
        const devices = this._watcher.devices.slice(0, MAX_DEVICES);
        const trackAlpha = c.isLight || c.glassIsLight ? 0.14 : 0.18;

        if (this._wide)
            this._paintWide(cr, text, width, height, devices, fg, trackAlpha);
        else
            this._paintSmall(cr, text, width, height, devices, fg, trackAlpha);
    }

    _paintWide(cr, text, width, height, devices, fg, trackAlpha) {
        const padX = Math.round(width * 0.055);
        const padY = Math.round(height * 0.09);

        // Centered header ("Batteries"), matching the concept mockup.
        setSource(cr, fg, 0.92);
        text.draw(_('Batteries'), width / 2, padY, {
            family: FONT_FAMILY,
            size: Math.max(11, Math.round(height * 0.095)),
            weight: Pango.Weight.SEMIBOLD,
        }, {align: 0.5, valign: 0});

        if (devices.length === 0) {
            setSource(cr, fg, 0.55);
            text.draw(_('No battery devices detected'), width / 2, height * 0.54, {
                family: FONT_FAMILY,
                size: Math.max(11, Math.round(height * 0.085)),
            }, {align: 0.5, valign: 0.5, maxWidth: width - padX * 2});
            return;
        }

        const slots = MAX_DEVICES;
        const colW = (width - padX * 2) / slots;
        const ringR = Math.min(colW * 0.34, height * 0.22);
        const ringT = Math.max(3.5, ringR * 0.19);
        const ringY = height * 0.45;
        const nameY = ringY + ringR + height * 0.09;
        const pctY = nameY + height * 0.115;

        for (let i = 0; i < slots; i++) {
            const dev = devices[i] ?? null;
            const cx = padX + colW * (i + 0.5);
            this._drawRing(cr, cx, ringY, ringR, ringT, dev, fg, trackAlpha);

            if (!dev)
                continue;

            setSource(cr, fg, 0.92);
            text.draw(dev.name, cx, nameY, {
                family: FONT_FAMILY,
                size: Math.max(10, Math.round(height * 0.075)),
                weight: Pango.Weight.MEDIUM,
            }, {align: 0.5, valign: 0.5, maxWidth: colW - 6});

            setSource(cr, fg, 0.65);
            text.draw(`${dev.percentage}%`, cx, pctY, {
                family: FONT_FAMILY,
                size: Math.max(10, Math.round(height * 0.072)),
                weight: Pango.Weight.NORMAL,
            }, {align: 0.5, valign: 0.5});
        }
    }

    _paintSmall(cr, text, width, height, devices, fg, trackAlpha) {
        if (devices.length === 0) {
            setSource(cr, fg, 0.55);
            text.draw(_('No batteries'), width / 2, height / 2, {
                family: FONT_FAMILY,
                size: Math.max(11, Math.round(height * 0.085)),
            }, {align: 0.5, valign: 0.5, maxWidth: width * 0.8});
            return;
        }

        const pad = Math.round(width * 0.10);
        const cellW = (width - pad * 2) / 2;
        const cellH = (height - pad * 2) / 2;
        const ringR = Math.min(cellW, cellH) * 0.36;
        const ringT = Math.max(3, ringR * 0.21);

        for (let i = 0; i < MAX_DEVICES; i++) {
            const col = i % 2;
            const row = Math.floor(i / 2);
            const cx = pad + cellW * (col + 0.5);
            const cy = pad + cellH * (row + 0.5);
            const dev = devices[i] ?? null;
            this._drawRing(cr, cx, cy, ringR, ringT, dev, fg, trackAlpha);
        }
    }
});
