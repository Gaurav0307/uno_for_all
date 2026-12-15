'use strict';

(function () {
  const STORAGE_KEY = 'uno_arena_muted';

  class SoundEngine {
    constructor() {
      this.ctx = null;
      this.muted = localStorage.getItem(STORAGE_KEY) === '1';
    }

    _ensureCtx() {
      if (this.muted) return null;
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

    toggleMute() {
      this.muted = !this.muted;
      localStorage.setItem(STORAGE_KEY, this.muted ? '1' : '0');
      return this.muted;
    }

    _tone(freq, duration, type = 'sine', gainVal = 0.08, delay = 0) {
      const ctx = this._ensureCtx();
      if (!ctx) return;
      const now = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(gainVal, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    }

    playCue(cue) {
      if (this.muted) return;
      switch (cue) {
        case 'play':
          this._tone(420, 0.08, 'triangle', 0.1);
          this._tone(560, 0.09, 'sine', 0.07, 0.03);
          break;
        case 'skip':
          this._tone(540, 0.07, 'square', 0.06, 0);
          this._tone(360, 0.12, 'square', 0.06, 0.06);
          break;
        case 'reverse':
          this._tone(380, 0.07, 'triangle', 0.09, 0);
          this._tone(520, 0.07, 'triangle', 0.09, 0.06);
          this._tone(380, 0.08, 'triangle', 0.09, 0.12);
          break;
        case 'wild':
          this._tone(440, 0.09, 'sine', 0.09, 0);
          this._tone(554.37, 0.09, 'sine', 0.09, 0.06);
          this._tone(659.25, 0.14, 'sine', 0.1, 0.12);
          break;
        case 'draw':
          this._tone(260, 0.09, 'sine', 0.07);
          this._tone(310, 0.07, 'triangle', 0.05, 0.03);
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
        default:
          break;
      }
    }
  }

  window.soundEngine = new SoundEngine();
})();
