// macOS-style Screen Time widget backed by GNOME's native Wellbeing history
// (lib/screenTimeData.js): today's total duration, delta vs weekly average,
// 7-day glass bar chart with today highlighted and a dashed average line.
//
// Layouts:
//   0 = Small (square)
//   1 = Wide  (2.15x)

import Cairo from 'cairo';
import Gio from 'gi://Gio';
import GnomeDesktop from 'gi://GnomeDesktop';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {rgba} from '../lib/colors.js';
import {DesktopWidget} from '../lib/desktopWidget.js';
import {setSource, TextPainter} from '../lib/draw.js';
import {formatDuration, ScreenTimeStore} from '../lib/screenTimeData.js';

const PREFIX = 'screentime';
const FONT_FAMILY = 'SF Pro Display';
const LAYOUT_WIDE = 1;
const WIDE_FACTOR = 2.15;

const TODAY_TOP = rgba('#62CCFF');
const TODAY_BOTTOM = rgba('#2589F5');

function roundedTopRect(cr, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
}

export const ScreenTimeWidget = GObject.registerClass(
class ScreenTimeWidget extends DesktopWidget {
    _init(extension, settings) {
        super._init(extension, settings, PREFIX);

        this._canvas = new St.DrawingArea();
        this._canvas.connect('repaint', () => {
            const cr = this._canvas.get_context();
            this._paint(cr);
            cr.$dispose();
        });
        this.body.add_child(this._canvas);

        this._store = new ScreenTimeStore(() => this._canvas.queue_repaint());

        this._wallClock = new GnomeDesktop.WallClock();
        this._wallClock.connect('notify::clock', () => this._store.refresh());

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
        menu.addAction(_('Refresh'), () => this._store.refresh());
        menu.addAction(_('Wellbeing Settings…'), () => {
            try {
                Gio.Subprocess.new(['gnome-control-center', 'wellbeing'], Gio.SubprocessFlags.NONE);
            } catch (e) {
                console.warn(`liquidglass-widgets: wellbeing settings: ${e.message}`);
            }
        });
    }

    _onDestroy() {
        this._store.destroy();
        super._onDestroy();
    }

    // --- Painting ---

    _subtitleText(summary) {
        if (!this._store.historyEnabled)
            return _('Enable in GNOME Settings → Wellbeing');
        if (summary.deltaPct === null)
            return _('Weekly activity');
        if (summary.deltaPct === 0)
            return _('On par with average');
        const abs = Math.abs(summary.deltaPct);
        return summary.deltaPct < 0
            ? _('%d% down from avg').replace('%d', abs)
            : _('%d% up from avg').replace('%d', abs);
    }

    _paint(cr) {
        const [width, height] = this._canvas.get_surface_size();
        const c = this.colors;
        if (!c || width < 1 || height < 1)
            return;

        const fg = c.foreground;
        const text = new TextPainter(cr);
        const base = Math.min(width, height);
        const padX = Math.round(base * 0.095);
        const padY = Math.round(base * 0.085);
        const summary = this._store.summary;

        // Header + today's total + delta subtitle.
        const headerSize = Math.max(11, Math.round(base * 0.092));
        const totalSize = Math.max(16, Math.round(base * 0.165));
        const subSize = Math.max(9, Math.round(base * 0.068));

        setSource(cr, fg, 0.88);
        text.draw(_('Screen Time'), padX, padY, {
            family: FONT_FAMILY,
            size: headerSize,
            weight: Pango.Weight.MEDIUM,
        }, {align: 0, valign: 0});

        const totalY = padY + headerSize + Math.round(base * 0.025);
        setSource(cr, fg, 0.96);
        text.draw(formatDuration(summary.todaySeconds), padX, totalY, {
            family: FONT_FAMILY,
            size: totalSize,
            weight: Pango.Weight.SEMIBOLD,
        }, {align: 0, valign: 0});

        const subY = totalY + totalSize + Math.round(base * 0.015);
        setSource(cr, fg, 0.58);
        text.draw(this._subtitleText(summary), padX, subY, {
            family: FONT_FAMILY,
            size: subSize,
            weight: Pango.Weight.NORMAL,
        }, {align: 0, valign: 0, maxWidth: width - padX * 2});

        // 7-day bar chart region.
        const chartTop = subY + subSize + Math.round(base * 0.085);
        const labelH = Math.max(12, Math.round(base * 0.085));
        const chartBottom = height - padY - labelH;
        const chartH = Math.max(24, chartBottom - chartTop);
        const avgLabelW = this._wide ? Math.round(base * 0.16) : 0;
        const chartW = width - padX * 2 - avgLabelW;

        const maxSec = Math.max(
            3600,
            summary.avgSeconds * 1.25,
            this._store.dailyLimitSeconds || 0,
            ...summary.days.map(d => d.seconds),
        );

        // Dashed weekly average (or daily limit) line.
        const refSec = summary.avgSeconds > 0 ? summary.avgSeconds : this._store.dailyLimitSeconds;
        if (refSec > 0) {
            const refY = chartBottom - Math.min(1, refSec / maxSec) * chartH;
            cr.save();
            setSource(cr, fg, 0.34);
            cr.setLineWidth(1);
            cr.setDash([3, 3], 0);
            cr.moveTo(padX, Math.round(refY) + 0.5);
            cr.lineTo(padX + chartW, Math.round(refY) + 0.5);
            cr.stroke();
            cr.restore();

            if (this._wide) {
                setSource(cr, fg, 0.52);
                text.draw(_('avg'), padX + chartW + 6, refY, {
                    family: FONT_FAMILY,
                    size: Math.max(9, Math.round(base * 0.064)),
                }, {align: 0, valign: 0.5});
            }
        }

        // Bars + weekday labels.
        const colW = chartW / summary.days.length;
        const barW = Math.max(8, Math.min(colW * 0.44, base * 0.11));
        const barR = Math.min(6, barW * 0.38);

        summary.days.forEach((day, i) => {
            const cx = padX + colW * (i + 0.5);
            const x = cx - barW / 2;
            const ratio = day.seconds > 0 ? Math.max(0.10, Math.min(1, day.seconds / maxSec)) : 0.06;
            const h = Math.max(barR * 1.5, ratio * chartH);
            const y = chartBottom - h;

            roundedTopRect(cr, x, y, barW, h, barR);
            if (day.isToday) {
                const grad = new Cairo.LinearGradient(0, y, 0, chartBottom);
                grad.addColorStopRGBA(0, TODAY_TOP.r, TODAY_TOP.g, TODAY_TOP.b, 0.96);
                grad.addColorStopRGBA(1, TODAY_BOTTOM.r, TODAY_BOTTOM.g, TODAY_BOTTOM.b, 0.92);
                cr.setSource(grad);
                cr.fill();
            } else {
                const fillAlpha = day.isFuture ? 0.05 : (c.isLight || c.glassIsLight ? 0.14 : 0.16);
                setSource(cr, fg, fillAlpha);
                cr.fillPreserve();
                setSource(cr, fg, day.isFuture ? 0.10 : 0.24);
                cr.setLineWidth(1);
                cr.stroke();
            }

            setSource(cr, fg, day.isToday ? 0.95 : 0.52);
            text.draw(day.label, cx, chartBottom + labelH * 0.62, {
                family: FONT_FAMILY,
                size: Math.max(9, Math.round(base * 0.065)),
                weight: day.isToday ? Pango.Weight.SEMIBOLD : Pango.Weight.NORMAL,
            }, {align: 0.5, valign: 0.5});
        });
    }
});
