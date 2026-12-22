/**
 * Voice Control Service - Low-latency real-time Vietnamese voice mode (STT + TTS)
 * Uses Web Speech API (vi-VN) with live interim streaming, fast command endpointing,
 * soft echo gating (keeps mic hot across TTS without restart lag),
 * real-time Web Audio mic level detection, and cached HTML5 Audio / browser TTS.
 */

import { apiClient } from "./api";

interface SpeechRecognition extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onstart: ((this: SpeechRecognition, ev: Event) => any) | null;
  onaudiostart: ((this: SpeechRecognition, ev: Event) => any) | null;
  onsoundstart: ((this: SpeechRecognition, ev: Event) => any) | null;
  onspeechstart: ((this: SpeechRecognition, ev: Event) => any) | null;
  onspeechend: ((this: SpeechRecognition, ev: Event) => any) | null;
  onsoundend: ((this: SpeechRecognition, ev: Event) => any) | null;
  onaudioend: ((this: SpeechRecognition, ev: Event) => any) | null;
  onresult: ((this: SpeechRecognition, ev: SpeechRecognitionEvent) => any) | null;
  onerror: ((this: SpeechRecognition, ev: SpeechRecognitionErrorEvent) => any) | null;
  onend: ((this: SpeechRecognition, ev: Event) => any) | null;
}

interface SpeechRecognitionEvent extends Event {
  results: SpeechRecognitionResultList;
  resultIndex: number;
}

interface SpeechRecognitionErrorEvent extends Event {
  error: string;
  message: string;
}

interface SpeechRecognitionResultList {
  length: number;
  item(index: number): SpeechRecognitionResult;
  [index: number]: SpeechRecognitionResult;
}

interface SpeechRecognitionResult {
  length: number;
  item(index: number): SpeechRecognitionAlternative;
  [index: number]: SpeechRecognitionAlternative;
  isFinal: boolean;
}

interface SpeechRecognitionAlternative {
  transcript: string;
  confidence: number;
}

declare global {
  interface Window {
    SpeechRecognition: {
      new (): SpeechRecognition;
    };
    webkitSpeechRecognition: {
      new (): SpeechRecognition;
    };
  }
}

export type VoiceCommandCallback = (command: string, transcript: string) => void;
export type DictationCallback = (text: string, isFinal: boolean) => void;
export type TranscriptionCallback = (
  type: "user" | "system" | "refresh",
  text: string,
  isInterim?: boolean
) => void;

export interface MicActivityState {
  isListening: boolean;
  isSpeechDetected: boolean;
  isSpeaking: boolean;
  audioLevel: number; // 0..1 normalized real-time mic amplitude
}

export type MicActivityCallback = (state: MicActivityState) => void;

export class VoiceControlService {
  private recognition: SpeechRecognition | null = null;
  private isListening = false;
  private isCommandModeActive = false;
  private isRecognitionRunning = false;
  private isDictationMode = false;
  private currentUtterance: SpeechSynthesisUtterance | null = null;
  private currentAudio: HTMLAudioElement | null = null;
  private commandCallback: VoiceCommandCallback | null = null;
  private dictationCallback: DictationCallback | null = null;
  private isSpeaking = false;
  private pendingSpeakText: string | null = null;
  private lastSpokenText: string = "";
  private lastSpeechEndedAt = 0;
  private speechMuteUntil = 0;
  private mutedResultPrefixes: Map<number, string> = new Map();
  private speechEndCallbacks: Array<() => void> = [];
  private commandCallbacks: Set<VoiceCommandCallback> = new Set();
  private transcriptionCallbacks: Set<TranscriptionCallback> = new Set();
  private micActivityCallbacks: Set<MicActivityCallback> = new Set();
  private hasUserInteracted = false;
  private speakDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private speakRequestId = 0;
  private cachedViVoice: SpeechSynthesisVoice | null = null;
  private selectedSpeakerId: string = "";
  private useHtmlAudio: boolean = true; // HTML5 <audio> routes cleanly to Bluetooth E13 (same pipeline as YouTube)

  // Real-time fast endpointing & deduplication
  private interimCommitTimer: ReturnType<typeof setTimeout> | null = null;
  private lastCommittedResultIndex = -1;
  private lastCommittedText = "";
  private lastCommittedAt = 0;

  // Restart & watchdog timers
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  // Real-time mic activity & Web Audio level meter
  private recognitionSpeechActive = false;
  private vadSpeechActive = false;
  private vadHangoverUntil = 0;
  private currentAudioLevel = 0;
  private lastEmittedMicState: MicActivityState | null = null;
  private micStream: MediaStream | null = null;
  private micAudioCtx: AudioContext | null = null;
  private micAnalyser: AnalyserNode | null = null;
  private micMeterInterval: ReturnType<typeof setInterval> | null = null;
  private micMeterStarting = false;

  // Client-side TTS cache (text -> data URL) for instant <5ms playback on repeated prompts
  private ttsAudioCache: Map<string, string> = new Map();
  private readonly maxTtsCacheSize = 100;

  constructor() {
    if (typeof window !== "undefined") {
      this.selectedSpeakerId = window.localStorage.getItem("airis_speaker_id") || "";
      const savedHtmlAudio = window.localStorage.getItem("airis_use_html_audio");
      this.useHtmlAudio = savedHtmlAudio === null ? true : savedHtmlAudio === "true";
    }
    this.initializeRecognition();
    this.initializeVoices();
  }

  setSpeakerDevice(deviceId: string): void {
    this.selectedSpeakerId = deviceId || "";
    if (typeof window !== "undefined") {
      window.localStorage.setItem("airis_speaker_id", this.selectedSpeakerId);
    }
  }

