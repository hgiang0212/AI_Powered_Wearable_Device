import { useEffect, useRef, useState } from "react";
import { Loader2, Mic, Bot } from "lucide-react";
import type { MicActivityState } from "../services/voiceControl";

export interface TranscriptionPayload {
  type: "user" | "system" | "refresh";
  text: string;
  isInterim?: boolean;
  timestamp: number;
}

interface TranscriptionBubbleProps {
  voiceOnlyMode: boolean;
  transcription: TranscriptionPayload | null;
  micActivity: MicActivityState;
}

interface BubbleState {
  text: string;
  isVisible: boolean;
  isInterim: boolean;
}

const EMPTY_BUBBLE: BubbleState = {
  text: "",
  isVisible: false,
  isInterim: false,
};

export default function TranscriptionBubble({
  voiceOnlyMode,
  transcription,
  micActivity,
}: TranscriptionBubbleProps) {
  const [systemBubble, setSystemBubble] = useState<BubbleState>(EMPTY_BUBBLE);
  const [userBubble, setUserBubble] = useState<BubbleState>(EMPTY_BUBBLE);
  const [refreshBubble, setRefreshBubble] = useState<BubbleState>(EMPTY_BUBBLE);

  const systemTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const userTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = (ref: React.RefObject<ReturnType<typeof setTimeout> | null>) => {
    if (ref.current) {
      clearTimeout(ref.current);
      ref.current = null;
    }
  };

  const updateBubble = (
    text: string,
    isInterim: boolean,
    autoHideMs: number,
    setBubble: React.Dispatch<React.SetStateAction<BubbleState>>,
    timerRef: React.RefObject<ReturnType<typeof setTimeout> | null>
  ) => {
    clearTimer(timerRef);

    // Update immediately with zero entry animation delay so live words appear instantaneously
    setBubble({
      text,
      isVisible: true,
      isInterim,
    });

    // While user is actively speaking (interim), keep visible and use a longer safety timeout
    const timeoutMs = isInterim ? 8000 : autoHideMs;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setBubble((prev) => ({ ...prev, isVisible: false, isInterim: false }));
      setTimeout(() => {
        setBubble((prev) => (prev.isVisible ? prev : EMPTY_BUBBLE));
      }, 220);
    }, timeoutMs);
  };

  useEffect(() => {
    if (!transcription) return;

    const isInterim = Boolean(transcription.isInterim);
    if (transcription.type === "user") {
      updateBubble(transcription.text, isInterim, 4000, setUserBubble, userTimerRef);
    } else if (transcription.type === "system") {
      updateBubble(transcription.text, false, 4500, setSystemBubble, systemTimerRef);
    } else if (transcription.type === "refresh") {
      updateBubble(transcription.text, false, 2500, setRefreshBubble, refreshTimerRef);
    }
  }, [transcription]);

  // Clear bubbles when neither voice-only mode nor active mic listening is on
  useEffect(() => {
    if (!voiceOnlyMode && !micActivity.isListening) {
      clearTimer(systemTimerRef);
      clearTimer(userTimerRef);
      clearTimer(refreshTimerRef);
      setSystemBubble(EMPTY_BUBBLE);
      setUserBubble(EMPTY_BUBBLE);
      setRefreshBubble(EMPTY_BUBBLE);
    }
  }, [voiceOnlyMode, micActivity.isListening]);

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      clearTimer(systemTimerRef);
      clearTimer(userTimerRef);
      clearTimer(refreshTimerRef);
    };
  }, []);

  const shouldRender =
    voiceOnlyMode ||
    micActivity.isListening ||
    systemBubble.isVisible ||
    userBubble.isVisible ||
    refreshBubble.isVisible;

  if (!shouldRender) {
    return null;
  }

  // Real-time audio level equalizer bars driven directly by mic RMS / speech detection
  const renderAudioBars = () => {
    const level = micActivity.audioLevel;
    const active = micActivity.isSpeechDetected || userBubble.isInterim || level > 0.08;
    const heights = [
      Math.max(25, Math.min(100, Math.round((active ? 0.35 + level * 0.75 : 0.25) * 100))),
      Math.max(30, Math.min(100, Math.round((active ? 0.55 + level * 0.95 : 0.3) * 100))),
      Math.max(25, Math.min(100, Math.round((active ? 0.4 + level * 0.85 : 0.25) * 100))),
    ];

    return (
      <div className="flex items-end gap-[2px] h-3.5 flex-shrink-0" aria-hidden="true">
        {heights.map((pct, idx) => (
          <span
            key={idx}
            className={`w-[3px] rounded-full transition-[height] duration-75 ${
              active ? "bg-brand-gold" : "bg-brand-gold/45"
            }`}
            style={{ height: `${pct}%` }}
          />
        ))}
      </div>
    );
  };

  // Show refresh bubble if active (takes over the space)
  if (refreshBubble.isVisible || refreshBubble.text) {
    return (
      <div className="flex-1 max-w-2xl mx-6 flex justify-center">
        <div
          className={`h-10 px-4 py-2 rounded-xl border-2 bg-green-500/20 border-green-500 text-green-400 flex items-center gap-2.5 overflow-hidden transition-opacity duration-200 ${
            refreshBubble.isVisible ? "opacity-100" : "opacity-0 pointer-events-none"
          }`}
        >
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <Loader2 className="w-4 h-4 text-green-400 animate-spin" />
            <span className="text-[10px] font-semibold uppercase tracking-wider text-green-400/80 whitespace-nowrap">
              Refreshing
            </span>
          </div>
          <div className="h-5 w-px bg-green-500/30 flex-shrink-0" />
          <span className="text-xs font-medium flex-1 min-w-0 truncate">
            {refreshBubble.text}
          </span>
        </div>
      </div>
    );
  }

  const hasUserText = userBubble.isVisible && Boolean(userBubble.text);
  const showUserReadyState = !hasUserText && (voiceOnlyMode || micActivity.isListening);
  const userBubbleShown = hasUserText || showUserReadyState;

  const userDisplayText = hasUserText
    ? userBubble.text
    : micActivity.isSpeaking
    ? "AIris đang nói..."
    : micActivity.isSpeechDetected
    ? "Đang nhận giọng nói..."
    : "Đang nghe...";

  const userIsLive =
    userBubble.isInterim || (!hasUserText && micActivity.isSpeechDetected && !micActivity.isSpeaking);

  return (
    <div className="flex-1 max-w-2xl mx-6 flex gap-2 min-w-0">
      {/* Left: AIris TTS */}
      <div className="w-[50%] min-w-0 flex-shrink-0">
        <div
          className={`h-10 px-3.5 py-2 rounded-xl border-2 bg-dark-surface border-brand-gold text-dark-text-primary flex items-center gap-2.5 overflow-hidden transition-opacity duration-200 ${
            systemBubble.isVisible
              ? "opacity-100 animate-glowSystem"
              : "opacity-0 pointer-events-none"
          }`}
        >
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <Bot className="w-4 h-4 text-brand-gold" />
            <span className="text-[10px] font-semibold uppercase tracking-wider text-brand-gold/75 whitespace-nowrap">
              AIris
            </span>
          </div>
          <div className="h-5 w-px bg-brand-gold/20 flex-shrink-0" />
          <span className="text-xs font-medium flex-1 min-w-0 truncate">
            {systemBubble.text}
          </span>
        </div>
      </div>

      {/* Right: Real-Time User Speech & Mic Activity */}
      <div className="w-[50%] min-w-0 flex-shrink-0">
        <div
          className={`h-10 px-3.5 py-2 rounded-xl border-2 flex items-center gap-2.5 overflow-hidden transition-colors duration-150 ${
            userBubbleShown ? "opacity-100" : "opacity-0 pointer-events-none"
          } ${
            userIsLive
              ? "bg-brand-gold/25 border-brand-gold text-brand-gold animate-glowGold"
              : hasUserText
              ? "bg-brand-gold/20 border-brand-gold text-brand-gold"
              : "bg-brand-gold/10 border-brand-gold/45 text-brand-gold/80"
          }`}
        >
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <Mic
              className={`w-4 h-4 text-brand-gold ${
                userIsLive ? "animate-pulse" : ""
              }`}
            />
            <span className="text-[10px] font-semibold uppercase tracking-wider text-brand-gold/85 whitespace-nowrap">
              {userIsLive ? "Live" : "You"}
            </span>
          </div>

          <div className="h-5 w-px bg-brand-gold/30 flex-shrink-0" />

          {/* Keep newest spoken words visible when interim speech is long */}
          <div className="flex-1 min-w-0 overflow-hidden flex justify-end">
            <span
              className={`text-xs whitespace-nowrap ${
                hasUserText
                  ? userBubble.isInterim
                    ? "font-medium italic text-brand-gold"
                    : "font-semibold text-brand-gold"
                  : "font-normal opacity-75"
              }`}
              style={{ marginRight: "auto" }}
            >
              {userDisplayText}
            </span>
          </div>

          {micActivity.isListening && renderAudioBars()}
        </div>
      </div>
    </div>
  );
}
