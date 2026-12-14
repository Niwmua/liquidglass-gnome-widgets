// macOS-style Photos widget: displays a photo or rotating slideshow from a
// chosen folder inside a Liquid Glass bezel with smooth crossfade transitions
// and an optional minimal bottom-left caption.
//
// Layouts:
//   0 = Small (square)
//   1 = Wide  (1.85x landscape frame)
//   2 = Large (1.6x tall frame)

import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {rgba} from '../lib/colors.js';
import {DesktopWidget} from '../lib/desktopWidget.js';
import {setSource, TextPainter} from '../lib/draw.js';
import {PhotoDeck} from '../lib/photoLoader.js';

const PREFIX = 'photos';
const FONT_FAMILY = 'SF Pro Display';
const LAYOUT_WIDE = 1;
const LAYOUT_LARGE = 2;
const FADE_MS = 450;

function roundedRect(cr, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
}

function drawCover(cr, surface, x, y, w, h, alpha = 1) {
    const sw = surface.getWidth();
    const sh = surface.getHeight();
    if (sw < 1 || sh < 1)
        return;
    const scale = Math.max(w / sw, h / sh);
    const dx = x + (w - sw * scale) / 2;
    const dy = y + (h - sh * scale) / 2;

    cr.save();
    cr.translate(dx, dy);
    cr.scale(scale, scale);
    cr.setSourceSurface(surface, 0, 0);
    cr.getSource().setFilter(Cairo.Filter.GOOD);
    cr.paintWithAlpha(alpha);
    cr.restore();
}

