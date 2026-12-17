// player.js — pemutar multi-format dengan anti-buffering & ABR adaptif:
//   HLS (.m3u8) -> hls.js (fallback native Safari)
//   DASH (.mpd) + DRM (ClearKey / Widevine) -> Shaka Player (EME)
// Integrasi stream-proxy (Fase 2) untuk inject header + atasi CORS.

import { needsProxy, needsHeaders, isMixedContent, hasProxy, proxify, getProxyBase, isCorsOpen } from './proxy.js';

export class Player {
  constructor(videoEl, { onState, retryDelay = 1500 } = {}) {
    this.video = videoEl;
    this.retryDelay = retryDelay;
    this.state = null;
    this.hls = null;
    this.shaka = null;
    this.onState = onState || (() => {});
    this.current = null;
    this.levels = [];
    this._gen = 0;
    this._stallTimer = null;
    this._onWaiting = null;
    this._onPlaying = null;
  }

  _set(state, msg) { this.state = state; this.onState(state, msg); }
  _stale(gen) { return gen !== this._gen; }

  _clearStallWatchdog() {
    if (this._stallTimer) { clearTimeout(this._stallTimer); this._stallTimer = null; }
    if (this._onWaiting) { this.video.removeEventListener?.('waiting', this._onWaiting); this._onWaiting = null; }
    if (this._onPlaying) { this.video.removeEventListener?.('playing', this._onPlaying); this._onPlaying = null; }
  }

  destroy() {
    this._gen++;
    this._clearStallWatchdog();
    if (this.hls) { try { this.hls.destroy(); } catch {} this.hls = null; }
    if (this.shaka) { try { this.shaka.destroy(); } catch {} this.shaka = null; }
    try { this.video.removeAttribute('src'); this.video.load(); } catch {}
  }

  async play(channel) {
    this.destroy();
    const gen = this._gen;
    this.current = channel;
    this.levels = [];
    this._set('loading');

    const proxyReady = hasProxy();
    const useProxy = needsProxy(channel) && proxyReady;

    if (needsProxy(channel) && !proxyReady) {
      if (!needsHeaders(channel) && isMixedContent(channel.url)) {
        this._set('error', 'Stream ini memakai http:// yang diblokir browser di situs https → aktifkan Stream Proxy di Pengaturan (⚙) untuk memutarnya.');
      } else {
        this._set('error', 'Channel ini butuh header khusus (Referer/User-Agent) → aktifkan Stream Proxy di Pengaturan (⚙) untuk memutarnya. Bisa juga geo-locked di luar Indonesia.');
      }
      return;
    }

    try {
      if (channel.type === 'dash' || channel.drm) {
        await this._playShaka(channel, useProxy, gen);
      } else {
        await this._playHls(channel, useProxy, gen);
      }
    } catch {
      if (this._stale(gen)) return;
      this._set('error', friendlyError(channel, 'fatal'));
    }
  }

