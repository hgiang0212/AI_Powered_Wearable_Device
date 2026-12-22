/**
 * Proximity Audio Feedback Service (Web Audio API)
 * Generates smooth parking-sensor-style sonar beeps that increase in pitch and
 * cadence as the user's hand approaches the target object during Activity Guide.
 */

export type ProximityLevel =
  | "none"
  | "far"
  | "medium"
  | "close"
  | "very_close"
  | "reached";

interface BeepProfile {
  freqHz: number;
  intervalMs: number;
  durationSec: number;
  gain: number;
}

const BEEP_PROFILES: Record<
  Exclude<ProximityLevel, "none" | "reached">,
  BeepProfile
> = {
  far: { freqHz: 420, intervalMs: 920, durationSec: 0.075, gain: 0.12 },
  medium: { freqHz: 560, intervalMs: 520, durationSec: 0.07, gain: 0.16 },
  close: { freqHz: 740, intervalMs: 260, durationSec: 0.065, gain: 0.2 },
  very_close: { freqHz: 940, intervalMs: 135, durationSec: 0.055, gain: 0.24 },
};

class ProximityAudioService {
  private ctx: AudioContext | null = null;
  private enabled = true;
  private lastBeepTime = 0;

  private ensureContext(): AudioContext | null {
    if (typeof window === "undefined") return null;
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {
        // Browser may require a user gesture first
      });
    }
    return this.ctx;
  }

  unlock(): void {
    this.ensureContext();
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (enabled) {
      this.ensureContext();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  private playTone(
    freqHz: number,
    durationSec: number,
    gainPeak: number,
    startOffsetSec: number = 0,
    waveType: OscillatorType = "sine"
  ): void {
    if (!this.enabled) return;
    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== "running") return;

    const now = ctx.currentTime + startOffsetSec;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = waveType;
    osc.frequency.setValueAtTime(freqHz, now);

    // Smooth attack & exponential decay to eliminate harsh clicks
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(now);
    osc.stop(now + durationSec + 0.015);
  }

  /**
   * Call on every ~10 FPS frame during GUIDING_TO_PICKUP.
   * Respects the cadence interval for the current proximity level.
   */
  updateProximity(level: ProximityLevel): void {
    if (!this.enabled || level === "none" || level === "reached") return;

    const profile = BEEP_PROFILES[level];
    if (!profile) return;

    const now = Date.now();
    if (now - this.lastBeepTime >= profile.intervalMs) {
      this.lastBeepTime = now;
      this.playTone(profile.freqHz, profile.durationSec, profile.gain, 0, "sine");
    }
  }

  /** Short ascending 2-note chime when the target object is first locked on */
  playTargetLockedChime(): void {
    if (!this.enabled) return;
    this.playTone(523.25, 0.09, 0.16, 0, "sine"); // C5
    this.playTone(659.25, 0.12, 0.18, 0.1, "sine"); // E5
  }

  /** Celebratory 2-note chime when the user's hand reaches the target object */
  playReachedChime(): void {
    if (!this.enabled) return;
    this.playTone(880, 0.11, 0.22, 0, "triangle"); // A5
    this.playTone(1174.66, 0.22, 0.24, 0.12, "triangle"); // D6
  }

  reset(): void {
    this.lastBeepTime = 0;
  }
}

let instance: ProximityAudioService | null = null;

export function getProximityAudioService(): ProximityAudioService {
  if (!instance) {
    instance = new ProximityAudioService();
  }
  return instance;
}