export const PhotosWidget = GObject.registerClass(
class PhotosWidget extends DesktopWidget {
    _init(extension, settings) {
        super._init(extension, settings, PREFIX);

        this._deck = new PhotoDeck();
        this._current = null; // {entry, surface}
        this._previous = null;
        this._fade = 1;
        this._timerId = 0;
        this._destroyed = false;

        this._canvas = new St.DrawingArea();
        this._canvas.connect('repaint', () => {
            const cr = this._canvas.get_context();
            this._paint(cr);
            cr.$dispose();
        });
        this.body.add_child(this._canvas);

        this._fadeTimeline = new Clutter.Timeline({actor: this, duration: FADE_MS});
        this._fadeTimeline.connect('new-frame', () => {
            this._fade = this._fadeTimeline.get_progress();
            this._canvas.queue_repaint();
        });
        this._fadeTimeline.connect('completed', () => {
            this._fade = 1;
            this._previous = null;
            this._canvas.queue_repaint();
        });

        settings.connectObject(
            `changed::${PREFIX}-layout`, () => this._loadGeometry(),
            `changed::${PREFIX}-folder`, () => this._reload(),
            `changed::${PREFIX}-shuffle`, () => this._reload(),
            `changed::${PREFIX}-interval-min`, () => this._schedule(),
            `changed::${PREFIX}-show-caption`, () => this._canvas.queue_repaint(),
            this);

        this.start();
        this._reload();
    }

    get _layout() {
        return this._settings.get_int(`${PREFIX}-layout`);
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
        return [area.x + margin, area.y + area.height - height - margin];
    }

    styleChanged() {
        this._canvas.queue_repaint();
    }

    layoutContent(width, height) {
        this._canvas.set_size(width, height);
        this._canvas.queue_repaint();
    }

    addMenuItems(menu) {
        menu.addAction(_('Next Photo'), () => this._advance(1));
        menu.addAction(_('Previous Photo'), () => this._advance(-1));
        menu.addAction(_('Open Photo'), () => {
            const uri = this._current?.entry?.uri;
            if (!uri)
                return;
            try {
                Gio.AppInfo.launch_default_for_uri(uri, null);
            } catch (e) {
                console.warn(`liquidglass-widgets: open photo: ${e.message}`);
            }
        });
    }

    _onDestroy() {
        this._destroyed = true;
        this._clearTimer();
        this._fadeTimeline.stop();
        this._deck.destroy();
        this._current = null;
        this._previous = null;
        super._onDestroy();
    }

    // --- Slideshow ---

    async _reload() {
        const folder = this._settings.get_string(`${PREFIX}-folder`);
        const doShuffle = this._settings.get_boolean(`${PREFIX}-shuffle`);
        await this._deck.scan(folder, {doShuffle});
        if (this._destroyed)
            return;
        await this._showCurrent(false);
        this._schedule();
    }

    async _advance(delta) {
        if (this._deck.count <= 1)
            return;
        this._deck.step(delta);
        await this._showCurrent(true);
        this._schedule();
    }

    async _showCurrent(animate) {
        const loaded = await this._deck.loadCurrent();
        if (this._destroyed)
            return;
        if (!loaded) {
            this._current = null;
            this._previous = null;
            this._canvas.queue_repaint();
            return;
        }
        if (animate && this._current) {
            this._previous = this._current;
            this._current = loaded;
            this._fade = 0;
            this._fadeTimeline.stop();
            this._fadeTimeline.rewind();
            this._fadeTimeline.start();
        } else {
            this._previous = null;
            this._current = loaded;
            this._fade = 1;
            this._canvas.queue_repaint();
        }
    }

    _schedule() {
        this._clearTimer();
        const minutes = this._settings.get_int(`${PREFIX}-interval-min`);
        if (minutes <= 0 || this._deck.count <= 1)
            return;
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, minutes * 60, () => {
            this._advance(1);
            return GLib.SOURCE_CONTINUE;
        });
    }

    _clearTimer() {
        if (this._timerId)
            GLib.source_remove(this._timerId);
        this._timerId = 0;
    }

    // --- Painting ---

    _paint(cr) {
        const [width, height] = this._canvas.get_surface_size();
        const c = this.colors;
        if (!c || width < 1 || height < 1)
            return;

        const base = Math.min(width, height);
        const bezel = Math.max(6, Math.round(base * 0.045));
        const ix = bezel;
        const iy = bezel;
        const iw = Math.max(1, width - bezel * 2);
        const ih = Math.max(1, height - bezel * 2);
        const radius = Math.max(10, Math.min(this._settings.get_int('corner-radius') * 0.30, base * 0.14));

        if (!this._current?.surface) {
            const text = new TextPainter(cr);
            setSource(cr, c.foreground, 0.55);
            text.draw(_('No photos in folder'), width / 2, height / 2, {
                family: FONT_FAMILY,
                size: Math.max(11, Math.round(base * 0.08)),
            }, {align: 0.5, valign: 0.5, maxWidth: width * 0.8});
            return;
        }

        cr.save();
        roundedRect(cr, ix, iy, iw, ih, radius);
        cr.clip();

        if (this._previous?.surface && this._fade < 1)
            drawCover(cr, this._previous.surface, ix, iy, iw, ih, 1);
        drawCover(cr, this._current.surface, ix, iy, iw, ih, this._fade);

        if (this._settings.get_boolean(`${PREFIX}-show-caption`)) {
            const entry = this._current.entry;
            // Subtle bottom scrim so white text stays crisp over bright photos.
            const scrimH = ih * 0.42;
            const grad = new Cairo.LinearGradient(0, iy + ih - scrimH, 0, iy + ih);
            grad.addColorStopRGBA(0, 0, 0, 0, 0);
            grad.addColorStopRGBA(1, 0, 0, 0, 0.58);
            cr.setSource(grad);
            cr.rectangle(ix, iy + ih - scrimH, iw, scrimH);
            cr.fill();

            const text = new TextPainter(cr);
            const padX = Math.round(base * 0.07);
            const padY = Math.round(base * 0.055);
            const titleSize = Math.max(12, Math.round(base * 0.095));
            const dateSize = Math.max(10, Math.round(base * 0.068));

            const bottomY = iy + ih - padY;
            const white = rgba('#ffffff');
            if (entry.dateLabel) {
                setSource(cr, white, 0.78);
                text.draw(entry.dateLabel, ix + padX, bottomY, {
                    family: FONT_FAMILY,
                    size: dateSize,
                    weight: Pango.Weight.NORMAL,
                }, {align: 0, valign: 1, maxWidth: iw - padX * 2});
            }
            setSource(cr, white, 0.96);
            text.draw(entry.title, ix + padX, entry.dateLabel ? bottomY - dateSize - 3 : bottomY, {
                family: FONT_FAMILY,
                size: titleSize,
                weight: Pango.Weight.SEMIBOLD,
            }, {align: 0, valign: 1, maxWidth: iw - padX * 2});
        }

        // Subtle inner rim highlight.
        roundedRect(cr, ix + 0.5, iy + 0.5, iw - 1, ih - 1, radius);
        setSource(cr, rgba('#ffffff'), 0.16);
        cr.setLineWidth(1);
        cr.stroke();

        cr.restore();
    }
});