  /* ---------------- HLS (hls.js) ---------------- */
  async _playHls(channel, useProxy, gen = this._gen) {
    const url = useProxy && !isCorsOpen(channel.url) ? proxify(channel.url, channel.headers) : channel.url;

    // Hanya probe cepat jika URL astatv atau tanpa ekstensi .m3u8 (hindari dobel fetch yang memperlambat start).
    const needDashProbe = /astatv(?:-api)?\.pages\.dev|astatv\.karaa\.web\.id/i.test(channel.url) || !/\.m3u8(\?|$)/i.test(channel.url);
    if (needDashProbe) {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const t = ctrl ? setTimeout(() => ctrl.abort(), 2500) : null;
      try {
        const probe = await fetch(url, { cache: 'no-store', signal: ctrl?.signal });
        if (probe.ok) {
          const ct = (probe.headers?.get?.('content-type') || '').toLowerCase();
          if (ct.includes('dash')) {
            if (t) clearTimeout(t);
            if (this._stale(gen)) return;
            return this._playShaka({ ...channel, type: 'dash' }, useProxy, gen);
          }
          const head = (await probe.text()).slice(0, 600);
          if (t) clearTimeout(t);
          if (this._stale(gen)) return;
          if (/<MPD[\s>]/i.test(head)) return this._playShaka({ ...channel, type: 'dash' }, useProxy, gen);
        }
      } catch {}
      if (t) clearTimeout(t);
    }
    if (this._stale(gen)) return;

    const canNative = this.video.canPlayType('application/vnd.apple.mpegurl');
    if (canNative && !window.Hls) { this._attachNative(url); return; }

    if (window.Hls && window.Hls.isSupported()) {
      const hls = new window.Hls({
        enableWorker: true,
        startLevel: -1,
        abrEwmaDefaultEstimate: 500000,   // mulai cepat ~500kbps agar tidak buffering di awal
        abrBandWidthFactor: 0.85,
        abrBandWidthUpFactor: 0.6,
        capLevelToPlayerSize: true,
        maxBufferLength: 20,
        maxMaxBufferLength: 45,
        backBufferLength: 12,
        maxBufferHole: 0.5,
        nudgeOffset: 0.25,
        nudgeMaxRetry: 8,
        liveSyncDurationCount: 3,
        liveMaxLatencyDurationCount: 8,
        manifestLoadingTimeOut: 12000,
        manifestLoadingMaxRetry: 3,
        manifestLoadingRetryDelay: 600,
        levelLoadingTimeOut: 12000,
        levelLoadingMaxRetry: 3,
        levelLoadingRetryDelay: 600,
        fragLoadingTimeOut: 18000,
        fragLoadingMaxRetry: 4,
        fragLoadingRetryDelay: 500,
      });
      this.hls = hls;

      const stepDownQuality = () => {
        if (!hls.levels || hls.levels.length < 2) return;
        const cur = hls.currentLevel >= 0 ? hls.currentLevel : hls.loadLevel;
        if (cur > 0) {
          hls.nextAutoLevel = cur - 1;
        }
      };

      // Watchdog stall: jika video tersendat > 5 detik, turunkan bitrate / geser gap buffer
      this._onWaiting = () => {
        if (this._stale(gen) || this.hls !== hls) return;
        clearTimeout(this._stallTimer);
        this._stallTimer = setTimeout(() => {
          if (this._stale(gen) || this.hls !== hls || this.video.paused) return;
          stepDownQuality();
          try {
            const buf = this.video.buffered;
            const ct = this.video.currentTime;
            if (buf && buf.length > 0) {
              for (let i = 0; i < buf.length; i++) {
                if (buf.start(i) > ct && buf.start(i) - ct < 3) {
                  this.video.currentTime = buf.start(i) + 0.05;
                  break;
                }
              }
            }
          } catch {}
        }, 5000);
      };
      this._onPlaying = () => {
        clearTimeout(this._stallTimer);
        if (!this._stale(gen) && this.state !== 'playing') this._set('playing');
      };
      this.video.addEventListener('waiting', this._onWaiting);
      this.video.addEventListener('playing', this._onPlaying);

      hls.attachMedia(this.video);
      hls.on(window.Hls.Events.MEDIA_ATTACHED, () => hls.loadSource(url));
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        this._set('playing');
        this.levels = (hls.levels || []).map((l, i) => ({ i, name: l.height ? l.height + 'p' : 'Auto' }));
        this.video.play().catch(() => {});
      });

      let netRetries = 0;
      hls.on(window.Hls.Events.FRAG_BUFFERED, () => {
        if (this._stale(gen) || this.hls !== hls) return;
        netRetries = 0;
        clearTimeout(this._stallTimer);
        if (this.state !== 'playing') this._set('playing');
      });

