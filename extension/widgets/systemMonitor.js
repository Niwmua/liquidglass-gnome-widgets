// macOS-style System Monitor widget: CPU, RAM, Temperature and Network rings
// with glowing mini sparklines read natively from /proc and /sys
// (lib/systemStats.js).
//
// Layouts:
//   0 = Small (square 2x2 rings)
//   1 = Wide  (4 rings in a row with labels and sparklines)

import Cairo from 'cairo';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {rgba} from '../lib/colors.js';
import {DesktopWidget} from '../lib/desktopWidget.js';
import {setSource, TextPainter} from '../lib/draw.js';
import {formatNetRate, SystemStatsSampler} from '../lib/systemStats.js';

const PREFIX = 'sysmon';
const FONT_FAMILY = 'SF Pro Display';
const LAYOUT_WIDE = 1;
const WIDE_FACTOR = 2.15;

const COLOR_CPU = rgba('#38BDF8');
const COLOR_RAM = rgba('#A855F7');
const COLOR_TEMP = rgba('#FB923C');
const COLOR_TEMP_HOT = rgba('#FF453A');
const COLOR_NET = rgba('#34D399');

export const SystemMonitorWidget = GObject.registerClass(
class SystemMonitorWidget extends DesktopWidget {
    _init(extension, settings) {
        super._init(extension, settings, PREFIX);

        this._sampler = new SystemStatsSampler();
        this._timerId = 0;

        this._canvas = new St.DrawingArea();
        this._canvas.connect('repaint', () => {
            const cr = this._canvas.get_context();
            this._paint(cr);
            cr.$dispose();
        });
        this.body.add_child(this._canvas);

        settings.connectObject(
            `changed::${PREFIX}-layout`, () => this._loadGeometry(),
            `changed::${PREFIX}-interval-sec`, () => this._schedule(),
            'changed::weather-temperature-unit', () => this._canvas.queue_repaint(),
            this);

        this.start();
        this._schedule();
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

    defaultPosition(area, _width, _height, margin) {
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
        menu.addAction(_('Open System Monitor'), () => {
            try {
                const info = Gio.DesktopAppInfo.new('org.gnome.SystemMonitor.desktop') ||
                    Gio.DesktopAppInfo.new('gnome-system-monitor.desktop');
                if (info)
                    info.launch([], null);
                else
                    Gio.Subprocess.new(['gnome-system-monitor'], Gio.SubprocessFlags.NONE);
            } catch (e) {
                console.warn(`liquidglass-widgets: open system monitor: ${e.message}`);
            }
        });
    }

    _onDestroy() {
        if (this._timerId)
            GLib.source_remove(this._timerId);
        this._timerId = 0;
        super._onDestroy();
    }

    _schedule() {
        if (this._timerId)
            GLib.source_remove(this._timerId);
        const secs = Math.max(1, this._settings.get_int(`${PREFIX}-interval-sec`));
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, secs, () => {
            this._sampler.sample();
            this._canvas.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
    }

    // --- Painting ---

    _metrics() {
        const s = this._sampler;
        const useF = this._settings.get_int('weather-temperature-unit') === 1;
        const tempC = s.tempC;
        const tempDisplay = tempC === null
            ? '—'
            : `${useF ? Math.round(tempC * 9 / 5 + 32) : tempC}°${useF ? 'F' : 'C'}`;
        const tempRatio = tempC === null ? 0 : Math.max(0.05, Math.min(1, (tempC - 20) / 75));
        const net = formatNetRate(s.netBps);

        return [
            {
                label: _('CPU'),
                value: `${s.cpu}%`,
                sub: '',
                ratio: s.cpu / 100,
                color: COLOR_CPU,
                history: s.history.cpu,
                max: 100,
            },
            {
                label: _('RAM'),
                value: `${s.ram}%`,
                sub: '',
                ratio: s.ram / 100,
                color: COLOR_RAM,
                history: s.history.ram,
                max: 100,
            },
            {
                label: _('TEMP'),
                value: tempDisplay,
                sub: '',
                ratio: tempRatio,
                color: tempC !== null && tempC >= 80 ? COLOR_TEMP_HOT : COLOR_TEMP,
                history: s.history.temp,
                max: 95,
            },
            {
                label: _('NET'),
                value: net.value,
                sub: net.unit,
                ratio: Math.max(s.netBps > 0 ? 0.08 : 0.02, s.netRatio),
                color: COLOR_NET,
                history: s.history.net,
                max: Math.max(1024 * 64, ...s.history.net),
            },
        ];
    }

    _drawRing(cr, text, cx, cy, r, thickness, m, fg, trackAlpha) {
        // Track.
        cr.save();
        cr.newPath();
        setSource(cr, fg, trackAlpha);
        cr.setLineWidth(thickness);
        cr.arc(cx, cy, r, 0, 2 * Math.PI);
        cr.stroke();

        // Active arc with subtle outer glow.
        const start = -Math.PI / 2;
        const sweep = Math.max(0.06, Math.min(1, m.ratio)) * 2 * Math.PI;
        cr.setLineCap(Cairo.LineCap.ROUND);

        cr.newPath();
        setSource(cr, m.color, 0.25);
        cr.setLineWidth(thickness * 1.7);
        cr.arc(cx, cy, r, start, start + sweep);
        cr.stroke();

        cr.newPath();
        setSource(cr, m.color, 0.96);
        cr.setLineWidth(thickness);
        cr.arc(cx, cy, r, start, start + sweep);
        cr.stroke();
        cr.restore();

        // Centered readout.
        setSource(cr, fg, 0.95);
        if (m.sub) {
            const valSize = Math.max(10, Math.round(r * 0.56));
            const subSize = Math.max(8, Math.round(r * 0.30));
            text.draw(m.value, cx, cy - subSize * 0.42, {
                family: FONT_FAMILY, size: valSize, weight: Pango.Weight.MEDIUM,
            }, {align: 0.5, valign: 0.5, inkCenter: true});
            setSource(cr, fg, 0.68);
            text.draw(m.sub, cx, cy + valSize * 0.48, {
                family: FONT_FAMILY, size: subSize, weight: Pango.Weight.NORMAL,
            }, {align: 0.5, valign: 0.5});
        } else {
            text.draw(m.value, cx, cy, {
                family: FONT_FAMILY,
                size: Math.max(10, Math.round(r * 0.50)),
                weight: Pango.Weight.MEDIUM,
            }, {align: 0.5, valign: 0.5, inkCenter: true});
        }
    }

    _drawSparkline(cr, x, y, w, h, data, maxVal, color) {
        if (!data || data.length < 2)
            return;
        const denom = Math.max(1, maxVal);
        const pts = data.map((v, i) => [
            x + (i / (data.length - 1)) * w,
            y + h - Math.max(0.05, Math.min(1, v / denom)) * h,
        ]);

        // Soft vertical gradient fill under the curve.
        cr.save();
        cr.moveTo(pts[0][0], y + h);
        for (const [px, py] of pts)
            cr.lineTo(px, py);
        cr.lineTo(pts[pts.length - 1][0], y + h);
        cr.closePath();

        const grad = new Cairo.LinearGradient(0, y, 0, y + h);
        grad.addColorStopRGBA(0, color.r, color.g, color.b, 0.32);
        grad.addColorStopRGBA(1, color.r, color.g, color.b, 0.0);
        cr.setSource(grad);
        cr.fill();

        // Crisp sparkline stroke.
        cr.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++)
            cr.lineTo(pts[i][0], pts[i][1]);
        setSource(cr, color, 0.92);
        cr.setLineWidth(1.6);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineJoin(Cairo.LineJoin.ROUND);
        cr.stroke();
        cr.restore();
    }

    _paint(cr) {
        const [width, height] = this._canvas.get_surface_size();
        const c = this.colors;
        if (!c || width < 1 || height < 1)
            return;

        const fg = c.foreground;
        const text = new TextPainter(cr);
        const metrics = this._metrics();
        const trackAlpha = c.isLight || c.glassIsLight ? 0.14 : 0.18;

        if (this._wide) {
            const padX = Math.round(width * 0.055);
            const padY = Math.round(height * 0.085);

            setSource(cr, fg, 0.88);
            text.draw(_('System'), padX, padY, {
                family: FONT_FAMILY,
                size: Math.max(11, Math.round(height * 0.092)),
                weight: Pango.Weight.MEDIUM,
            }, {align: 0, valign: 0});

            const colW = (width - padX * 2) / metrics.length;
            const ringR = Math.min(colW * 0.35, height * 0.215);
            const ringT = Math.max(3.5, ringR * 0.19);
            const ringY = height * 0.44;
            const labelY = ringY + ringR + height * 0.095;
            const sparkY = labelY + height * 0.065;
            const sparkH = Math.max(12, height - sparkY - padY * 0.9);
            const sparkW = colW * 0.68;

            metrics.forEach((m, i) => {
                const cx = padX + colW * (i + 0.5);
                this._drawRing(cr, text, cx, ringY, ringR, ringT, m, fg, trackAlpha);

                setSource(cr, fg, 0.72);
                text.draw(m.label, cx, labelY, {
                    family: FONT_FAMILY,
                    size: Math.max(9, Math.round(height * 0.066)),
                    weight: Pango.Weight.MEDIUM,
                }, {align: 0.5, valign: 0.5, letterSpacing: 0.6});

                this._drawSparkline(cr, cx - sparkW / 2, sparkY, sparkW, sparkH, m.history, m.max, m.color);
            });
            return;
        }

        // Small: 2x2 ring grid with subtle labels underneath.
        const pad = Math.round(width * 0.09);
        const cellW = (width - pad * 2) / 2;
        const cellH = (height - pad * 2) / 2;
        const ringR = Math.min(cellW, cellH) * 0.34;
        const ringT = Math.max(3, ringR * 0.21);

        metrics.forEach((m, i) => {
            const col = i % 2;
            const row = Math.floor(i / 2);
            const cx = pad + cellW * (col + 0.5);
            const cy = pad + cellH * (row + 0.44);
            this._drawRing(cr, text, cx, cy, ringR, ringT, m, fg, trackAlpha);

            setSource(cr, fg, 0.65);
            text.draw(m.label, cx, cy + ringR + cellH * 0.13, {
                family: FONT_FAMILY,
                size: Math.max(9, Math.round(height * 0.062)),
                weight: Pango.Weight.MEDIUM,
            }, {align: 0.5, valign: 0.5});
        });
    }
});
