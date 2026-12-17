import express from 'express';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(__dirname, 'dhanytv-main', 'web');
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const MAX_URL = 2048;

const app = express();

/* ---------- Built-in Stream Proxy (/api/proxy) ---------- */
function isBlockedHost(hostname) {
  const h = (hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.localhost')) return true;
  if (h === 'metadata.google.internal') return true;
  if (h.includes(':')) {
    if (h === '::' || h === '::1' || /^fe[89ab]/.test(h) || /^f[cd]/.test(h) || h.startsWith('::ffff:')) return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const a = +m[1], b = +m[2];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
  }
  return false;
}

function absolutize(ref, baseUrl) {
  try { return new URL(ref, baseUrl).toString(); } catch { return ref; }
}

function wrapProxyUrl(absUrl, selfBase, h) {
  let u = `${selfBase}?url=${encodeURIComponent(absUrl)}`;
  if (h) u += `&h=${encodeURIComponent(h)}`;
  return u;
}

function rewriteHls(text, manifestUrl, selfBase, h) {
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (_m, uri) => `URI="${wrapProxyUrl(absolutize(uri, manifestUrl), selfBase, h)}"`);
    }
    return wrapProxyUrl(absolutize(t, manifestUrl), selfBase, h);
  }).join('\n');
}

function rewriteDash(text, manifestUrl, selfBase, h) {
  const baseMatch = text.match(/<BaseURL>\s*([^<]+?)\s*<\/BaseURL>/);
  const docBase = baseMatch ? absolutize(baseMatch[1], manifestUrl) : manifestUrl;
  text = text.replace(/<BaseURL>[\s\S]*?<\/BaseURL>/g, '');

  const abs = (v) => {
    const s = String(v).trim();
    if (/^(?:https?:)?\/\//i.test(s) || /^[a-z][a-z0-9+.-]*:/i.test(s)) return s;
    return absolutize(s, docBase);
  };
  const wrapTpl = (u) => wrapProxyUrl(abs(u), selfBase, h).replace(/%24/g, '$');

  for (const attr of ['media', 'initialization', 'sourceURL']) {
    text = text.replace(new RegExp(`\\b${attr}="([^"]+)"`, 'g'), (_m, u) => `${attr}="${wrapTpl(u)}"`);
  }
  text = text.replace(/(media|initialization|sourceURL)="((?:https?:)?\/\/[^"]+)"/g, (_m, attr, u) => `${attr}="${wrapTpl(u)}"`);
  return text;
}

app.use('/api/proxy', async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range,Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length,Content-Range,Accept-Ranges');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).type('text/plain').send('method not allowed');

  const target = typeof req.query.url === 'string' ? req.query.url : '';
  if (!target) return res.status(400).type('text/plain').send('missing ?url');
  if (target.length > MAX_URL) return res.status(414).type('text/plain').send('url too long');

  let tUrl;
  try { tUrl = new URL(target); } catch { return res.status(400).type('text/plain').send('invalid url'); }
  if (tUrl.protocol !== 'http:' && tUrl.protocol !== 'https:') return res.status(400).type('text/plain').send('scheme not allowed');
  if (isBlockedHost(tUrl.hostname)) return res.status(403).type('text/plain').send('target host blocked');
  if (tUrl.port && !['', '80', '443', '8080', '8443'].includes(tUrl.port)) return res.status(400).type('text/plain').send('port not allowed');

  let extra = {};
  const h = typeof req.query.h === 'string' ? req.query.h : '';
  if (h) {
    try { extra = JSON.parse(Buffer.from(h, 'base64').toString('utf8')); } catch {}
  }

  const fwd = new Headers();
  const ALLOWED_FWD = ['referer', 'user-agent', 'origin'];
  for (const [k, v] of Object.entries(extra)) {
    if (ALLOWED_FWD.includes(String(k).toLowerCase())) fwd.set(k, String(v).slice(0, 512));
  }
  const range = req.headers.range;
  if (range) fwd.set('Range', range);
  if (!fwd.has('User-Agent')) fwd.set('User-Agent', 'Mozilla/5.0 (SmartTV) calanotv-proxy');

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  req.on('close', () => ctrl.abort());

  let upstream;
  try {
    upstream = await fetch(tUrl.toString(), {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: fwd,
      redirect: 'follow',
      signal: ctrl.signal,
    });
  } catch {
    clearTimeout(timer);
    return res.status(502).type('text/plain').send('upstream fetch failed');
  }
  clearTimeout(timer);

  const ct = (upstream.headers.get('Content-Type') || '').toLowerCase();
  const isHls = /mpegurl|m3u8/.test(ct) || /\.m3u8(\?|$)/i.test(target);
  const isDash = /dash\+xml|\.mpd/.test(ct) || /\.mpd(\?|$)/i.test(target);

  res.setHeader('X-Content-Type-Options', 'nosniff');
  for (const k of ['Content-Type', 'Content-Length', 'Accept-Ranges', 'Content-Range', 'Cache-Control']) {
    const val = upstream.headers.get(k);
    if (val) res.setHeader(k, val);
  }

  if (isHls || isDash) {
    const text = await upstream.text();
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.headers['x-forwarded-host'] || req.get('host');
    const selfBase = `${proto}://${host}/api/proxy`;
    const body = isHls ? rewriteHls(text, upstream.url || target, selfBase, h) : rewriteDash(text, upstream.url || target, selfBase, h);
    res.removeHeader('Content-Length');
    res.setHeader('Content-Type', isHls ? 'application/vnd.apple.mpegurl' : 'application/dash+xml');
    return res.status(upstream.status).send(body);
  }

  res.status(upstream.status);
  if (req.method === 'HEAD' || !upstream.body) return res.end();
  const stream = Readable.fromWeb(upstream.body);
  stream.on('error', () => {
    if (!res.headersSent) res.status(502).end();
    else res.end();
  });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
});

/* ---------- Static Web App ---------- */
app.use(
  express.static(WEB_DIR, {
    setHeaders(res, filePath) {
      if (filePath.endsWith('.webmanifest')) {
        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      }
    },
  })
);

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  res.sendFile(path.join(WEB_DIR, 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`calanotv Web listening on http://${HOST}:${PORT}`);
});
