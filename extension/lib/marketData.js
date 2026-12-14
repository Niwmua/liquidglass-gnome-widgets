// Market quotes client for the Stocks & Crypto widget: fetches live price,
// daily percentage change and sparkline series via Yahoo Finance's public
// chart endpoint (no API key required) using libsoup 3.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

const CHART_URL = 'https://query1.finance.yahoo.com/v8/finance/chart';
const REFRESH_SECONDS = 15 * 60;
const RETRY_SECONDS = 60;

// Common crypto shorthands -> Yahoo Finance pair symbols.
const CRYPTO_SHORTHAND = new Set([
    'BTC', 'ETH', 'SOL', 'DOGE', 'XRP', 'ADA', 'BNB', 'AVAX', 'DOT', 'LTC', 'LINK', 'TON',
]);

const KNOWN_NAMES = {
    'AAPL': 'Apple',
    'MSFT': 'Microsoft',
    'GOOGL': 'Alphabet',
    'GOOG': 'Alphabet',
    'AMZN': 'Amazon',
    'NVDA': 'NVIDIA',
    'META': 'Meta',
    'TSLA': 'Tesla',
    'BTC-USD': 'Bitcoin',
    'ETH-USD': 'Ethereum',
    'SOL-USD': 'Solana',
    'DOGE-USD': 'Dogecoin',
};

export function normalizeSymbol(raw) {
    const clean = (raw || '').trim().toUpperCase();
    if (!clean)
        return '';
    if (CRYPTO_SHORTHAND.has(clean))
        return `${clean}-USD`;
    return clean;
}

export function displaySymbol(symbol) {
    return symbol.endsWith('-USD') ? symbol.slice(0, -4) : symbol;
}

export function formatPrice(price) {
    if (!Number.isFinite(price))
        return '—';
    if (price >= 10000)
        return Math.round(price).toLocaleString('en-US');
    if (price >= 100)
        return price.toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2});
    if (price >= 1)
        return price.toFixed(2);
    return price.toPrecision(4);
}

export class MarketClient {
    constructor(onChanged) {
        this._onChanged = onChanged;
        this._session = new Soup.Session({
            user_agent: 'Mozilla/5.0 (X11; Linux x86_64) liquidglass-widgets',
            timeout: 15,
        });
        this._cancellable = null;
        this._timerId = 0;
        this._symbols = [];
        this.quotes = new Map(); // normalizedSymbol -> {symbol, display, name, price, changePct, points}
        this.loading = false;
        this.failed = false;
    }

    setSymbols(symbols) {
        const next = [...new Set(symbols.map(normalizeSymbol).filter(Boolean))];
        this._symbols = next;
        for (const key of [...this.quotes.keys()]) {
            if (!next.includes(key))
                this.quotes.delete(key);
        }
        this.refresh();
    }

    async refresh() {
        this._clearTimer();
        this._cancellable?.cancel();
        if (this._symbols.length === 0) {
            this.loading = false;
            this.failed = false;
            this._onChanged();
            return;
        }

        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        this.loading = true;
        this._onChanged();

        let anyOk = false;
        await Promise.all(this._symbols.map(async sym => {
            try {
                const quote = await this._fetchSymbol(sym, cancellable);
                if (cancellable.is_cancelled())
                    return;
                this.quotes.set(sym, quote);
                anyOk = true;
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    console.warn(`liquidglass-widgets: quote ${sym}: ${e.message}`);
            }
        }));

        if (cancellable.is_cancelled())
            return;
        this.loading = false;
        this.failed = !anyOk && this.quotes.size === 0;
        this._onChanged();
        this._schedule(anyOk ? REFRESH_SECONDS : RETRY_SECONDS);
    }

    async _fetchSymbol(sym, cancellable) {
        const url = `${CHART_URL}/${encodeURIComponent(sym)}?range=5d&interval=1h`;
        const message = Soup.Message.new('GET', url);
        const bytes = await new Promise((resolve, reject) => {
            this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
                try {
                    const data = s.send_and_read_finish(res);
                    if (message.get_status() !== Soup.Status.OK)
                        throw new Error(`HTTP ${message.get_status()}`);
                    resolve(data);
                } catch (e) {
                    reject(e);
                }
            });
        });

        const json = JSON.parse(new TextDecoder().decode(bytes.get_data()));
        const result = json?.chart?.result?.[0];
        if (!result)
            throw new Error('empty chart response');

        const meta = result.meta ?? {};
        const closes = (result.indicators?.quote?.[0]?.close ?? []).filter(v => Number.isFinite(v));
        const price = Number(meta.regularMarketPrice ?? closes[closes.length - 1]);
        const prevClose = Number(meta.chartPreviousClose ?? meta.previousClose ?? closes[0] ?? price);
        const changePct = prevClose > 0 ? ((price - prevClose) / prevClose) * 100 : 0;

        // Downsample sparkline to at most 28 points for crisp smooth curves.
        let points = closes;
        if (points.length > 28) {
            const sampled = [];
            for (let i = 0; i < 28; i++) {
                const idx = Math.round((i / 27) * (points.length - 1));
                sampled.push(points[idx]);
            }
            points = sampled;
        }

        const rawName = (meta.shortName || KNOWN_NAMES[sym] || displaySymbol(sym))
            .replace(/\s+USD$/i, '')
            .replace(/,?\s*(Inc\.?|Corp\.?|Corporation|Ltd\.?)$/i, '')
            .trim();

        return {
            symbol: sym,
            display: displaySymbol(sym),
            name: KNOWN_NAMES[sym] || rawName,
            price,
            changePct,
            points,
        };
    }

    _schedule(seconds) {
        this._clearTimer();
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, seconds, () => {
            this._timerId = 0;
            this.refresh();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearTimer() {
        if (this._timerId)
            GLib.source_remove(this._timerId);
        this._timerId = 0;
    }

    destroy() {
        this._clearTimer();
        this._cancellable?.cancel();
        this._session.abort();
        this._onChanged = () => {};
    }
}