  getSpeakerDevice(): string {
    return this.selectedSpeakerId;
  }

  setUseHtmlAudio(enabled: boolean): void {
    this.useHtmlAudio = enabled;
    if (typeof window !== "undefined") {
      window.localStorage.setItem("airis_use_html_audio", String(enabled));
    }
  }

  getUseHtmlAudio(): boolean {
    return this.useHtmlAudio;
  }

  getMicActivityState(): MicActivityState {
    return {
      isListening: this.isListening,
      isSpeechDetected: this.recognitionSpeechActive || this.vadSpeechActive,
      isSpeaking: this.isSpeaking,
      audioLevel: this.currentAudioLevel,
    };
  }

  registerMicActivityCallback(callback: MicActivityCallback): () => void {
    this.micActivityCallbacks.add(callback);
    try {
      callback(this.getMicActivityState());
    } catch {
      // Ignore
    }
    return () => {
      this.micActivityCallbacks.delete(callback);
    };
  }

  private emitMicActivity(force: boolean = false): void {
    const next: MicActivityState = {
      isListening: this.isListening,
      isSpeechDetected: this.recognitionSpeechActive || this.vadSpeechActive,
      isSpeaking: this.isSpeaking,
      audioLevel: Math.round(this.currentAudioLevel * 12) / 12,
    };

    const prev = this.lastEmittedMicState;
    if (
      !force &&
      prev &&
      prev.isListening === next.isListening &&
      prev.isSpeechDetected === next.isSpeechDetected &&
      prev.isSpeaking === next.isSpeaking &&
      prev.audioLevel === next.audioLevel
    ) {
      return;
    }

    this.lastEmittedMicState = next;
    this.micActivityCallbacks.forEach((cb) => {
      try {
        cb(next);
      } catch (error) {
        console.error("[VoiceControl] Error in mic activity callback:", error);
      }
    });
  }

