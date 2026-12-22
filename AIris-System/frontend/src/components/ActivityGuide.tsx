import { useState, useEffect, useRef, useCallback } from "react";
import {
  Volume2,
  VolumeX,
  CheckCircle,
  XCircle,
  Loader2,
  Mic,
  MicOff,
  Trash2,
  RotateCcw,
} from "lucide-react";
import {
  apiClient,
  type TaskRequest,
  type ProximityInfo,
} from "../services/api";
import { getVoiceControlService } from "../services/voiceControl";
import { getProximityAudioService } from "../services/proximityAudio";

interface ActivityGuideProps {
  cameraOn: boolean;
  voiceOnlyMode?: boolean;
  pendingVoiceTask?: string | null;
  onPendingVoiceTaskHandled?: () => void;
}

// Log entry with metadata
interface LogEntry {
  id: number;
  instruction: string;
  timestamp: Date;
  stage: string;
  type: "user_query" | "instruction" | "task_start" | "task_complete" | "feedback";
}

// Only skip exact consecutive duplicate instructions so directional updates (trái/phải/lên/xuống) are never dropped
function isSignificantlyDifferent(
  newInstruction: string,
  recentEntries: LogEntry[]
): boolean {
  if (recentEntries.length === 0) return true;
  return recentEntries[0].instruction !== newInstruction;
}

// Helper to format relative time
function formatRelativeTime(date: Date): string {
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffSec = Math.floor(diffMs / 1000);

  if (diffSec < 5) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;

  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;

  const diffHour = Math.floor(diffMin / 60);
  return `${diffHour}h ago`;
}

// Stage badge colors
const stageBadgeColors: Record<string, string> = {
  IDLE: "bg-gray-600",
  FINDING_OBJECT: "bg-blue-600",
  GUIDING_TO_PICKUP: "bg-yellow-600",
  CONFIRMING_PICKUP: "bg-purple-600",
  VERIFYING_OBJECT: "bg-orange-600",
  AWAITING_FEEDBACK: "bg-pink-600",
  DONE: "bg-green-600",
};

