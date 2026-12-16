'use strict';

(function () {
  const MUTE_KEY = 'uno_arena_muted';
  const VOLUME_KEY = 'uno_arena_volume';

  function clampVol(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0.8;
    return Math.min(1, Math.max(0, n));
  }

  class SoundEngine {
    constructor() {
      this.ctx = null;
      this.muted = localStorage.getItem(MUTE_KEY) === '1';
      const savedVol = localStorage.getItem(VOLUME_KEY);
      this.volume = savedVol !== null ? clampVol(savedVol) : 0.8;
      this.lastTickAt = 0;
    }

    _ensureCtx() {
      if (this.muted || this.volume <= 0.005) return null;
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        this.ctx = new AudioCtx();
      }
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      return this.ctx;
    }

    isMuted() {
      return this.muted;
    }

    getVolume() {
      return this.volume;
    }

    setVolume(val) {
      this.volume = clampVol(val);
      localStorage.setItem(VOLUME_KEY, String(this.volume));
      if (this.volume > 0 && this.muted) {
        this.muted = false;
        localStorage.setItem(MUTE_KEY, '0');
      }
      return this.volume;
    }

    toggleMute() {
      this.muted = !this.muted;
      localStorage.setItem(MUTE_KEY, this.muted ? '1' : '0');
      return this.muted;
    }

    _tone(freq, duration, type = 'sine', gainVal = 0.08, delay = 0) {
      const ctx = this._ensureCtx();
      if (!ctx) return;
      const scaled = Math.max(0.0002, gainVal * this.volume);
      const now = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      gain.gain.setValueAtTime(0.0005, now);
      gain.gain.exponentialRampToValueAtTime(scaled, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    }

    _noise(duration, filterFreq = 1800, gainVal = 0.05, delay = 0) {
      const ctx = this._ensureCtx();
      if (!ctx) return;
      const sampleRate = ctx.sampleRate;
      const frameCount = Math.max(1, Math.floor(sampleRate * duration));
      const buffer = ctx.createBuffer(1, frameCount, sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < frameCount; i++) {
        data[i] = (Math.random() * 2 - 1) * (1 - i / frameCount);
      }

      const source = ctx.createBufferSource();
      source.buffer = buffer;

      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = filterFreq;
      filter.Q.value = 1.4;

      const scaled = Math.max(0.0002, gainVal * this.volume);
      const now = ctx.currentTime + delay;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(scaled, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

      source.connect(filter);
      filter.connect(gain);
      gain.connect(ctx.destination);
      source.start(now);
    }

    playTick(urgent = false) {
      const now = Date.now();
      if (now - this.lastTickAt < 850) return;
      this.lastTickAt = now;
      this.playCue(urgent ? 'tick_urgent' : 'tick');
    }

    playCue(cue) {
      if (this.muted || this.volume <= 0.005) return;
      switch (cue) {
        case 'play':
          this._noise(0.055, 2200, 0.09, 0);
          this._tone(420, 0.08, 'triangle', 0.09);
          this._tone(560, 0.09, 'sine', 0.06, 0.03);
          break;
        case 'skip':
          this._noise(0.05, 2500, 0.08, 0);
          this._tone(540, 0.07, 'square', 0.06, 0);
          this._tone(360, 0.12, 'square', 0.06, 0.06);
          break;
        case 'reverse':
          this._noise(0.05, 1900, 0.08, 0);
          this._tone(380, 0.07, 'triangle', 0.09, 0);
          this._tone(520, 0.07, 'triangle', 0.09, 0.06);
          this._tone(380, 0.08, 'triangle', 0.09, 0.12);
          break;
        case 'wild':
          this._noise(0.06, 2600, 0.07, 0);
          this._tone(440, 0.09, 'sine', 0.09, 0);
          this._tone(554.37, 0.09, 'sine', 0.09, 0.06);
          this._tone(659.25, 0.14, 'sine', 0.1, 0.12);
          break;
        case 'draw':
          this._noise(0.065, 1450, 0.08, 0);
          this._tone(260, 0.09, 'sine', 0.06);
          this._tone(310, 0.07, 'triangle', 0.04, 0.03);
          break;
        case 'uno':
          this._tone(523.25, 0.12, 'triangle', 0.12, 0);
          this._tone(659.25, 0.14, 'triangle', 0.12, 0.09);
          this._tone(783.99, 0.22, 'triangle', 0.13, 0.18);
          break;
        case 'uno_penalty':
          this._tone(220, 0.16, 'sawtooth', 0.08, 0);
          this._tone(165, 0.24, 'sawtooth', 0.08, 0.14);
          break;
        case 'win':
          this._tone(523.25, 0.14, 'triangle', 0.12, 0);
          this._tone(659.25, 0.14, 'triangle', 0.12, 0.11);
          this._tone(783.99, 0.14, 'triangle', 0.12, 0.22);
          this._tone(1046.5, 0.36, 'triangle', 0.14, 0.34);
          break;
        case 'start':
          this._noise(0.06, 1700, 0.07, 0);
          this._tone(392, 0.1, 'sine', 0.08, 0);
          this._tone(523.25, 0.16, 'sine', 0.09, 0.09);
          break;
        case 'chat':
          this._tone(680, 0.06, 'sine', 0.04, 0);
          break;
        case 'turn':
          this._tone(587.33, 0.07, 'sine', 0.06, 0);
          this._tone(880, 0.1, 'sine', 0.06, 0.06);
          break;
        case 'tick':
          this._tone(740, 0.035, 'triangle', 0.045, 0);
          break;
        case 'tick_urgent':
          this._tone(880, 0.035, 'triangle', 0.06, 0);
          this._tone(1046.5, 0.045, 'triangle', 0.055, 0.05);
          break;
        default:
          break;
      }
    }
  }

  window.soundEngine = new SoundEngine();
})();