  private async startMicMeter(): Promise<void> {
    if (
      typeof window === "undefined" ||
      this.micMeterInterval ||
      this.micMeterStarting ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      return;
    }

    this.micMeterStarting = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });

      if (!this.isListening) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      const AudioCtx =
        window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      const ctx = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.35;
      source.connect(analyser);

      this.micStream = stream;
      this.micAudioCtx = ctx;
      this.micAnalyser = analyser;

      const data = new Uint8Array(analyser.fftSize);
      this.micMeterInterval = setInterval(() => {
        if (!this.micAnalyser || !this.isListening) return;
        this.micAnalyser.getByteTimeDomainData(data);

        let sumSq = 0;
        for (let i = 0; i < data.length; i++) {
          const normalized = (data[i] - 128) / 128;
          sumSq += normalized * normalized;
        }
        const rms = Math.sqrt(sumSq / data.length);
        // Scale RMS for human speech visibility (typical RMS 0.02 - 0.25)
        const level = this.isSpeaking ? 0 : Math.min(1, Math.max(0, (rms - 0.008) * 6.5));
        this.currentAudioLevel = level;

        const now = Date.now();
        if (level > 0.14) {
          this.vadSpeechActive = true;
          this.vadHangoverUntil = now + 260;
        } else if (now > this.vadHangoverUntil) {
          this.vadSpeechActive = false;
        }

        this.emitMicActivity();
      }, 60);
    } catch {
      // Best-effort meter: SpeechRecognition works even without getUserMedia meter
    } finally {
      this.micMeterStarting = false;
    }
  }

  private stopMicMeter(): void {
    if (this.micMeterInterval) {
      clearInterval(this.micMeterInterval);
      this.micMeterInterval = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => t.stop());
      this.micStream = null;
    }
    if (this.micAudioCtx) {
      this.micAudioCtx.close().catch(() => {});
      this.micAudioCtx = null;
    }
    this.micAnalyser = null;
    this.currentAudioLevel = 0;
    this.vadSpeechActive = false;
    this.recognitionSpeechActive = false;
    this.emitMicActivity(true);
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(() => {
      if (
        this.isListening &&
        !this.isRecognitionRunning &&
        !this.restartTimer &&
        this.recognition
      ) {
        try {
          this.recognition.start();
        } catch (e) {
          if (e instanceof Error && e.name === "InvalidStateError") {
            this.isRecognitionRunning = true;
          }
        }
      }
    }, 1500);
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private clearInterimCommitTimer(): void {
    if (this.interimCommitTimer) {
      clearTimeout(this.interimCommitTimer);
      this.interimCommitTimer = null;
    }
  }

  private initializeVoices(): void {
    if (typeof window === "undefined" || !window.speechSynthesis) return;

    const pickVietnameseVoice = () => {
      const voices = window.speechSynthesis.getVoices();
      if (!voices || voices.length === 0) return;

      // Prefer natural Vietnamese voices (e.g., Microsoft HoaiMy / NamMinh / Google Tiếng Việt)
      const viVoices = voices.filter((v) =>
        v.lang.toLowerCase().replace("_", "-").startsWith("vi")
      );
      if (viVoices.length > 0) {
        const preferred =
          viVoices.find((v) => /hoaimy|namminh|natural|online|google/i.test(v.name)) ||
          viVoices[0];
        this.cachedViVoice = preferred;
        console.log(
          `[VoiceControl] Selected Vietnamese browser voice: ${preferred.name} (${preferred.lang})`
        );
      } else {
        this.cachedViVoice = null;
        console.log(
          "[VoiceControl] No vi-VN browser voice installed — will use backend gTTS Vietnamese voice"
        );
      }
    };

    pickVietnameseVoice();
    window.speechSynthesis.onvoiceschanged = pickVietnameseVoice;
  }

  private isLikelyTTSEcho(text: string): boolean {
    if (!this.lastSpokenText) return false;
    const normInput = this.normalizeText(text);
    const normSpoken = this.normalizeText(this.lastSpokenText);
    if (!normInput || !normSpoken) return false;

    const inputTokens = normInput.split(" ").filter(Boolean);
    // Never filter out short 1-word answers after the reverb tail (e.g., "có", "không", "đúng")
    if (inputTokens.length <= 1) return false;

    if (normSpoken.includes(normInput)) return true;

    const spokenSet = new Set(normSpoken.split(" ").filter(Boolean));
    let overlap = 0;
    for (const token of inputTokens) {
      if (spokenSet.has(token)) overlap++;
    }
    return overlap / inputTokens.length >= 0.7;
  }

  private stripMutedPrefix(resultIndex: number, rawPiece: string): string {
    const mutedPrefix = this.mutedResultPrefixes.get(resultIndex);
    if (!mutedPrefix) return rawPiece;

    const trimmed = rawPiece.trim();
    const normPiece = this.normalizeText(trimmed);
    const normMuted = this.normalizeText(mutedPrefix);

    if (!normPiece || normPiece === normMuted || normMuted.includes(normPiece)) {
      return "";
    }

    if (trimmed.toLowerCase().startsWith(mutedPrefix.toLowerCase())) {
      return trimmed.slice(mutedPrefix.length).trim();
    }

    return trimmed;
  }

  private isDuplicateRecentCommit(text: string, resultIndex: number): boolean {
    const norm = this.normalizeText(text);
    const now = Date.now();
    if (now - this.lastCommittedAt > 4000) return false;

    if (resultIndex === this.lastCommittedResultIndex) {
      if (norm === this.lastCommittedText || this.lastCommittedText.includes(norm)) {
        return true;
      }
    }

    if (norm === this.lastCommittedText && now - this.lastCommittedAt < 2500) {
      return true;
    }

    return false;
  }

  private recordCommit(text: string, resultIndex: number): void {
    this.lastCommittedResultIndex = resultIndex;
    this.lastCommittedText = this.normalizeText(text);
    this.lastCommittedAt = Date.now();
  }

  private getInterimCommitDelayMs(transcript: string): number | null {
    const lower = transcript.toLowerCase();

    // Fixed multi-word complete commands -> commit very fast (280ms stability)
    if (
      this.matchCommand(lower, [
        "mô tả cảnh này",
        "mô tả khung cảnh này",
        "mô tả ngay",
        "mô tả đi",
        "trước mặt có gì",
        "xung quanh có gì",
        "có gì trước mặt",
        "chụp mô tả",
        "describe scene",
        "describe this",
        "hướng dẫn tìm đồ",
        "chế độ tìm đồ",
        "tìm đồ vật",
        "activity guide",
        "mô tả khung cảnh",
        "mô tả cảnh",
        "chế độ mô tả",
        "mô tả xung quanh",
        "scene description",
        "bật camera",
        "mở camera",
        "khởi động camera",
        "bật máy ảnh",
        "mở máy ảnh",
        "turn on camera",
        "start camera",
        "camera on",
        "tắt camera",
        "đóng camera",
        "dừng camera",
        "tắt máy ảnh",
        "đóng máy ảnh",
        "turn off camera",
        "stop camera",
        "camera off",
        "bắt đầu mô tả",
        "nhập nhiệm vụ",
        "nhập yêu cầu",
        "nhập đồ vật",
        "input task",
        "enter task",
        "bắt đầu tìm",
        "bắt đầu nhiệm vụ",
        "tìm ngay",
        "start task",
        "đúng rồi",
        "chạm rồi",
        "cầm được rồi",
        "lấy được rồi",
        "được rồi",
        "xong rồi",
        "không phải",
        "chưa đúng",
        "chưa chạm",
        "sai rồi",
        "làm mới",
        "khởi động lại",
        "tải lại",
      ])
    ) {
      return 280;
    }

    // Direct 1-step object finding ("tìm chai nước...") -> wait 580ms so full object name finishes
    if (this.extractDirectFindTarget(lower)) {
      return 580;
    }

    // Short 1-word confirmations/commands -> wait 400ms so longer phrases like "có gì trước mặt" aren't cut off
    if (
      this.matchCommand(lower, [
        "đúng",
        "có ạ",
        "có",
        "phải",
        "vâng",
        "dạ",
        "ừ",
        "rồi",
        "ok",
        "yes",
        "không",
        "chưa",
        "sai",
        "nhầm",
        "no",
        "bắt đầu",
        "thực hiện",
        "tìm đồ",
        "mô tả",
        "refresh",
        "restart",
      ])
    ) {
      return 400;
    }

    return null;
  }

  private initializeRecognition(): boolean {
    const SpeechRecognitionClass =
      window.SpeechRecognition || window.webkitSpeechRecognition;

    if (!SpeechRecognitionClass) {
      console.warn("Web Speech API not supported in this browser");
      return false;
    }

    try {
      this.recognition = new SpeechRecognitionClass();
      this.recognition.continuous = true;
      this.recognition.interimResults = true;
      this.recognition.maxAlternatives = 1;
      this.recognition.lang = "vi-VN";

      this.recognition.onresult = (event: SpeechRecognitionEvent) => {
        const now = Date.now();
        const isMutedForTTS = this.isSpeaking || now < this.speechMuteUntil;

        if (isMutedForTTS) {
          for (let i = event.resultIndex; i < event.results.length; i++) {
            const piece = event.results[i][0].transcript.trim();
            if (piece) {
              this.mutedResultPrefixes.set(i, piece);
            }
          }
          return;
        }

        let interimTranscript = "";
        let finalTranscript = "";
        let lastFinalIdx = -1;
        let lastInterimIdx = -1;

        for (let i = event.resultIndex; i < event.results.length; i++) {
          const rawPiece = event.results[i][0].transcript;
          const cleanedPiece = this.stripMutedPrefix(i, rawPiece);

          if (event.results[i].isFinal) {
            this.mutedResultPrefixes.delete(i);
            if (cleanedPiece) {
              finalTranscript += (finalTranscript ? " " : "") + cleanedPiece;
              lastFinalIdx = i;
            }
          } else {
            if (cleanedPiece) {
              interimTranscript += (interimTranscript ? " " : "") + cleanedPiece;
              lastInterimIdx = i;
            }
          }
        }

        const rawFinal = finalTranscript.trim();
        const rawInterim = interimTranscript.trim();

        // Filter late TTS room-echo right after AIris finishes speaking
        if (now - this.lastSpeechEndedAt < 1500) {
          if (rawFinal && this.isLikelyTTSEcho(rawFinal)) {
            return;
          }
          if (!rawFinal && rawInterim && this.isLikelyTTSEcho(rawInterim)) {
            return;
          }
        }

        if (this.isDictationMode) {
          if (rawInterim && !rawFinal) {
            // Stream live interim words to BOTH display bubble and dictation target
            this.emitTranscription("user", rawInterim, true);
            if (this.dictationCallback) {
              this.dictationCallback(rawInterim, false);
            }
            return;
          }
          if (!rawFinal) return;

          const transcript = rawFinal.toLowerCase();
          this.emitTranscription("user", rawFinal, false);

          if (
            this.matchCommand(transcript, [
              "bắt đầu tìm",
              "bắt đầu nhiệm vụ",
              "bắt đầu",
              "tìm ngay",
              "thực hiện",
              "chạy đi",
              "start task",
            ])
          ) {
            this.isDictationMode = false;
            this.dictationCallback = null;
            this.notifyCallbacks("start_task", transcript);
            // Keep recognition running seamlessly (no abort/restart delay!)
            return;
          }

          if (
            this.matchCommand(transcript, [
              "làm mới",
              "khởi động lại",
              "tải lại",
              "refresh",
            ])
          ) {
            this.emitTranscription("refresh", "Đang làm mới nhận diện giọng nói...", false);
            this.restartRecognition();
            return;
          }

          if (this.dictationCallback) {
            this.dictationCallback(rawFinal, true);
          }
          return;
        }

        // Command mode: handle finalized text immediately
        if (rawFinal) {
          this.clearInterimCommitTimer();
          if (!this.isDuplicateRecentCommit(rawFinal, lastFinalIdx)) {
            this.recordCommit(rawFinal, lastFinalIdx);
            this.emitTranscription("user", rawFinal, false);
            this.processCommand(rawFinal.toLowerCase());
          }
          if (!rawInterim) return;
        }

        // Command mode: display interim words in REAL TIME and fast-commit commands
        if (rawInterim) {
          if (this.isDuplicateRecentCommit(rawInterim, lastInterimIdx)) {
            return;
          }

          // Immediate live display on every spoken syllable/word!
          this.emitTranscription("user", rawInterim, true);

          this.clearInterimCommitTimer();
          const commitDelay = this.getInterimCommitDelayMs(rawInterim);
          if (commitDelay !== null) {
            const capturedInterim = rawInterim;
            const capturedIdx = lastInterimIdx;
            this.interimCommitTimer = setTimeout(() => {
              this.interimCommitTimer = null;
              if (this.isDictationMode || this.isSpeaking) return;
              if (this.isDuplicateRecentCommit(capturedInterim, capturedIdx)) return;

              const matched = this.processCommand(capturedInterim.toLowerCase());
              if (matched) {
                this.recordCommit(capturedInterim, capturedIdx);
                this.emitTranscription("user", capturedInterim, false);
              }
            }, commitDelay);
          }
        }
      };

      this.recognition.onstart = () => {
        this.isRecognitionRunning = true;
        this.mutedResultPrefixes.clear();
        this.emitMicActivity();
        console.log("[VoiceControl] Vietnamese recognition started (vi-VN, real-time mode)");
      };

      this.recognition.onsoundstart = () => {
        if (!this.isSpeaking) {
          this.recognitionSpeechActive = true;
          this.emitMicActivity();
        }
      };

      this.recognition.onspeechstart = () => {
        if (!this.isSpeaking) {
          this.recognitionSpeechActive = true;
          this.emitMicActivity();
        }
      };

      this.recognition.onspeechend = () => {
        this.recognitionSpeechActive = false;
        this.emitMicActivity();
      };

      this.recognition.onsoundend = () => {
        this.recognitionSpeechActive = false;
        this.emitMicActivity();
      };

      this.recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
        if (event.error === "no-speech" || event.error === "aborted") {
          return;
        }
        console.error("[VoiceControl] Speech recognition error:", event.error);

        if (event.error === "not-allowed" || event.error === "service-not-allowed") {
          this.isListening = false;
          this.isRecognitionRunning = false;
          this.stopMicMeter();
          this.stopWatchdog();
        } else if (event.error === "network" || event.error === "audio-capture") {
          this.isRecognitionRunning = false;
          this.scheduleRestart(500);
        }
      };

      this.recognition.onend = () => {
        this.isRecognitionRunning = false;
        this.recognitionSpeechActive = false;
        this.mutedResultPrefixes.clear();
        this.emitMicActivity();

        if (this.isListening && this.recognition) {
          // Fast 50ms auto-restart so listening stays seamless
          this.scheduleRestart(50);
        }
      };

      return true;
    } catch (error) {
      console.error("Failed to initialize speech recognition:", error);
      return false;
    }
  }

  private scheduleRestart(delayMs: number): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.isListening && !this.isRecognitionRunning && this.recognition) {
        try {
          this.recognition.start();
        } catch (e) {
          if (e instanceof Error && e.name === "InvalidStateError") {
            this.isRecognitionRunning = true;
          } else if (e instanceof Error && (e.name === "NotAllowedError" || e.name === "AbortError")) {
            this.isListening = false;
            this.stopMicMeter();
          }
        }
      }
    }, delayMs);
  }

  private normalizeText(text: string): string {
    return text
      .toLowerCase()
      .normalize("NFC")
      .replace(/[.,!?;:]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  private stripDiacritics(text: string): string {
    return text
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "d");
  }

  private matchCommand(transcript: string, patterns: string[]): boolean {
    const norm = this.normalizeText(transcript);
    const normNoAccent = this.stripDiacritics(norm);

    for (const pattern of patterns) {
      const pNorm = this.normalizeText(pattern);
      const pNoAccent = this.stripDiacritics(pNorm);

      if (norm === pNorm || norm.includes(pNorm)) {
        return true;
      }
      if (normNoAccent === pNoAccent || normNoAccent.includes(pNoAccent)) {
        return true;
      }
    }
    return false;
  }

  private extractDirectFindTarget(transcript: string): string | null {
    const norm = this.normalizeText(transcript);
    const normNoAccent = this.stripDiacritics(norm);

    // Exclude mode-switching / control phrases that start with "tìm"
    const excludedPhrases = [
      "tim do",
      "tim do vat",
      "tim vat",
      "tim ngay",
      "tim giup",
      "tim cho toi",
      "che do tim do",
      "huong dan tim do",
      "bat dau tim",
    ];
    if (excludedPhrases.includes(normNoAccent)) {
      return null;
    }

    // Match natural Vietnamese search sentences:
    // "tìm chai nước", "tìm giúp tôi cái cốc", "tìm cho tôi điện thoại", "kiếm cái kính", "lấy giúp chai nước"
    const patterns = [
      /^(?:hãy\s+|hay\s+|giúp tôi\s+|giup toi\s+|cho tôi\s+|cho toi\s+)?(?:tìm kiếm|tim kiem|tìm giúp tôi|tim giup toi|tìm giúp|tim giup|tìm cho tôi|tim cho toi|tìm thấy|tim thay|tìm|tim|kiếm giúp tôi|kiem giup toi|kiếm giúp|kiem giup|kiếm|kiem|lấy giúp tôi|lay giup toi|lấy giúp|lay giup|find me|find)\s+(.+)$/i,
    ];

    for (const regex of patterns) {
      const match = norm.match(regex);
      if (match && match[1]) {
        const candidate = match[1].trim();
        const candidateNoAccent = this.stripDiacritics(candidate);
        // Ignore generic placeholders like "đồ", "đồ vật", "vật", "ngay"
        if (
          candidate.length >= 2 &&
          !["do", "do vat", "vat", "ngay", "giup", "cho toi", "kiem"].includes(
            candidateNoAccent
          )
        ) {
          return candidate;
        }
      }
    }

    return null;
  }

  private notifyCallbacks(command: string, transcript: string): void {
    const callbacksSet = new Set<VoiceCommandCallback>();
    this.commandCallbacks.forEach((cb) => callbacksSet.add(cb));
    if (this.commandCallback) {
      callbacksSet.add(this.commandCallback);
    }
    callbacksSet.forEach((cb) => {
      try {
        cb(command, transcript);
      } catch (error) {
        console.error(`[VoiceControl] Error in ${command} callback:`, error);
      }
    });
  }

  private processCommand(transcript: string): boolean {
    // 0. On-demand 1-frame scene description (check BEFORE mode switching so "mô tả cảnh này" describes immediately)
    if (
      this.matchCommand(transcript, [
        "mô tả cảnh này",
        "mô tả khung cảnh này",
        "mô tả ngay",
        "mô tả đi",
        "trước mặt có gì",
        "xung quanh có gì",
        "có gì trước mặt",
        "chụp mô tả",
        "describe scene",
        "describe this",
      ])
    ) {
      this.notifyCallbacks("describe_scene", transcript);
      return true;
    }

    // 1. Direct 1-step object finding: e.g. "tìm chai nước", "tìm giúp điện thoại", "tìm cho tôi cái cốc"
    const directFindTarget = this.extractDirectFindTarget(transcript);
    if (directFindTarget) {
      this.notifyCallbacks("direct_find", directFindTarget);
      return true;
    }

    // 2. Mode switching
    if (
      this.matchCommand(transcript, [
        "hướng dẫn tìm đồ",
        "chế độ tìm đồ",
        "tìm đồ vật",
        "tìm đồ",
        "activity guide",
      ])
    ) {
      this.notifyCallbacks("switch_mode", "activity guide");
      return true;
    }

    if (
      this.matchCommand(transcript, [
        "mô tả khung cảnh",
        "mô tả cảnh",
        "chế độ mô tả",
        "mô tả xung quanh",
        "scene description",
      ])
    ) {
      this.notifyCallbacks("switch_mode", "scene description");
      return true;
    }

    // 2. Camera controls
    if (
      this.matchCommand(transcript, [
        "bật camera",
        "mở camera",
        "khởi động camera",
        "bật máy ảnh",
        "mở máy ảnh",
        "turn on camera",
        "start camera",
        "camera on",
      ])
    ) {
      this.notifyCallbacks("camera_on", transcript);
      return true;
    }

    if (
      this.matchCommand(transcript, [
        "tắt camera",
        "đóng camera",
        "dừng camera",
        "tắt máy ảnh",
        "đóng máy ảnh",
        "turn off camera",
        "stop camera",
        "camera off",
      ])
    ) {
      this.notifyCallbacks("camera_off", transcript);
      return true;
    }

    // 3. Legacy recording aliases mapped to on-demand describe
    if (
      this.matchCommand(transcript, [
        "bắt đầu mô tả",
        "mô tả",
      ])
    ) {
      this.notifyCallbacks("describe_scene", transcript);
      return true;
    }

    // 4. Activity Guide commands
    if (
      this.matchCommand(transcript, [
        "nhập nhiệm vụ",
        "nhập yêu cầu",
        "tìm vật",
        "tìm giúp",
        "tìm cho tôi",
        "nhập đồ vật",
        "input task",
        "enter task",
      ])
    ) {
      this.notifyCallbacks("enter_task", transcript);
      return true;
    }

    if (
      this.matchCommand(transcript, [
        "bắt đầu tìm",
        "bắt đầu nhiệm vụ",
        "bắt đầu",
        "tìm ngay",
        "thực hiện",
        "start task",
      ])
    ) {
      this.notifyCallbacks("start_task", transcript);
      return true;
    }

    // 5. Confirmation (Yes / No) — tuned for Bluetooth E13 HFP mic & natural Vietnamese
    if (
      this.matchCommand(transcript, [
        "đúng rồi",
        "đúng",
        "có ạ",
        "có",
        "phải",
        "vâng",
        "dạ",
        "ừ",
        "rồi",
        "chạm rồi",
        "cầm được rồi",
        "lấy được rồi",
        "được rồi",
        "xong rồi",
        "ok",
        "yes",
      ])
    ) {
      this.notifyCallbacks("yes", transcript);
      return true;
    }

    if (
      this.matchCommand(transcript, [
        "không phải",
        "chưa đúng",
        "chưa chạm",
        "sai rồi",
        "nhầm",
        "không",
        "chưa",
        "sai",
        "no",
      ])
    ) {
      this.notifyCallbacks("no", transcript);
      return true;
    }

    // 6. Refresh recognition
    if (
      this.matchCommand(transcript, [
        "làm mới",
        "khởi động lại",
        "tải lại",
        "refresh",
        "restart",
      ])
    ) {
      this.emitTranscription("refresh", "Đang làm mới nhận diện giọng nói...", false);
      this.restartRecognition();
      return true;
    }

    console.log(`[VoiceControl] No Vietnamese command matched: "${transcript}"`);
    return false;
  }

  registerCommandCallback(callback: VoiceCommandCallback): () => void {
    this.commandCallbacks.add(callback);
    return () => {
      this.commandCallbacks.delete(callback);
    };
  }

  registerTranscriptionCallback(callback: TranscriptionCallback): () => void {
    this.transcriptionCallbacks.add(callback);
    return () => {
      this.transcriptionCallbacks.delete(callback);
    };
  }

  private emitTranscription(
    type: "user" | "system" | "refresh",
    text: string,
    isInterim: boolean = false
  ): void {
    this.transcriptionCallbacks.forEach((callback) => {
      try {
        callback(type, text, isInterim);
      } catch (error) {
        console.error("[VoiceControl] Error in transcription callback:", error);
      }
    });
  }

  startListening(
    onCommand?: VoiceCommandCallback,
    onDictation?: DictationCallback
  ): boolean {
    if (!this.recognition) {
      console.error("[VoiceControl] Speech recognition not initialized");
      return false;
    }

    if (onCommand) {
      this.commandCallback = onCommand;
      if (!this.commandCallbacks.has(onCommand)) {
        this.commandCallbacks.add(onCommand);
      }
    }
    this.dictationCallback = onDictation || null;

    // If already running in continuous mode, just switch flags with 0ms delay
    this.isCommandModeActive = true;
    if (this.isListening && this.isRecognitionRunning) {
      this.isDictationMode = false;
      this.emitMicActivity();
      return true;
    }

    this.isListening = true;
    this.isDictationMode = false;
    this.recognition.continuous = true;
    this.recognition.interimResults = true;
    this.emitMicActivity(true);
    this.startWatchdog();
    this.startMicMeter();

    try {
      this.recognition.start();
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === "InvalidStateError") {
        this.isListening = true;
        this.isRecognitionRunning = true;
        return true;
      }
      console.error("[VoiceControl] Failed to start recognition:", error);
      this.isListening = false;
      this.stopWatchdog();
      this.stopMicMeter();
      return false;
    }
  }

  startDictation(
    onDictation: DictationCallback,
    singleShot: boolean = true,
    interruptSpeech: boolean = true
  ): boolean {
    if (!this.recognition) {
      console.error("[VoiceControl] Cannot start dictation - recognition not initialized");
      return false;
    }

    this.clearInterimCommitTimer();
    if (interruptSpeech) {
      this.stopActivePlayback();
    }

    this.dictationCallback = onDictation;
    this.isDictationMode = true;
    this.isListening = true;
    this.startWatchdog();
    this.startMicMeter();
    this.emitMicActivity(true);

    // If already running continuously, stay hot with ZERO restart delay!
    if (this.isRecognitionRunning && !singleShot) {
      return true;
    }

    if (this.isRecognitionRunning) {
      // For singleShot when already running, stay hot in continuous mode so there's zero restart lag;
      // caller stops dictation on final/silence.
      return true;
    }

    try {
      this.recognition.continuous = true;
      this.recognition.interimResults = true;
      this.recognition.start();
      return true;
    } catch (error: any) {
      if (error?.name === "InvalidStateError") {
        this.isRecognitionRunning = true;
        return true;
      }
      this.isListening = false;
      this.isDictationMode = false;
      this.stopWatchdog();
      this.stopMicMeter();
      return false;
    }
  }

  stopDictation(): void {
    const wasInDictation = this.isDictationMode;
    this.isDictationMode = false;
    this.dictationCallback = null;

    // If command listener (Voice-Only Mode) is active, keep recognition hot with 0ms delay!
    if (wasInDictation && this.isCommandModeActive) {
      if (!this.isRecognitionRunning && this.recognition) {
        this.isListening = true;
        this.scheduleRestart(50);
      }
      this.emitMicActivity(true);
      return;
    }

    // Normal mode dictation finished -> stop recognition & release mic meter cleanly
    this.stopListening();
  }

  stopListening(): void {
    this.isListening = false;
    this.isCommandModeActive = false;
    this.isDictationMode = false;
    this.clearInterimCommitTimer();
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.stopWatchdog();
    this.stopMicMeter();

    if (this.recognition) {
      try {
        this.recognition.stop();
      } catch {
        // Ignore
      }
    }
    this.isRecognitionRunning = false;
    this.emitMicActivity(true);
  }

  restartRecognition(): void {
    const wasInDictation = this.isDictationMode;
    const savedDictationCallback = this.dictationCallback;
    const savedCommandCallback = this.commandCallback;

    this.clearInterimCommitTimer();
    this.isListening = false;
    this.isRecognitionRunning = false;
    if (this.recognition) {
      try {
        this.recognition.stop();
        this.recognition.abort();
      } catch {
        // Ignore
      }
    }

    this.markUserInteracted();
    this.speakText("Đã làm mới nhận diện giọng nói!", false);

    setTimeout(() => {
      if (!this.recognition) return;

      if (wasInDictation && savedDictationCallback) {
        this.isDictationMode = true;
        this.dictationCallback = savedDictationCallback;
        this.isListening = true;
        this.startWatchdog();
        this.startMicMeter();
        try {
          this.recognition.start();
        } catch {
          this.isListening = false;
          this.isDictationMode = false;
        }
      } else if (savedCommandCallback || this.commandCallbacks.size > 0) {
        this.isDictationMode = false;
        this.dictationCallback = null;
        this.isListening = true;
        this.startWatchdog();
        this.startMicMeter();
        try {
          this.recognition.start();
        } catch {
          this.isListening = false;
        }
      }
      this.emitMicActivity(true);
    }, 150);
  }

  markUserInteracted(): void {
    this.hasUserInteracted = true;
  }

  private getVietnameseBrowserVoice(): SpeechSynthesisVoice | null {
    if (this.cachedViVoice) return this.cachedViVoice;
    if (typeof window === "undefined" || !window.speechSynthesis) return null;

    const voices = window.speechSynthesis.getVoices();
    const viVoices = voices.filter((v) =>
      v.lang.toLowerCase().replace("_", "-").startsWith("vi")
    );
    if (viVoices.length > 0) {
      this.cachedViVoice =
        viVoices.find((v) => /hoaimy|namminh|natural|online|google/i.test(v.name)) ||
        viVoices[0];
      return this.cachedViVoice;
    }
    return null;
  }

  async speakText(text: string, interrupt: boolean = false): Promise<void> {
    const cleanText = text?.trim();
    if (!cleanText) return;

    if (!this.hasUserInteracted) {
      console.log("[VoiceControl] speakText skipped until user interaction:", cleanText.substring(0, 50));
      return;
    }

    if (this.speakDebounceTimer) {
      clearTimeout(this.speakDebounceTimer);
      this.speakDebounceTimer = null;
    }

    // Non-interrupting mode: never overlap or cut off current guidance;
    // keep only the latest pending instruction to speak right after current finishes.
    if (!interrupt && this.isSpeaking) {
      if (cleanText !== this.lastSpokenText) {
        this.pendingSpeakText = cleanText;
      }
      return;
    }

    if (interrupt) {
      this.pendingSpeakText = null;
      this.stopActivePlayback();
    }

    this._doSpeak(cleanText);
  }

  private onSpeechFinished(): void {
    this.isSpeaking = false;
    this.currentUtterance = null;
    this.currentAudio = null;
    this.lastSpeechEndedAt = Date.now();
    // Short 220ms reverb tail; mic stays hot the entire time with ZERO restart delay!
    this.speechMuteUntil = this.lastSpeechEndedAt + 220;
    this.emitMicActivity(true);

    if (this.pendingSpeakText) {
      const nextText = this.pendingSpeakText;
      this.pendingSpeakText = null;
      setTimeout(() => {
        if (!this.isSpeaking) {
          this._doSpeak(nextText);
        }
      }, 80);
      return;
    }

    // Notify any waiters (e.g., auto Yes/No confirmation listener after question finishes)
    if (this.speechEndCallbacks.length > 0) {
      const cbs = [...this.speechEndCallbacks];
      this.speechEndCallbacks = [];
      cbs.forEach((cb) => {
        try {
          cb();
        } catch {
          // Ignore
        }
      });
    }
  }

  /**
   * Run callback once active speech finishes (+ brief reverb settle).
   * If not currently speaking, runs after delayMs.
   */
  waitForSpeechEnd(callback: () => void, delayMs: number = 180): () => void {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const trigger = () => {
      if (cancelled) return;
      timer = setTimeout(() => {
        if (!cancelled && !this.isSpeaking) {
          callback();
        }
      }, delayMs);
    };

    if (!this.isSpeaking) {
      trigger();
    } else {
      this.speechEndCallbacks.push(trigger);
    }

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }

  private stopActivePlayback(): void {
    this.speakRequestId += 1;
    if (typeof window !== "undefined" && window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
    if (this.currentAudio) {
      try {
        this.currentAudio.pause();
        this.currentAudio.currentTime = 0;
      } catch {
        // Ignore
      }
      this.currentAudio = null;
    }
    this.isSpeaking = false;
    this.currentUtterance = null;
    this.emitMicActivity();
  }

  private _doSpeak(cleanText: string): void {
    if (!cleanText) return;

    this.lastSpokenText = cleanText;
    this.isSpeaking = true;
    this.emitMicActivity(true);
    // Display system text immediately without waiting for network TTS fetch
    this.emitTranscription("system", cleanText, false);
    const requestId = ++this.speakRequestId;

    // Prefer HTML5 <audio> (backend gTTS + setSinkId) so Bluetooth glasses (E13) receive audio
    // through the exact same browser audio pipeline as YouTube (Windows SAPI5 speechSynthesis often ignores Bluetooth)
    if (this.useHtmlAudio || this.selectedSpeakerId) {
      this._speakWithBackendGTTS(cleanText, requestId, true);
      return;
    }

    this._speakWithBrowserTTS(cleanText, requestId);
  }

  private _speakWithBrowserTTS(cleanText: string, requestId: number): void {
    const viVoice = this.getVietnameseBrowserVoice();
    if (typeof window !== "undefined" && window.speechSynthesis && viVoice) {
      try {
        const utterance = new SpeechSynthesisUtterance(cleanText);
        utterance.lang = "vi-VN";
        utterance.voice = viVoice;
        utterance.rate = 1.15;
        utterance.pitch = 1.0;
        utterance.volume = 1.0;

        utterance.onstart = () => {
          this.isSpeaking = true;
          this.currentUtterance = utterance;
          this.emitMicActivity();
        };

        utterance.onend = () => {
          if (requestId === this.speakRequestId && this.currentUtterance === utterance) {
            this.onSpeechFinished();
          }
        };

        utterance.onerror = (event) => {
          if (requestId !== this.speakRequestId) return;
          if (event.error !== "interrupted" && event.error !== "canceled") {
            console.warn("[VoiceControl] Browser TTS error, falling back to gTTS:", event.error);
            this._speakWithBackendGTTS(cleanText, requestId, false);
          } else {
            this.isSpeaking = false;
            this.emitMicActivity();
          }
        };

        this.currentUtterance = utterance;
        window.speechSynthesis.speak(utterance);
        return;
      } catch (error) {
        console.warn("[VoiceControl] Browser TTS failed, falling back to gTTS:", error);
      }
    }

    this._speakWithBackendGTTS(cleanText, requestId, false);
  }

  private async _speakWithBackendGTTS(
    text: string,
    requestId: number,
    fallbackToBrowser: boolean = false
  ): Promise<void> {
    try {
      let dataUrl = this.ttsAudioCache.get(text);
      if (!dataUrl) {
        const { audio_base64 } = await apiClient.generateSpeech(text, "vi");
        if (requestId !== this.speakRequestId) return;
        dataUrl = `data:audio/mpeg;base64,${audio_base64}`;
        if (this.ttsAudioCache.size >= this.maxTtsCacheSize) {
          const oldestKey = this.ttsAudioCache.keys().next().value;
          if (oldestKey !== undefined) {
            this.ttsAudioCache.delete(oldestKey);
          }
        }
        this.ttsAudioCache.set(text, dataUrl);
      }

      if (requestId !== this.speakRequestId) return;

      const audio = new Audio(dataUrl);
      this.currentAudio = audio;

      // Route audio explicitly to the selected Bluetooth E13 speaker if supported (Chrome/Edge)
      if (
        this.selectedSpeakerId &&
        typeof (audio as any).setSinkId === "function"
      ) {
        try {
          await (audio as any).setSinkId(this.selectedSpeakerId);
        } catch (sinkErr) {
          console.warn("[VoiceControl] setSinkId failed, using default browser output:", sinkErr);
        }
      }

      audio.onplay = () => {
        this.isSpeaking = true;
        this.emitMicActivity();
      };
      audio.onended = () => {
        if (requestId === this.speakRequestId) {
          this.onSpeechFinished();
        }
      };
      audio.onerror = () => {
        if (requestId === this.speakRequestId) {
          this.onSpeechFinished();
        }
      };

      await audio.play();
    } catch (error) {
      console.error("[VoiceControl] Backend Vietnamese gTTS playback failed:", error);
      if (requestId === this.speakRequestId) {
        if (fallbackToBrowser) {
          this._speakWithBrowserTTS(text, requestId);
        } else {
          this.onSpeechFinished();
        }
      }
    }
  }

  stopSpeaking(): void {
    if (this.speakDebounceTimer) {
      clearTimeout(this.speakDebounceTimer);
      this.speakDebounceTimer = null;
    }
    this.pendingSpeakText = null;
    this.stopActivePlayback();
    this.speechMuteUntil = Date.now() + 100;
    this.emitMicActivity(true);
  }

  isCurrentlySpeaking(): boolean {
    return this.isSpeaking;
  }

  isActive(): boolean {
    return this.isListening;
  }

  cleanup(): void {
    this.stopListening();
    this.stopSpeaking();
    this.commandCallback = null;
    this.dictationCallback = null;
    this.commandCallbacks.clear();
    this.transcriptionCallbacks.clear();
    this.micActivityCallbacks.clear();
  }
}

let voiceControlInstance: VoiceControlService | null = null;

export function getVoiceControlService(): VoiceControlService {
  if (!voiceControlInstance) {
    voiceControlInstance = new VoiceControlService();
  }
  return voiceControlInstance;
}
