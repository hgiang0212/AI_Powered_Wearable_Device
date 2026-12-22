/**
 * Voice Control Service - Vietnamese voice-only mode (STT + TTS)
 * Uses Web Speech API (vi-VN) for speech recognition,
 * and browser vi-VN SpeechSynthesis with automatic backend gTTS fallback.
 */

import { apiClient } from "./api";

interface SpeechRecognition extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onstart: ((this: SpeechRecognition, ev: Event) => any) | null;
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
export type DictationCallback = (text: string) => void;
export type TranscriptionCallback = (
  type: "user" | "system" | "refresh",
  text: string
) => void;

export class VoiceControlService {
  private recognition: SpeechRecognition | null = null;
  private isListening = false;
  private isDictationMode = false;
  private currentUtterance: SpeechSynthesisUtterance | null = null;
  private currentAudio: HTMLAudioElement | null = null;
  private commandCallback: VoiceCommandCallback | null = null;
  private dictationCallback: DictationCallback | null = null;
  private isSpeaking = false;
  private commandCallbacks: Set<VoiceCommandCallback> = new Set();
  private transcriptionCallbacks: Set<TranscriptionCallback> = new Set();
  private hasUserInteracted = false;
  private lastSpeakTime = 0;
  private speakDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private speakRequestId = 0;
  private cachedViVoice: SpeechSynthesisVoice | null = null;

  constructor() {
    this.initializeRecognition();
    this.initializeVoices();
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
      this.recognition.interimResults = false;
      this.recognition.lang = "vi-VN";

      this.recognition.onresult = (event: SpeechRecognitionEvent) => {
        const resultIndex = event.resultIndex;
        const rawTranscript = event.results[resultIndex][0].transcript.trim();
        const transcript = rawTranscript.toLowerCase();

        this.emitTranscription("user", rawTranscript);

        if (this.isDictationMode) {
          // Check for "start task" command in dictation mode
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

            this.isListening = false;
            if (this.recognition) {
              try {
                this.recognition.stop();
                this.recognition.abort();
              } catch {
                // Ignore
              }
            }

            this.notifyCallbacks("start_task", transcript);

            setTimeout(() => {
              if (!this.isDictationMode && this.recognition) {
                try {
                  this.isListening = true;
                  this.recognition.start();
                } catch (e) {
                  if (e instanceof Error && e.name !== "InvalidStateError") {
                    console.warn("[VoiceControl] Error restarting after dictation:", e);
                  }
                }
              }
            }, 500);
            return;
          }

          // Check for refresh command in dictation mode
          if (
            this.matchCommand(transcript, [
              "làm mới",
              "khởi động lại",
              "tải lại",
              "refresh",
            ])
          ) {
            this.emitTranscription("refresh", "Đang làm mới nhận diện giọng nói...");
            this.restartRecognition();
            return;
          }

          if (this.dictationCallback) {
            this.dictationCallback(rawTranscript);
          }
        } else {
          this.processCommand(transcript);
        }
      };

      this.recognition.onstart = () => {
        console.log("[VoiceControl] Vietnamese recognition started (vi-VN)");
      };

      this.recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
        if (event.error === "no-speech" || event.error === "aborted") {
          return;
        }
        console.error("[VoiceControl] Speech recognition error:", event.error);

