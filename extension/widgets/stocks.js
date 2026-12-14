// macOS-style Stocks & Crypto widget: ticker rows with company/asset name,
// green/red mini sparkline, live price and colored percentage change badge
// fetched without an API key via lib/marketData.js.
//
// Layouts:
//   0 = Small (square, compact rows)
//   1 = Wide  (2.15x, with sparklines)
//   2 = Large (tall, up to 6 visible rows with sparklines)

import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {rgba} from '../lib/colors.js';
import {DesktopWidget} from '../lib/desktopWidget.js';
import {setSource, TextPainter} from '../lib/draw.js';
import {displaySymbol, formatPrice, MarketClient, normalizeSymbol} from '../lib/marketData.js';

const PREFIX = 'stocks';
const FONT_FAMILY = 'SF Pro Display';
const LAYOUT_SMALL = 0;
const LAYOUT_WIDE = 1;
const LAYOUT_LARGE = 2;

const UP_GREEN = rgba('#30D158');
const DOWN_RED = rgba('#FF453A');

function roundedRect(cr, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
}

export const StocksWidget = GObject.registerClass(
class StocksWidget extends DesktopWidget {
    _init(extension, settings) {
        super._init(extension, settings, PREFIX);

        this._scroll = 0;
        this._maxScroll = 0;

        this._canvas = new St.DrawingArea({reactive: true});
        this._canvas.connect('repaint', () => {
            const cr = this._canvas.get_context();
            this._paint(cr);
            cr.$dispose();
        });
        this._canvas.connect('scroll-event', (_a, event) => this._onScroll(event));
        this.body.add_child(this._canvas);

        this._client = new MarketClient(() => this._canvas.queue_repaint());

        settings.connectObject(
            `changed::${PREFIX}-layout`, () => this._loadGeometry(),
            `changed::${PREFIX}-symbols`, () => this._loadSymbols(),
            this);

        this.start();
        this._loadSymbols();
    }

    get _layout() {
        return this._settings.get_int(`${PREFIX}-layout`);
    }

    _loadSymbols() {
        this._scroll = 0;
        this._client.setSymbols(this._settings.get_strv(`${PREFIX}-symbols`));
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
            return [Math.round(size * 1.95), Math.round(size * 1.65)];
        return [size, size];
    }

    defaultPosition(area, _width, height, margin) {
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
        menu.addAction(_('Refresh Quotes'), () => this._client.refresh());
    }

    _onDestroy() {
        this._client.destroy();
        super._onDestroy();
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

    _drawSparkline(cr, x, y, w, h, points, color) {
        if (!points || points.length < 2)
            return;
        const min = Math.min(...points);
        const max = Math.max(...points);
        const span = max - min || 1;

        const coords = points.map((v, i) => [
            x + (i / (points.length - 1)) * w,
            y + h - ((v - min) / span) * h,
        ]);

        cr.save();
        // Subtle gradient wash under the sparkline.
        cr.moveTo(coords[0][0], y + h);
        for (const [px, py] of coords)
            cr.lineTo(px, py);
        cr.lineTo(coords[coords.length - 1][0], y + h);
        cr.closePath();

        const grad = new Cairo.LinearGradient(0, y, 0, y + h);
        grad.addColorStopRGBA(0, color.r, color.g, color.b, 0.24);
        grad.addColorStopRGBA(1, color.r, color.g, color.b, 0.0);
        cr.setSource(grad);
        cr.fill();

        // Crisp sparkline stroke.
        cr.moveTo(coords[0][0], coords[0][1]);
        for (let i = 1; i < coords.length; i++)
            cr.lineTo(coords[i][0], coords[i][1]);
        setSource(cr, color, 0.96);
        cr.setLineWidth(1.8);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineJoin(Cairo.LineJoin.ROUND);
        cr.stroke();

        // Highlight dot on latest point.
        const [lx, ly] = coords[coords.length - 1];
        cr.arc(lx, ly, 2.6, 0, 2 * Math.PI);
        cr.fill();
        cr.restore();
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
        const headerSize = Math.max(11, Math.round(base * 0.092));

        setSource(cr, fg, 0.88);
        text.draw(_('Stocks & Crypto'), padX, padY, {
            family: FONT_FAMILY,
            size: headerSize,
            weight: Pango.Weight.MEDIUM,
        }, {align: 0, valign: 0});

        const symbols = this._settings.get_strv(`${PREFIX}-symbols`).map(normalizeSymbol).filter(Boolean);
        const listTop = padY + headerSize + Math.round(base * 0.055);
        const listH = height - listTop - padY * 0.7;
        const listW = width - padX * 2;

        if (symbols.length === 0) {
            setSource(cr, fg, 0.55);
            text.draw(_('Add tickers in Widget Settings'), width / 2, listTop + listH * 0.45, {
                family: FONT_FAMILY,
                size: Math.max(11, Math.round(base * 0.075)),
            }, {align: 0.5, valign: 0.5, maxWidth: listW});
            return;
        }

        const visibleRows = this._layout === LAYOUT_LARGE ? 5 : 3;
        const rowH = Math.max(36, Math.floor(listH / Math.min(visibleRows, Math.max(3, symbols.length))));
        const totalH = symbols.length * rowH;
        this._maxScroll = Math.max(0, totalH - listH);
        this._scroll = Math.max(0, Math.min(this._maxScroll, this._scroll));

        const symSize = Math.max(11, Math.round(rowH * 0.30));
        const nameSize = Math.max(9, Math.round(rowH * 0.22));
        const priceSize = Math.max(11, Math.round(rowH * 0.29));
        const pillSize = Math.max(9, Math.round(rowH * 0.22));
        const showSpark = this._layout !== LAYOUT_SMALL;

        cr.save();
        cr.rectangle(padX, listTop, listW, listH);
        cr.clip();

        symbols.forEach((sym, i) => {
            const y = listTop + i * rowH - this._scroll;
            if (y + rowH < listTop || y > listTop + listH)
                return;

            const q = this._client.quotes.get(sym);
            const cy = y + rowH / 2;

            // Subtle divider between rows.
            if (i > 0) {
                setSource(cr, fg, c.isLight || c.glassIsLight ? 0.10 : 0.12);
                cr.setLineWidth(1);
                cr.moveTo(padX, y + 0.5);
                cr.lineTo(padX + listW, y + 0.5);
                cr.stroke();
            }

            // Left: symbol + name.
            const leftMaxW = showSpark ? listW * 0.36 : listW * 0.48;
            setSource(cr, fg, 0.96);
            text.draw(q?.display || displaySymbol(sym), padX, cy - nameSize * 0.55, {
                family: FONT_FAMILY,
                size: symSize,
                weight: Pango.Weight.SEMIBOLD,
            }, {align: 0, valign: 0.5, maxWidth: leftMaxW});

            setSource(cr, fg, 0.58);
            text.draw(q?.name || (this._client.failed ? _('Offline') : _('Loading…')), padX, cy + symSize * 0.55, {
                family: FONT_FAMILY,
                size: nameSize,
                weight: Pango.Weight.NORMAL,
            }, {align: 0, valign: 0.5, maxWidth: leftMaxW});

            if (!q)
                return;

            const up = q.changePct >= 0;
            const accent = up ? UP_GREEN : DOWN_RED;

            // Center: mini sparkline in Wide / Large.
            if (showSpark && q.points?.length >= 2) {
                const sparkW = listW * 0.26;
                const sparkH = rowH * 0.44;
                const sparkX = padX + listW * 0.40;
                const sparkY = cy - sparkH / 2;
                this._drawSparkline(cr, sparkX, sparkY, sparkW, sparkH, q.points, accent);
            }

            // Right: price + colored percentage badge pill.
            const rightX = padX + listW;
            setSource(cr, fg, 0.96);
            text.draw(formatPrice(q.price), rightX, cy - pillSize * 0.65, {
                family: FONT_FAMILY,
                size: priceSize,
                weight: Pango.Weight.MEDIUM,
            }, {align: 1, valign: 0.5});

            const pctText = `${up ? '+' : ''}${q.changePct.toFixed(1)}%`;
            const pillFont = {family: FONT_FAMILY, size: pillSize, weight: Pango.Weight.SEMIBOLD};
            const textW = text.width(pctText, pillFont);
            const pillW = Math.max(textW + 12, Math.round(rowH * 1.05));
            const pillH = Math.max(15, Math.round(pillSize * 1.50));
            const pillX = rightX - pillW;
            const pillY = cy + priceSize * 0.14;

            roundedRect(cr, pillX, pillY, pillW, pillH, Math.round(pillH * 0.30));
            setSource(cr, accent, 0.90);
            cr.fill();

            setSource(cr, rgba('#ffffff'), 0.98);
            text.draw(pctText, pillX + pillW / 2, pillY + pillH / 2, pillFont,
                {align: 0.5, valign: 0.5, inkCenter: true});
        });

        cr.restore();
    }
});