      hls.on(window.Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) {
          if (data.details === 'bufferStalledError' || data.details === 'bufferNudgeOnStall') {
            stepDownQuality();
          }
          return;
        }
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
          const manifestFail = /^(manifest|levelEmpty)/i.test(String(data.details || ''));
          if (!manifestFail && netRetries < 2) {
            netRetries++;
            this._set('loading', 'Menyambung ulang…');
            setTimeout(() => {
              if (this._stale(gen) || this.hls !== hls) return;
              try { hls.startLoad(); } catch {}
            }, this.retryDelay * netRetries);
            return;
          }
          this._set('error', friendlyError(channel, 'jaringan'));
        }
        else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) { try { hls.recoverMediaError(); } catch { this._set('error', 'Gagal memuat media.'); } }
        else this._set('error', friendlyError(channel, 'fatal'));
      });
      return;
    }
    if (canNative) { this._attachNative(url); return; }
    this._set('error', 'Format HLS tidak didukung browser ini.');
  }

  _attachNative(url) {
    this.video.src = url;
    this.video.addEventListener('loadedmetadata', () => { this._set('playing'); this.video.play().catch(() => {}); }, { once: true });
    this.video.addEventListener('error', () => this._set('error', friendlyError(this.current, 'native')), { once: true });
  }

  /* ---------------- DASH + DRM (Shaka) ---------------- */
  async _playShaka(channel, useProxy, gen = this._gen) {
    if (!window.shaka) { this._set('error', 'Pemutar DASH (Shaka) belum termuat. Muat ulang halaman.'); return; }
    if (!window.shaka.Player.isBrowserSupported()) { this._set('error', 'Browser ini tidak mendukung pemutaran DASH/DRM (EME). Coba Chrome/Edge di Android atau desktop.'); return; }

    window.shaka.polyfill.installAll();
    const player = new window.shaka.Player();
    this.shaka = player;
    await player.attach(this.video);
    if (this._stale(gen)) { try { player.destroy(); } catch {} return; }

    player.configure({
      streaming: {
        bufferingGoal: 18,
        rebufferingGoal: 2,
        bufferBehind: 12,
        retryParameters: { maxAttempts: 4, baseDelay: 500, backoffFactor: 1.5 },
      },
      abr: {
        enabled: true,
        defaultBandwidthEstimate: 500000,
      },
    });

    const drm = channel.drm;
    if (drm) {
      if (drm.system === 'clearkey' && drm.clearKeys) {
        player.configure({ drm: { clearKeys: drm.clearKeys } });
      } else if (drm.system === 'widevine' && drm.serverUrl) {
        player.configure({ drm: { servers: { 'com.widevine.alpha': useProxy ? proxify(drm.serverUrl, channel.headers) : drm.serverUrl } } });
      } else if (drm.system === 'unknown') {
        this._set('error', 'Channel ini memakai DRM yang belum didukung di browser.');
        return;
      }
    }

    if (useProxy) {
      const base = getProxyBase();
      const headers = channel.headers;
      player.getNetworkingEngine().registerRequestFilter((_type, request) => {
        request.uris = request.uris.map((u) => (u.startsWith(base) ? u : proxify(u, headers)));
      });
    }

    player.addEventListener('error', (ev) => {
      if (this._stale(gen)) return;
      const code = ev && ev.detail ? ev.detail.code : '';
      this._set('error', friendlyError(channel, 'shaka') + (code ? ` (kode ${code})` : ''));
    });

    try {
      await player.load(channel.url);
      if (this._stale(gen)) return;
      this._set('playing');
      this.video.play().catch(() => {});
    } catch (err) {
      if (this._stale(gen)) return;
      const code = err && err.code ? ` (kode ${err.code})` : '';
      this._set('error', friendlyError(channel, 'shaka') + code);
    }
  }

  setLevel(i) { if (this.hls) this.hls.currentLevel = i; }
}

function friendlyError(channel, kind) {
  const hasHeaders = channel && channel.headers && Object.keys(channel.headers).length > 0;
  if (kind === 'shaka') {
    if (channel.drm && channel.drm.system === 'widevine') return 'Gagal memutar stream Widevine. Tidak didukung di iOS/Safari; di desktop/Android perlu CDM aktif & proxy header.';
    return 'Gagal memutar stream DASH/DRM. Mungkin lisensi/CORS/geo. Coba aktifkan proxy atau channel lain.';
  }
  if (hasHeaders) return 'Stream butuh header khusus — aktifkan Stream Proxy (⚙). Mungkin juga geo-locked di luar Indonesia.';
  if (kind === 'jaringan') return 'Gagal terhubung ke stream. Mungkin offline, CORS, atau geo-locked. Coba lagi / channel lain.';
  return 'Stream sedang tidak bisa diputar. Coba channel lain atau muat ulang.';
}