        if (event.error === "not-allowed") {
          this.isListening = false;
        } else if (event.error === "network") {
          this.isListening = false;
          setTimeout(() => {
            if (!this.isDictationMode && this.recognition) {
              try {
                this.isListening = true;
                this.recognition.start();
              } catch {
                // Ignore
              }
            }
          }, 2000);
        }
      };

      this.recognition.onend = () => {
        if (this.isListening && this.recognition) {
          setTimeout(() => {
            if (this.isListening && this.recognition) {
              try {
                this.recognition.start();
              } catch (e) {
                if (e instanceof Error && e.name !== "InvalidStateError") {
                  if (e.name === "NotAllowedError" || e.name === "AbortError") {
                    this.isListening = false;
                  }
                }
              }
            }
          }, 150);
        }
      };

      return true;
    } catch (error) {
      console.error("Failed to initialize speech recognition:", error);
      return false;
    }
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

  private processCommand(transcript: string): void {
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
      return;
    }

    // 1. Direct 1-step object finding: e.g. "tìm chai nước", "tìm giúp điện thoại", "tìm cho tôi cái cốc"
    const directFindTarget = this.extractDirectFindTarget(transcript);
    if (directFindTarget) {
      this.notifyCallbacks("direct_find", directFindTarget);
      return;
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
      return;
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
      return;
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
      return;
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
      return;
    }

    // 3. Legacy recording aliases mapped to on-demand describe
    if (
      this.matchCommand(transcript, [
        "bắt đầu mô tả",
        "mô tả",
      ])
    ) {
      this.notifyCallbacks("describe_scene", transcript);
      return;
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
      return;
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
      return;
    }

    // 5. Confirmation (Yes / No)
    if (
      this.matchCommand(transcript, [
        "đúng rồi",
        "đúng",
        "có",
        "phải",
        "được rồi",
        "ok",
        "yes",
      ])
    ) {
      this.notifyCallbacks("yes", transcript);
      return;
    }

    if (
      this.matchCommand(transcript, [
        "không phải",
        "chưa đúng",
        "không",
        "chưa",
        "sai",
        "no",
      ])
    ) {
      this.notifyCallbacks("no", transcript);
      return;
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
      this.emitTranscription("refresh", "Đang làm mới nhận diện giọng nói...");
      this.restartRecognition();
      return;
    }

    console.log(`[VoiceControl] No Vietnamese command matched: "${transcript}"`);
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
    text: string
  ): void {
    this.transcriptionCallbacks.forEach((callback) => {
      try {
        callback(type, text);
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

    if (this.isListening && !this.isDictationMode) {
      return true;
    }

    if (this.isListening) {
      try {
        this.recognition.stop();
      } catch {
        // Ignore
      }
      setTimeout(() => {
        this.isListening = true;
        this.isDictationMode = false;
        try {
          this.recognition?.start();
        } catch {
          this.isListening = false;
        }
      }, 300);
      return true;
    }

    this.isListening = true;
    this.isDictationMode = false;

    try {
      this.recognition.start();
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === "InvalidStateError") {
        this.isListening = true;
        return true;
      }
      console.error("[VoiceControl] Failed to start recognition:", error);
      this.isListening = false;
      return false;
    }
  }

  startDictation(onDictation: DictationCallback): boolean {
    if (!this.recognition) {
      console.error("[VoiceControl] Cannot start dictation - recognition not initialized");
      return false;
    }

    const wasListening = this.isListening;
    this.dictationCallback = onDictation;
    this.isDictationMode = true;

    if (wasListening) {
      this.isListening = false;
      try {
        this.recognition.stop();
        this.recognition.abort();
      } catch {
        // Ignore
      }
    }

    const startDictationRecognition = () => {
      if (!this.recognition || !this.isDictationMode) return;
      try {
        this.recognition.start();
        this.isListening = true;
      } catch (error: any) {
        if (error?.name === "InvalidStateError") {
          this.isListening = true;
        } else {
          this.isListening = false;
          this.isDictationMode = false;
        }
      }
    };

    if (!wasListening) {
      startDictationRecognition();
    } else {
      setTimeout(startDictationRecognition, 250);
    }
    return true;
  }

  stopDictation(): void {
    const wasInDictation = this.isDictationMode;
    this.isDictationMode = false;
    this.dictationCallback = null;

    if (this.recognition && this.isListening) {
      try {
        this.recognition.stop();
      } catch {
        // Ignore
      }
    }

    if (wasInDictation && this.commandCallback && this.isListening) {
      setTimeout(() => {
        if (this.isListening && !this.isDictationMode && this.recognition) {
          try {
            this.recognition.start();
          } catch {
            // Ignore
          }
        }
      }, 300);
    }
  }

  stopListening(): void {
    this.isListening = false;
    this.isDictationMode = false;

    if (this.recognition) {
      try {
        this.recognition.stop();
      } catch {
        // Ignore
      }
    }
  }

  restartRecognition(): void {
    const wasInDictation = this.isDictationMode;
    const savedDictationCallback = this.dictationCallback;
    const savedCommandCallback = this.commandCallback;

    this.isListening = false;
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
        try {
          this.recognition.start();
        } catch {
          this.isListening = false;
        }
      }
    }, 300);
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

  async speakText(text: string, interrupt: boolean = true): Promise<void> {
    if (!text || text.trim() === "") return;

    if (!this.hasUserInteracted) {
      console.log("[VoiceControl] speakText skipped until user interaction:", text.substring(0, 50));
      return;
    }

    const now = Date.now();
    if (this.speakDebounceTimer) {
      clearTimeout(this.speakDebounceTimer);
      this.speakDebounceTimer = null;
    }

    if (interrupt && this.isSpeaking) {
      this.stopActivePlayback();
    }

    const timeSinceLastSpeak = now - this.lastSpeakTime;
    const DEBOUNCE_MS = 300;

    if (timeSinceLastSpeak < DEBOUNCE_MS && !interrupt) {
      this.speakDebounceTimer = setTimeout(() => {
        this._doSpeak(text, interrupt);
        this.speakDebounceTimer = null;
      }, DEBOUNCE_MS - timeSinceLastSpeak);
      return;
    }

    this._doSpeak(text, interrupt);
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
  }

  private _doSpeak(text: string, interrupt: boolean): void {
    const cleanText = text.trim();
    if (!cleanText) return;

    this.lastSpeakTime = Date.now();
    if (interrupt) {
      this.stopActivePlayback();
    }
    const requestId = ++this.speakRequestId;

    // 1. Use native browser Vietnamese voice if available (instant, lowest latency)
    const viVoice = this.getVietnameseBrowserVoice();
    if (typeof window !== "undefined" && window.speechSynthesis && viVoice) {
      try {
        const utterance = new SpeechSynthesisUtterance(cleanText);
        utterance.lang = "vi-VN";
        utterance.voice = viVoice;
        utterance.rate = 1.05;
        utterance.pitch = 1.0;
        utterance.volume = 1.0;

        utterance.onstart = () => {
          this.isSpeaking = true;
          this.currentUtterance = utterance;
          this.emitTranscription("system", cleanText);
        };

        utterance.onend = () => {
          this.isSpeaking = false;
          if (this.currentUtterance === utterance) {
            this.currentUtterance = null;
          }
        };

        utterance.onerror = (event) => {
          this.isSpeaking = false;
          if (this.currentUtterance === utterance) {
            this.currentUtterance = null;
          }
          if (event.error !== "interrupted" && event.error !== "canceled") {
            console.warn("[VoiceControl] Browser TTS error, falling back to gTTS:", event.error);
            this._speakWithBackendGTTS(cleanText, requestId);
          }
        };

        this.currentUtterance = utterance;
        window.speechSynthesis.speak(utterance);
        return;
      } catch (error) {
        console.warn("[VoiceControl] Browser TTS failed, falling back to gTTS:", error);
      }
    }

    // 2. Automatic fallback to backend Vietnamese gTTS (works on any browser without local vi-VN voice)
    this._speakWithBackendGTTS(cleanText, requestId);
  }

  private async _speakWithBackendGTTS(
    text: string,
    requestId: number
  ): Promise<void> {
    try {
      const { audio_base64 } = await apiClient.generateSpeech(text, "vi");
      // Drop stale response if a newer speak request or stop happened while fetching
      if (requestId !== this.speakRequestId) return;

      const audio = new Audio(`data:audio/mpeg;base64,${audio_base64}`);
      this.currentAudio = audio;

      audio.onplay = () => {
        this.isSpeaking = true;
        this.emitTranscription("system", text);
      };
      audio.onended = () => {
        this.isSpeaking = false;
        if (this.currentAudio === audio) {
          this.currentAudio = null;
        }
      };
      audio.onerror = () => {
        this.isSpeaking = false;
        if (this.currentAudio === audio) {
          this.currentAudio = null;
        }
      };

      await audio.play();
    } catch (error) {
      console.error("[VoiceControl] Backend Vietnamese gTTS playback failed:", error);
      this.isSpeaking = false;
    }
  }

  stopSpeaking(): void {
    if (this.speakDebounceTimer) {
      clearTimeout(this.speakDebounceTimer);
      this.speakDebounceTimer = null;
    }
    this.stopActivePlayback();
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
  }
}

let voiceControlInstance: VoiceControlService | null = null;

export function getVoiceControlService(): VoiceControlService {
  if (!voiceControlInstance) {
    voiceControlInstance = new VoiceControlService();
  }
  return voiceControlInstance;
}