export default function ActivityGuide({
  cameraOn,
  voiceOnlyMode = false,
  pendingVoiceTask = null,
  onPendingVoiceTaskHandled,
}: ActivityGuideProps) {
  const [taskInput, setTaskInput] = useState("");
  const [isProcessing, setIsProcessing] = useState(false);
  const [currentInstruction, setCurrentInstruction] = useState(
    "Hãy bật camera và nhập đồ vật cần tìm."
  );
  const [guidanceLog, setGuidanceLog] = useState<LogEntry[]>([]);
  const logIdCounterRef = useRef(0);
  const [stage, setStage] = useState("IDLE");
  const [awaitingFeedback, setAwaitingFeedback] = useState(false);
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [detectedObjects, setDetectedObjects] = useState<
    Array<{ name: string; box: number[] }>
  >([]);
  const [handDetected, setHandDetected] = useState(false);
  const [currentTaskTarget, setCurrentTaskTarget] = useState<string>("");
  const [cameraFacingTowardsUser, setCameraFacingTowardsUser] = useState<boolean>(true);
  const [proximityBeepEnabled, setProximityBeepEnabled] = useState<boolean>(true);
  const [proximityInfo, setProximityInfo] = useState<ProximityInfo | null>(null);
  const [autoSpeak, setAutoSpeak] = useState<boolean>(true);
  const [liveFps, setLiveFps] = useState<number>(0);
  const frameLoopActiveRef = useRef<boolean>(false);
  const frameTimeoutRef = useRef<number | null>(null);
  const fpsTimestampsRef = useRef<number[]>([]);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const lastInstructionRef = useRef<string>("");
  const prevStageRef = useRef<string>("IDLE");
  const proximityAudioRef = useRef(getProximityAudioService());

  // Refs for voice control
  const taskInputRef = useRef<HTMLInputElement>(null);
  const micButtonRef = useRef<HTMLButtonElement>(null);
  const startTaskButtonRef = useRef<HTMLButtonElement>(null);
  const yesButtonRef = useRef<HTMLButtonElement>(null);
  const noButtonRef = useRef<HTMLButtonElement>(null);
  const voiceControlRef = useRef(getVoiceControlService());
  const isInDictationModeRef = useRef(false);
  const dictationSilenceTimerRef = useRef<number | null>(null);
  const latestInterimTextRef = useRef<string>("");
  const [isDictating, setIsDictating] = useState(false);
  const lastSpokenInstructionRef = useRef<string>("");

  // Keep latest state in refs so voice callback never tears down dictation on state changes
  const taskInputValueRef = useRef(taskInput);
  const isProcessingRef = useRef(isProcessing);
  const awaitingFeedbackRef = useRef(awaitingFeedback);
  const cameraOnRef = useRef(cameraOn);
  const handleStartTaskRef = useRef<(overrideGoal?: string) => Promise<void>>(
    async () => {}
  );

  useEffect(() => {
    taskInputValueRef.current = taskInput;
  }, [taskInput]);

  useEffect(() => {
    isProcessingRef.current = isProcessing;
  }, [isProcessing]);

  useEffect(() => {
    awaitingFeedbackRef.current = awaitingFeedback;
  }, [awaitingFeedback]);

  useEffect(() => {
    cameraOnRef.current = cameraOn;
  }, [cameraOn]);

  useEffect(() => {
    proximityAudioRef.current.setEnabled(proximityBeepEnabled);
  }, [proximityBeepEnabled]);

  // Add entry to guidance log with duplicate filtering
  const addLogEntry = useCallback(
    (
      instruction: string,
      stage: string,
      type: LogEntry["type"] = "instruction"
    ) => {
      setGuidanceLog((prev) => {
        // Skip if this is a duplicate or too similar to recent entries
        if (
          type === "instruction" &&
          !isSignificantlyDifferent(instruction, prev)
        ) {
          return prev;
        }

        // Increment counter using ref (avoids stale closure issues)
        logIdCounterRef.current += 1;

        const newEntry: LogEntry = {
          id: logIdCounterRef.current,
          instruction,
          timestamp: new Date(),
          stage,
          type,
        };

        // Prepend new entry (newest first), keep max 50 entries
        return [newEntry, ...prev].slice(0, 50);
      });
    },
    []
  );

  // Clear guidance log
  const clearLog = useCallback(() => {
    setGuidanceLog([]);
  }, []);

  // Auto-read instructions & confirmation questions cleanly WITHOUT overlapping previous speech
  useEffect(() => {
    if (!voiceOnlyMode && !autoSpeak) {
      return;
    }

    if (
      currentInstruction &&
      currentInstruction !== lastSpokenInstructionRef.current &&
      currentInstruction !== "Hãy bật camera và nhập đồ vật cần tìm."
    ) {
      lastSpokenInstructionRef.current = currentInstruction;
      const isUrgent = stage === "AWAITING_FEEDBACK" || stage === "DONE";
      voiceControlRef.current.speakText(currentInstruction, isUrgent);
    }
  }, [currentInstruction, stage, voiceOnlyMode, autoSpeak]);

  // Auto-listen for spoken "Có" / "Không" confirmation in normal mode too (hands-free with Bluetooth E13)
  useEffect(() => {
    if (!awaitingFeedback || voiceOnlyMode || !cameraOn) {
      return;
    }

    const voiceControl = voiceControlRef.current;
    let cancelled = false;

    const cancelWait = voiceControl.waitForSpeechEnd(() => {
      if (cancelled || !awaitingFeedbackRef.current || isInDictationModeRef.current) {
        return;
      }

      isInDictationModeRef.current = true;
      setIsDictating(true);

      // Continuous dictation stays hot with zero restart gaps until a clear Yes/No is detected
      voiceControl.startDictation((dictatedText) => {
        if (cancelled || !awaitingFeedbackRef.current) return;
        const spoken = dictatedText.trim();
        if (!spoken) return;

        const lower = spoken.toLowerCase();
        const isYes = /(?:^|\s)(đúng rồi|đúng|có ạ|có|phải|vâng|dạ|ừ|rồi|chạm rồi|cầm được rồi|lấy được rồi|được rồi|xong rồi|ok|yes)(?:\s|$)/.test(lower);
        const isNo = /(?:^|\s)(không phải|chưa đúng|chưa chạm|sai rồi|nhầm|không|chưa|sai|no)(?:\s|$)/.test(lower);

        if (isYes || isNo) {
          voiceControl.stopDictation();
          isInDictationModeRef.current = false;
          setIsDictating(false);
          handleFeedback(isYes, spoken);
        }
      }, false, false);
    }, 180);

    return () => {
      cancelled = true;
      cancelWait();
      if (isInDictationModeRef.current) {
        voiceControl.stopDictation();
        isInDictationModeRef.current = false;
        setIsDictating(false);
      }
    };
  }, [awaitingFeedback, voiceOnlyMode, cameraOn]);

  // Voice control setup for Activity Guide (only depends on voiceOnlyMode so dictation is NEVER killed when taskInput updates)
  useEffect(() => {
    if (!voiceOnlyMode) {
      // Stop dictation if active
      voiceControlRef.current.stopDictation();
      isInDictationModeRef.current = false;
      setIsDictating(false);
      return;
    }

    const voiceControl = voiceControlRef.current;

    // Register command callback (don't start a new listener - App.tsx manages it)
    console.log(
      `[ActivityGuide] Registering voice command callback. Voice-only mode: ${voiceOnlyMode}`
    );
    const unregister = voiceControl.registerCommandCallback(
      (command, transcript) => {
        console.log(
          `[ActivityGuide] Voice command received: ${command} - "${transcript}"`,
          {
            isProcessing: isProcessingRef.current,
            cameraOn: cameraOnRef.current,
            isInDictationMode: isInDictationModeRef.current,
            awaitingFeedback: awaitingFeedbackRef.current,
            taskInput: taskInputValueRef.current.substring(0, 50),
          }
        );

        switch (command) {
          case "direct_find": {
            console.log(`[ActivityGuide] Direct 1-step find: "${transcript}"`);
            if (isInDictationModeRef.current) {
              voiceControl.stopDictation();
              isInDictationModeRef.current = false;
              setIsDictating(false);
            }
            if (!cameraOnRef.current) {
              voiceControl.markUserInteracted();
              voiceControl.speakText("Vui lòng bật camera trước khi tìm đồ.", true);
              return;
            }
            if (!isProcessingRef.current && transcript.trim()) {
              setTaskInput(transcript.trim());
              handleStartTaskRef.current(transcript.trim());
            }
            break;
          }

          case "enter_task":
            console.log(`[ActivityGuide] Processing enter_task command`);
            if (!cameraOnRef.current) {
              voiceControl.markUserInteracted();
              voiceControl.speakText("Vui lòng bật camera trước khi nhập nhiệm vụ.", true);
              return;
            }
            // Start dictation mode using voiceControl service
            if (!isInDictationModeRef.current && !isProcessingRef.current) {
              console.log(`[ActivityGuide] Starting dictation...`);
              isInDictationModeRef.current = true;
              setIsDictating(true);
              setTaskInput("");
              voiceControl.markUserInteracted();
              voiceControl.speakText("Bạn muốn tìm gì?", true);
              voiceControl.startDictation(
                (dictatedText, isFinal) => {
                  const newText = dictatedText.trim();
                  if (!newText) return;
                  if (!isFinal) {
                    setTaskInput(newText);
                    return;
                  }
                  setTaskInput(newText);
                },
                false,
                false
              );
            }
            break;

          case "start_task":
            console.log(`[ActivityGuide] Processing start_task command`);
            if (isInDictationModeRef.current) {
              voiceControl.stopDictation();
              isInDictationModeRef.current = false;
              setIsDictating(false);
            }
            if (!cameraOnRef.current) {
              voiceControl.markUserInteracted();
              voiceControl.speakText("Vui lòng bật camera trước khi tìm đồ.", true);
              return;
            }
            if (!isProcessingRef.current && taskInputValueRef.current.trim()) {
              console.log(
                `[ActivityGuide] Starting task with input: "${taskInputValueRef.current}"`
              );
              handleStartTaskRef.current(taskInputValueRef.current.trim());
            } else {
              voiceControl.markUserInteracted();
              voiceControl.speakText(
                "Bạn chưa nói tên đồ vật. Hãy nói tìm chai nước hoặc nói nhập nhiệm vụ.",
                true
              );
            }
            break;

          case "yes":
            if (awaitingFeedbackRef.current && yesButtonRef.current) {
              yesButtonRef.current.click();
            }
            break;

          case "no":
            if (awaitingFeedbackRef.current && noButtonRef.current) {
              noButtonRef.current.click();
            }
            break;

          default:
            console.log(`[ActivityGuide] Unhandled command: ${command}`);
        }
      }
    );

    return () => {
      unregister();
      voiceControl.stopDictation();
      isInDictationModeRef.current = false;
      setIsDictating(false);
    };
  }, [voiceOnlyMode]);

  // Execute pending voice find task if user said "tìm <vật>" while on another tab
  useEffect(() => {
    if (pendingVoiceTask && pendingVoiceTask.trim()) {
      const target = pendingVoiceTask.trim();
      onPendingVoiceTaskHandled?.();
      if (!cameraOnRef.current) {
        voiceControlRef.current.markUserInteracted();
        voiceControlRef.current.speakText(
          "Vui lòng bật camera trước khi tìm đồ.",
          true
        );
        return;
      }
      setTaskInput(target);
      handleStartTaskRef.current(target);
    }
  }, [pendingVoiceTask, onPendingVoiceTaskHandled]);

  useEffect(() => {
    if (cameraOn) {
      startFrameProcessing();
    } else {
      stopFrameProcessing();
      setFrameUrl(null);
      setLiveFps(0);
    }
    return () => stopFrameProcessing();
  }, [cameraOn]);

  // Update camera orientation when toggle changes
  useEffect(() => {
    if (cameraOn) {
      apiClient.setCameraOrientation(cameraFacingTowardsUser).catch((error) => {
        console.error("Failed to set camera orientation:", error);
      });
    }
  }, [cameraFacingTowardsUser, cameraOn]);

  const startFrameProcessing = () => {
    if (frameLoopActiveRef.current) return;
    frameLoopActiveRef.current = true;

    let consecutiveErrors = 0;
    const TARGET_FRAME_MS = 40; // Up to 25 FPS with zero overlapping HTTP requests
    const MAX_CONSECUTIVE_ERRORS = 5;

    const scheduleNext = (delayMs: number) => {
      if (!frameLoopActiveRef.current) return;
      frameTimeoutRef.current = window.setTimeout(processFrame, Math.max(0, delayMs));
    };

    const processFrame = async () => {
      if (!frameLoopActiveRef.current || !cameraOnRef.current) {
        stopFrameProcessing();
        return;
      }

      const startMs = performance.now();

      try {
        const result = await apiClient.processActivityFrame();
        if (!frameLoopActiveRef.current) return;

        consecutiveErrors = 0;

        const nowPerf = performance.now();
        fpsTimestampsRef.current.push(nowPerf);
        while (fpsTimestampsRef.current.length > 0 && nowPerf - fpsTimestampsRef.current[0] > 1000) {
          fpsTimestampsRef.current.shift();
        }
        setLiveFps(fpsTimestampsRef.current.length);

        setFrameUrl(`data:image/jpeg;base64,${result.frame}`);
        setCurrentInstruction(result.instruction);
        setStage(result.stage);
        setDetectedObjects(result.detected_objects || []);
        setHandDetected(result.hand_detected || false);
        setProximityInfo(result.proximity || null);

        // Proximity sonar beep feedback & stage transition chimes
        const prevStage = prevStageRef.current;
        if (prevStage === "FINDING_OBJECT" && result.stage === "GUIDING_TO_PICKUP") {
          proximityAudioRef.current.playTargetLockedChime();
        } else if (
          prevStage !== "AWAITING_FEEDBACK" &&
          (result.stage === "AWAITING_FEEDBACK" || result.proximity?.level === "reached")
        ) {
          proximityAudioRef.current.playReachedChime();
        } else if (result.stage === "GUIDING_TO_PICKUP" && result.proximity) {
          proximityAudioRef.current.updateProximity(result.proximity.level);
        }
        prevStageRef.current = result.stage;

        if (
          result.instruction &&
          result.instruction !== lastInstructionRef.current &&
          result.instruction !== "Hãy bật camera và nhập đồ vật cần tìm."
        ) {
          lastInstructionRef.current = result.instruction;
          addLogEntry(`🤖 AIris: ${result.instruction}`, result.stage, "instruction");
        }

        if (result.stage === "AWAITING_FEEDBACK") {
          setAwaitingFeedback(true);
        }

        const elapsed = performance.now() - startMs;
        scheduleNext(TARGET_FRAME_MS - elapsed);
      } catch (error: any) {
        if (!frameLoopActiveRef.current) return;
        consecutiveErrors++;

        const errorCode = error?.code || error?.response?.status || "";
        const errorMessage = error?.message || String(error) || "";
        const isResourceError =
          errorCode === "ERR_EMPTY_RESPONSE" ||
          errorCode === "ERR_INSUFFICIENT_RESOURCES" ||
          errorCode === 503 ||
          errorCode === 500 ||
          errorMessage.includes("ERR_EMPTY_RESPONSE") ||
          errorMessage.includes("ERR_INSUFFICIENT_RESOURCES") ||
          errorMessage.includes("Network Error") ||
          (error?.response?.status >= 500 && error?.response?.status < 600);

        if (isResourceError && consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
          console.error("[ActivityGuide] Too many consecutive errors, backing off 3s");
          consecutiveErrors = 0;
          scheduleNext(3000);
        } else {
          scheduleNext(200);
        }
      }
    };

    processFrame();
  };

  const stopFrameProcessing = () => {
    frameLoopActiveRef.current = false;
    if (frameTimeoutRef.current) {
      clearTimeout(frameTimeoutRef.current);
      frameTimeoutRef.current = null;
    }
    fpsTimestampsRef.current = [];
  };

  const handleStartTask = async (overrideGoal?: string, fromVoice: boolean = false) => {
    const goalText = (
      typeof overrideGoal === "string" ? overrideGoal : taskInput
    ).trim();

    if (!goalText || !cameraOnRef.current) {
      if (voiceOnlyMode) {
        voiceControlRef.current.markUserInteracted();
        voiceControlRef.current.speakText(
          "Vui lòng bật camera và nói tên đồ vật cần tìm.",
          true
        );
      } else if (!fromVoice) {
        alert("Vui lòng bật camera và nhập tên đồ vật cần tìm.");
      }
      return;
    }

    voiceControlRef.current.markUserInteracted();
    setIsProcessing(true);
    setAwaitingFeedback(false);
    proximityAudioRef.current.unlock();
    proximityAudioRef.current.reset();

    addLogEntry(
      `${fromVoice || voiceOnlyMode ? "🎤" : "⌨️"} Bạn hỏi: "${goalText}"`,
      "FINDING_OBJECT",
      "user_query"
    );

    try {
      const request: TaskRequest = { goal: goalText };
      const response = await apiClient.startTask(request);

      if (response.status === "success") {
        setCurrentInstruction(response.message);
        setStage(response.stage);
        setCurrentTaskTarget(response.primary_target || goalText);
        lastInstructionRef.current = response.message;

        addLogEntry(
          `🎯 Mục tiêu: ${response.primary_target || goalText} — ${response.message}`,
          response.stage,
          "task_start"
        );

        setTaskInput("");
      } else {
        addLogEntry(`⚠️ AIris: ${response.message}`, "IDLE", "feedback");
        if (voiceOnlyMode) {
          voiceControlRef.current.speakText(response.message, true);
        } else if (!fromVoice) {
          alert("Không thể bắt đầu tìm: " + response.message);
        }
      }
    } catch (error) {
      console.error("Error starting task:", error);
      addLogEntry("⚠️ Lỗi khi bắt đầu tìm đồ. Vui lòng thử lại.", "IDLE", "feedback");
      if (voiceOnlyMode) {
        voiceControlRef.current.speakText("Lỗi khi bắt đầu tìm đồ, vui lòng thử lại.", true);
      } else if (!fromVoice) {
        alert("Failed to start task. Please try again.");
      }
    } finally {
      setIsProcessing(false);
    }
  };

  const handleResetTask = async () => {
    try {
      await apiClient.resetActivityGuide();
      setStage("IDLE");
      setAwaitingFeedback(false);
      setCurrentTaskTarget("");
      setCurrentInstruction("Hãy bật camera và nhập đồ vật cần tìm.");
      lastInstructionRef.current = "";
      lastSpokenInstructionRef.current = "";
      addLogEntry("🔄 Đã dừng nhiệm vụ hiện tại.", "IDLE", "feedback");
    } catch (error) {
      console.error("Error resetting task:", error);
    }
  };

  handleStartTaskRef.current = handleStartTask;

  const handleFeedback = async (confirmed: boolean, spokenTranscript?: string) => {
    voiceControlRef.current.markUserInteracted();
    try {
      const response = await apiClient.submitFeedback({ confirmed });
      setAwaitingFeedback(false);
      setStage(response.next_stage);
      setCurrentInstruction(response.message);
      lastInstructionRef.current = response.message;

      const replyPrefix = spokenTranscript
        ? `🎤 Bạn nói "${spokenTranscript}"`
        : confirmed
        ? "Bạn chọn: Có"
        : "Bạn chọn: Không";

      if (confirmed && response.next_stage === "DONE") {
        addLogEntry(
          `✅ ${replyPrefix} — Hoàn thành tìm ${currentTaskTarget}!`,
          "DONE",
          "task_complete"
        );
      } else if (!confirmed) {
        const attemptInfo = response.failed_attempts
          ? ` (Lần ${response.failed_attempts})`
          : "";
        addLogEntry(
          `❌ ${replyPrefix}${attemptInfo} — Đang quét lại...`,
          response.next_stage,
          "feedback"
        );
      }
    } catch (error) {
      console.error("Error submitting feedback:", error);
    }
  };

  const handlePlayAudio = () => {
    if (!currentInstruction) return;
    voiceControlRef.current.markUserInteracted();
    voiceControlRef.current.speakText(currentInstruction, true);
  };

  return (
    <div className="flex-1 flex flex-col lg:flex-row p-6 md:p-10 gap-6 md:gap-10 overflow-hidden h-full">
      {/* Left Panel - Camera Feed */}
      <div className="flex-1 flex flex-col min-h-0 lg:min-h-0 lg:h-full">
        {/* Camera Orientation & Proximity Audio Toggle */}
        <div className="mb-3 flex items-center justify-between gap-3 flex-wrap">
          <button
            type="button"
            onClick={() => {
              const next = !proximityBeepEnabled;
              setProximityBeepEnabled(next);
              proximityAudioRef.current.setEnabled(next);
              if (next) {
                proximityAudioRef.current.playTargetLockedChime();
              }
            }}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-medium border transition-colors ${
              proximityBeepEnabled
                ? "bg-brand-gold/15 border-brand-gold text-brand-gold"
                : "bg-dark-surface border-dark-border text-dark-text-secondary hover:text-dark-text-primary"
            }`}
            title="Phát tiếng bíp tăng dần tốc độ và cao độ khi tay tiến lại gần đồ vật"
          >
            {proximityBeepEnabled ? (
              <Volume2 className="w-3.5 h-3.5" />
            ) : (
              <VolumeX className="w-3.5 h-3.5" />
            )}
            <span>
              Tiếng báo gần vật: {proximityBeepEnabled ? "BẬT" : "TẮT"}
            </span>
          </button>

          <label className="flex items-center gap-2 text-xs text-dark-text-secondary cursor-pointer hover:text-dark-text-primary transition-colors">
            <input
              type="checkbox"
              checked={cameraFacingTowardsUser}
              onChange={(e) => setCameraFacingTowardsUser(e.target.checked)}
              className="w-4 h-4 rounded border-dark-border bg-dark-bg text-brand-gold focus:ring-brand-gold focus:ring-offset-0 cursor-pointer"
            />
            <span>
              Camera is facing {cameraFacingTowardsUser ? "towards me" : "away from me"}
            </span>
          </label>
        </div>
        <div className="flex-1 bg-black rounded-3xl overflow-hidden relative border-2 border-dark-border shadow-2xl shadow-black/50 min-h-0 h-full">
          {cameraOn && frameUrl ? (
            <>
              <img
                src={frameUrl}
                alt="Camera feed"
                className="w-full h-full object-contain"
                style={{ display: "block", maxWidth: "100%", maxHeight: "100%" }}
              />
              <div className="absolute top-3 left-3 px-2.5 py-1 rounded-lg bg-black/70 border border-white/15 text-xs font-mono text-green-400">
                {liveFps} FPS
              </div>
            </>
          ) : (
            <div className="w-full h-full flex items-center justify-center text-dark-text-secondary bg-dark-surface">
              <div className="text-center">
                <p className="text-lg">Camera feed will appear here</p>
                {!cameraOn && (
                  <p className="text-sm mt-2">Please start the camera</p>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Right Panel - Controls and Logs */}
      <div className="lg:w-[38%] flex flex-col flex-shrink-0 gap-6 min-h-0 lg:h-full">
        {/* Task Input */}
        <div className="bg-dark-surface rounded-2xl border border-dark-border p-4">
          <h2 className="text-base font-semibold font-heading text-dark-text-primary mb-3">
            Task Input
          </h2>
          <div className="flex gap-2">
            <div className="flex-1 relative">
              <input
                ref={taskInputRef}
                type="text"
                value={taskInput}
                onChange={(e) => setTaskInput(e.target.value)}
                onKeyPress={(e) => e.key === "Enter" && handleStartTask()}
                placeholder="Nhập đồ vật cần tìm (VD: 'tìm chai nước', 'tìm điện thoại')"
                disabled={
                  !cameraOn ||
                  isProcessing ||
                  (stage !== "IDLE" && stage !== "DONE")
                }
                className="w-full px-4 py-2 pr-12 bg-dark-bg border border-dark-border rounded-xl text-dark-text-primary placeholder-dark-text-secondary focus:outline-none focus:border-brand-gold disabled:opacity-50"
              />
              {!voiceOnlyMode && (
                <button
                  ref={micButtonRef}
                  onClick={() => {
                    const voiceControl = voiceControlRef.current;
                    voiceControl.markUserInteracted();

                    const commitSpokenText = (raw: string) => {
                      const spoken = raw.trim();
                      if (!spoken) return;
                      if (dictationSilenceTimerRef.current) {
                        clearTimeout(dictationSilenceTimerRef.current);
                        dictationSilenceTimerRef.current = null;
                      }
                      latestInterimTextRef.current = "";
                      voiceControl.stopDictation();
                      isInDictationModeRef.current = false;
                      setIsDictating(false);

                      if (awaitingFeedback) {
                        const lower = spoken.toLowerCase();
                        if (/\b(đúng|có|phải|được|ok|yes)\b/.test(lower)) {
                          handleFeedback(true);
                          return;
                        }
                        if (/\b(không|chưa|sai|no)\b/.test(lower)) {
                          handleFeedback(false);
                          return;
                        }
                      }

                      setTaskInput(spoken);
                      handleStartTask(spoken, true);
                    };

                    if (!isInDictationModeRef.current) {
                      isInDictationModeRef.current = true;
                      latestInterimTextRef.current = "";
                      setIsDictating(true);
                      voiceControl.startDictation((dictatedText, isFinal) => {
                        const spoken = dictatedText.trim();
                        if (!spoken) return;

                        setTaskInput(spoken);
                        latestInterimTextRef.current = spoken;

                        if (dictationSilenceTimerRef.current) {
                          clearTimeout(dictationSilenceTimerRef.current);
                          dictationSilenceTimerRef.current = null;
                        }

                        if (isFinal) {
                          commitSpokenText(spoken);
                        } else {
                          dictationSilenceTimerRef.current = window.setTimeout(() => {
                            if (isInDictationModeRef.current && latestInterimTextRef.current) {
                              commitSpokenText(latestInterimTextRef.current);
                            }
                          }, 550);
                        }
                      }, true);
                    } else {
                      if (dictationSilenceTimerRef.current) {
                        clearTimeout(dictationSilenceTimerRef.current);
                        dictationSilenceTimerRef.current = null;
                      }
                      voiceControl.stopDictation();
                      isInDictationModeRef.current = false;
                      setIsDictating(false);
                    }
                  }}
                  disabled={
                    !cameraOn ||
                    isProcessing ||
                    (!awaitingFeedback && stage !== "IDLE" && stage !== "DONE")
                  }
                  className={`absolute right-2 top-1/2 -translate-y-1/2 p-2 rounded-lg transition-all ${
                    isDictating
                      ? "bg-red-600 text-white animate-pulse"
                      : "text-dark-text-secondary hover:text-brand-gold hover:bg-dark-surface"
                  } disabled:opacity-50 disabled:cursor-not-allowed`}
                  title={
                    isDictating
                      ? "Dừng nghe"
                      : "Nói yêu cầu tìm đồ bằng tiếng Việt"
                  }
                >
                  {isDictating ? (
                    <MicOff className="w-4 h-4" />
                  ) : (
                    <Mic className="w-4 h-4" />
                  )}
                </button>
              )}
              {voiceOnlyMode && (
                <div
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-2 text-brand-gold pointer-events-none"
                  title="Chế độ giọng nói đang bật - hãy nói trực tiếp 'tìm chai nước' hoặc 'nhập nhiệm vụ'"
                >
                  <Mic className="w-4 h-4 animate-pulse" />
                </div>
              )}
            </div>
            <button
              ref={startTaskButtonRef}
              onClick={() => handleStartTask()}
              disabled={
                !cameraOn ||
                isProcessing ||
                (stage !== "IDLE" && stage !== "DONE")
              }
              className="px-5 py-2 bg-brand-gold text-brand-charcoal rounded-xl font-semibold hover:bg-opacity-85 disabled:opacity-50 disabled:cursor-not-allowed transition-all"
            >
              {isProcessing ? (
                <Loader2 className="w-5 h-5 animate-spin" />
              ) : (
                "Start"
              )}
            </button>
            {stage !== "IDLE" && stage !== "DONE" && (
              <button
                onClick={handleResetTask}
                className="px-3 py-2 bg-dark-bg border border-dark-border text-dark-text-secondary hover:text-red-400 hover:border-red-400 rounded-xl transition-all"
                title="Dừng / Tìm vật khác"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
            )}
          </div>
          {!voiceOnlyMode && (
            <p className="text-xs text-dark-text-secondary mt-2">
              {isDictating ? (
                <span className="text-red-400">
                  🎤 Đang nghe... Hãy nói tên đồ vật cần tìm. Bấm lại micro để dừng.
                </span>
              ) : (
                <span>💡 Bấm biểu tượng micro để nhập đồ vật bằng giọng nói tiếng Việt</span>
              )}
            </p>
          )}
          {voiceOnlyMode && (
            <p className="text-xs text-dark-text-secondary mt-2">
              {isDictating ? (
                <span className="text-red-400">
                  🎤 Đang nghe... Nói "bắt đầu tìm" khi đọc xong.
                </span>
              ) : (
                <span>💡 Nói trực tiếp "tìm chai nước", "tìm điện thoại"... hoặc nói "nhập nhiệm vụ"</span>
              )}
            </p>
          )}
        </div>

        {/* Current Instruction */}
        <div className="bg-dark-surface rounded-2xl border border-dark-border p-4">
          <div className="flex items-center justify-between mb-2">
            <h2 className="text-base font-semibold font-heading text-dark-text-primary">
              Current Instruction
            </h2>
            <div className="flex items-center gap-2">
              <button
                onClick={() => {
                  voiceControlRef.current.markUserInteracted();
                  setAutoSpeak((v) => !v);
                }}
                className={`px-2.5 py-1 rounded-lg text-xs font-medium border flex items-center gap-1.5 transition-all ${
                  autoSpeak || voiceOnlyMode
                    ? "border-brand-gold/60 bg-brand-gold/15 text-brand-gold"
                    : "border-dark-border text-dark-text-secondary hover:text-dark-text-primary"
                }`}
                title="Tự động đọc chỉ dẫn bằng giọng nói"
              >
                {autoSpeak || voiceOnlyMode ? (
                  <Volume2 className="w-3.5 h-3.5" />
                ) : (
                  <VolumeX className="w-3.5 h-3.5" />
                )}
                <span>{autoSpeak || voiceOnlyMode ? "Tự đọc: BẬT" : "Tự đọc: TẮT"}</span>
              </button>
              <button
                onClick={handlePlayAudio}
                className="p-1.5 border border-dark-border text-dark-text-secondary rounded-lg hover:border-brand-gold hover:text-brand-gold transition-all"
                title="Đọc lại chỉ dẫn hiện tại"
              >
                <Volume2 className="w-4 h-4" />
              </button>
            </div>
          </div>
          <div className="bg-dark-bg rounded-lg p-3">
            <p className="text-dark-text-primary leading-snug text-sm">
              {currentInstruction}
            </p>
            {stage === "GUIDING_TO_PICKUP" && proximityInfo && proximityInfo.level !== "none" && (
              <div className="mt-2.5 pt-2 border-t border-dark-border flex items-center justify-between text-xs">
                <span className="text-dark-text-secondary">
                  Mức độ gần vật (bíp):
                </span>
                <span
                  className={`font-semibold px-2 py-0.5 rounded-full ${
                    proximityInfo.level === "very_close" || proximityInfo.level === "reached"
                      ? "bg-green-500/20 text-green-400"
                      : proximityInfo.level === "close"
                      ? "bg-yellow-500/20 text-yellow-300"
                      : proximityInfo.level === "medium"
                      ? "bg-blue-500/20 text-blue-300"
                      : "bg-gray-600/40 text-gray-300"
                  }`}
                >
                  {proximityInfo.level === "very_close"
                    ? "Rất gần (bíp nhanh)"
                    : proximityInfo.level === "close"
                    ? "Khá gần (bíp vừa nhanh)"
                    : proximityInfo.level === "medium"
                    ? "Trung bình"
                    : proximityInfo.level === "reached"
                    ? "Đã chạm vật!"
                    : "Còn xa (bíp chậm)"}
                  {proximityInfo.distance_px !== null ? ` · ${Math.round(proximityInfo.distance_px)} px` : ""}
                </span>
              </div>
            )}
          </div>

          {/* Feedback Buttons */}
          {awaitingFeedback && (
            <div className="mt-4 space-y-2">
              <p className="text-xs text-brand-gold flex items-center gap-1.5">
                <Mic className="w-3.5 h-3.5 animate-pulse" />
                <span>
                  Đang tự động nghe xác nhận (Kính E13 / Mic) — Hãy nói "Có" hoặc "Không"
                </span>
              </p>
              <div className="flex gap-3">
                <button
                  ref={yesButtonRef}
                  onClick={() => handleFeedback(true)}
                  className="flex-1 flex items-center justify-center gap-2 px-4 py-3 bg-green-600 text-white rounded-xl font-semibold hover:bg-green-700 transition-all"
                >
                  <CheckCircle className="w-5 h-5" />
                  Yes (Có)
                </button>
                <button
                  ref={noButtonRef}
                  onClick={() => handleFeedback(false)}
                  className="flex-1 flex items-center justify-center gap-2 px-4 py-3 bg-red-600 text-white rounded-xl font-semibold hover:bg-red-700 transition-all"
                >
                  <XCircle className="w-5 h-5" />
                  No (Không)
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Guidance Log */}
        <div className="flex-[2] bg-dark-surface rounded-2xl border border-dark-border p-4 overflow-hidden min-h-[200px] flex flex-col">
          <div className="flex items-center justify-between mb-2 flex-shrink-0">
            <h3 className="text-sm font-semibold font-heading text-dark-text-primary uppercase tracking-wider">
              Guidance Log
            </h3>
            {guidanceLog.length > 0 && (
              <button
                onClick={clearLog}
                className="p-1 text-dark-text-secondary hover:text-red-400 hover:bg-dark-bg rounded transition-all"
                title="Clear log"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          <div className="space-y-1 flex-1 overflow-y-auto custom-scrollbar pr-1">
            {guidanceLog.length === 0 ? (
              <p className="text-dark-text-secondary text-xs py-2">
                No entries yet. Start a task to see the log.
              </p>
            ) : (
              guidanceLog.map((entry) => (
                <div
                  key={entry.id}
                  className={`text-xs rounded px-2.5 py-1.5 flex items-start gap-2 ${
                    entry.type === "user_query"
                      ? "bg-purple-900/35 border-l-2 border-purple-400"
                      : entry.type === "task_start"
                      ? "bg-blue-900/30 border-l-2 border-blue-500"
                      : entry.type === "task_complete"
                      ? "bg-green-900/30 border-l-2 border-green-500"
                      : entry.type === "feedback"
                      ? "bg-orange-900/30 border-l-2 border-orange-500"
                      : "bg-dark-bg/50 border-l-2 border-brand-gold/40"
                  }`}
                >
                  {/* Instruction text - takes most space */}
                  <p
                    className={`flex-1 leading-snug ${
                      entry.type === "user_query"
                        ? "text-purple-200 font-medium"
                        : entry.type === "task_start"
                        ? "text-blue-200"
                        : entry.type === "task_complete"
                        ? "text-green-200"
                        : entry.type === "feedback"
                        ? "text-orange-200"
                        : "text-dark-text-primary/90"
                    }`}
                  >
                    {entry.instruction}
                  </p>
                  {/* Right side: Time + Stage badge */}
                  <div className="flex flex-col items-end gap-0.5 flex-shrink-0">
                    <span className="text-[10px] text-dark-text-secondary">
                      {formatRelativeTime(entry.timestamp)}
                    </span>
                    <span
                      className={`text-[9px] px-1.5 py-0.5 rounded text-white/90 ${
                        stageBadgeColors[entry.stage] || "bg-gray-600"
                      }`}
                    >
                      {entry.stage.replace(/_/g, " ")}
                    </span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Detection Info */}
        <div className="bg-dark-surface rounded-xl border border-dark-border px-4 py-2.5">
          <div className="grid grid-cols-2 gap-3 text-xs">
            <div>
              <span className="text-dark-text-secondary">
                Objects Detected:
              </span>
              <span className="ml-2 text-dark-text-primary font-semibold">
                {detectedObjects.length}
              </span>
            </div>
            <div>
              <span className="text-dark-text-secondary">Hand Detected:</span>
              <span
                className={`ml-2 font-semibold ${
                  handDetected ? "text-green-400" : "text-gray-400"
                }`}
              >
                {handDetected ? "Yes" : "No"}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Hidden audio element */}
      <audio ref={audioRef} />
    </div>
  );
}
