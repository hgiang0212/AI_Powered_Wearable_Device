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
  type: "instruction" | "task_start" | "task_complete" | "feedback";
}

// Helper function to calculate text similarity (Jaccard similarity on words)
function calculateSimilarity(str1: string, str2: string): number {
  const words1 = new Set(
    str1
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 2)
  );
  const words2 = new Set(
    str2
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 2)
  );

  if (words1.size === 0 && words2.size === 0) return 1;
  if (words1.size === 0 || words2.size === 0) return 0;

  const intersection = new Set([...words1].filter((x) => words2.has(x)));
  const union = new Set([...words1, ...words2]);

  return intersection.size / union.size;
}

// Helper function to check if instruction is meaningfully different
function isSignificantlyDifferent(
  newInstruction: string,
  recentEntries: LogEntry[]
): boolean {
  if (recentEntries.length === 0) return true;

  // Compare against last 5 entries to catch repeated patterns
  const recentToCheck = recentEntries.slice(0, 5);

  for (const entry of recentToCheck) {
    // Exact match - definitely a duplicate
    if (entry.instruction === newInstruction) return false;

    // Check similarity
    const similarity = calculateSimilarity(entry.instruction, newInstruction);
    if (similarity > 0.75) return false;
  }

  return true;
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
  const frameIntervalRef = useRef<number | null>(null);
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

  // Auto-read instructions when they change (voice-only mode ONLY)
  useEffect(() => {
    if (!voiceOnlyMode) {
      // Voice-only mode is OFF - don't speak
      return;
    }

    if (
      currentInstruction &&
      currentInstruction !== lastSpokenInstructionRef.current &&
      currentInstruction !== "Hãy bật camera và nhập đồ vật cần tìm."
    ) {
      lastSpokenInstructionRef.current = currentInstruction;
      // Interrupt previous audio and speak new instruction
      voiceControlRef.current.speakText(currentInstruction, true);
    }
  }, [currentInstruction, voiceOnlyMode]);

  // Auto-read confirmation question when awaiting feedback (voice-only mode ONLY)
  useEffect(() => {
    if (!voiceOnlyMode) {
      // Voice-only mode is OFF - don't speak
      return;
    }

    if (awaitingFeedback && currentInstruction) {
      // Read the confirmation question
      voiceControlRef.current.speakText(currentInstruction, true);
    }
  }, [awaitingFeedback, voiceOnlyMode, currentInstruction]);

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
              voiceControl.speakText("Được rồi, bạn muốn tìm đồ vật gì?", false);
              voiceControl.startDictation((dictatedText) => {
                console.log(
                  `[ActivityGuide] Dictation text received: "${dictatedText}"`
                );
                setTaskInput((prev) => {
                  const newText = dictatedText.trim();
                  if (newText) {
                    if (
                      !prev ||
                      (!newText.toLowerCase().includes(prev.toLowerCase()) &&
                        !prev.toLowerCase().includes(newText.toLowerCase()))
                    ) {
                      return prev ? prev + " " + newText : newText;
                    }
                    if (newText.toLowerCase().includes(prev.toLowerCase())) {
                      return newText;
                    }
                    return prev;
                  }
                  return prev;
                });
              });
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
    }
    return () => stopFrameProcessing();
  }, [cameraOn, stage]);

  // Update camera orientation when toggle changes
  useEffect(() => {
    if (cameraOn) {
      apiClient.setCameraOrientation(cameraFacingTowardsUser).catch((error) => {
        console.error("Failed to set camera orientation:", error);
      });
    }
  }, [cameraFacingTowardsUser, cameraOn]);

  const startFrameProcessing = () => {
    if (frameIntervalRef.current) return;

    let consecutiveErrors = 0;
    let lastFrameTime = 0;
    const FRAME_INTERVAL_MS = 100; // 10 FPS - smooth video feed
    const MAX_CONSECUTIVE_ERRORS = 5;

    const processFrame = async () => {
      // Stop if camera is off
      if (!cameraOn) {
        if (frameIntervalRef.current) {
          clearInterval(frameIntervalRef.current);
          frameIntervalRef.current = null;
        }
        return;
      }

      const now = Date.now();
      // Throttle to prevent overwhelming the backend
      if (now - lastFrameTime < FRAME_INTERVAL_MS) {
        return;
      }
      lastFrameTime = now;

      try {
        // Always use process-frame endpoint to get annotated frames with YOLO boxes and hand tracking
        const result = await apiClient.processActivityFrame();

        // Reset error counter on success
        consecutiveErrors = 0;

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

        // Only add to log if instruction is meaningfully different from the last one
        if (
          result.instruction &&
          result.instruction !== lastInstructionRef.current
        ) {
          lastInstructionRef.current = result.instruction;
          addLogEntry(result.instruction, result.stage, "instruction");
        }

        if (result.stage === "AWAITING_FEEDBACK") {
          setAwaitingFeedback(true);
        }
      } catch (error: any) {
        consecutiveErrors++;

        // Check for specific error types (Axios errors have error.code, error.response, etc.)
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

        if (isResourceError) {
          // Backend is overwhelmed or crashed - back off
          console.warn(
            `[ActivityGuide] Backend resource error (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}):`,
            {
              code: errorCode,
              message: errorMessage,
              status: error?.response?.status,
            }
          );

          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            // Too many errors - stop processing and wait
            console.error(
              "[ActivityGuide] Too many consecutive errors, stopping frame processing"
            );
            if (frameIntervalRef.current) {
              clearInterval(frameIntervalRef.current);
              frameIntervalRef.current = null;
            }
            // Restart after delay
            setTimeout(() => {
              if (cameraOn && frameIntervalRef.current === null) {
                console.log(
                  "[ActivityGuide] Retrying frame processing after backoff"
                );
                consecutiveErrors = 0;
                startFrameProcessing();
              }
            }, 5000); // Wait 5 seconds before retrying
            return;
          }
        } else {
          // Other errors - log but continue (reset counter after a few non-resource errors)
          if (consecutiveErrors > 3) {
            console.error("Error processing frame:", {
              error,
              code: errorCode,
              message: errorMessage,
              status: error?.response?.status,
            });
            consecutiveErrors = 0; // Reset after logging to prevent false positives
          }
        }
      }
    };

    processFrame();
    frameIntervalRef.current = window.setInterval(processFrame, 100); // Update every 100ms for smooth video (~10 FPS)
  };

  const stopFrameProcessing = () => {
    if (frameIntervalRef.current) {
      clearInterval(frameIntervalRef.current);
      frameIntervalRef.current = null;
    }
  };

  const handleStartTask = async (overrideGoal?: string) => {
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
      } else {
        alert("Vui lòng bật camera và nhập tên đồ vật cần tìm.");
      }
      return;
    }

    setIsProcessing(true);
    setAwaitingFeedback(false);
    proximityAudioRef.current.unlock();
    proximityAudioRef.current.reset();
    try {
      const request: TaskRequest = { goal: goalText };
      const response = await apiClient.startTask(request);

      if (response.status === "success") {
        setCurrentInstruction(response.message);
        setStage(response.stage);
        setCurrentTaskTarget(response.primary_target || goalText);
        lastInstructionRef.current = ""; // Reset to allow first instruction

        // Add task start entry to log (don't clear history)
        addLogEntry(
          `🎯 New Task: "${goalText}" → Target: ${
            response.primary_target || "unknown"
          }`,
          response.stage,
          "task_start"
        );

        setTaskInput("");
      } else {
        if (voiceOnlyMode) {
          voiceControlRef.current.markUserInteracted();
          voiceControlRef.current.speakText(response.message, true);
        } else {
          alert("Không thể bắt đầu tìm: " + response.message);
        }
      }
    } catch (error) {
      console.error("Error starting task:", error);
      if (voiceOnlyMode) {
        voiceControlRef.current.markUserInteracted();
        voiceControlRef.current.speakText("Lỗi khi bắt đầu tìm đồ, vui lòng thử lại.", true);
      } else {
        alert("Failed to start task. Please try again.");
      }
    } finally {
      setIsProcessing(false);
    }
  };

  handleStartTaskRef.current = handleStartTask;

  const handleFeedback = async (confirmed: boolean) => {
    try {
      const response = await apiClient.submitFeedback({ confirmed });
      setAwaitingFeedback(false);
      setStage(response.next_stage);
      setCurrentInstruction(response.message);
      lastInstructionRef.current = ""; // Reset to allow next instruction

      if (confirmed && response.next_stage === "DONE") {
        // Task completed
        addLogEntry(
          `✅ Task Completed: Found ${currentTaskTarget}!`,
          "DONE",
          "task_complete"
        );
      } else if (!confirmed) {
        // User said no - add feedback entry
        const attemptInfo = response.failed_attempts
          ? ` (Attempt #${response.failed_attempts})`
          : "";
        addLogEntry(
          `❌ Not correct${attemptInfo} - Rescanning...`,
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
            <img
              src={frameUrl}
              alt="Camera feed"
              className="w-full h-full object-contain"
              style={{ display: "block", maxWidth: "100%", maxHeight: "100%" }}
            />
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
                    // In non-voice-only mode, use voiceControl for dictation
                    const voiceControl = voiceControlRef.current;
                    if (!isInDictationModeRef.current) {
                      isInDictationModeRef.current = true;
                      setIsDictating(true);
                      voiceControl.startDictation((dictatedText) => {
                        setTaskInput((prev) => {
                          const newText = dictatedText.trim();
                          if (prev && !prev.endsWith(newText)) {
                            return prev + " " + newText;
                          }
                          return newText;
                        });
                      });
                    } else {
                      voiceControl.stopDictation();
                      isInDictationModeRef.current = false;
                      setIsDictating(false);
                    }
                  }}
                  disabled={
                    !cameraOn ||
                    isProcessing ||
                    (stage !== "IDLE" && stage !== "DONE")
                  }
                  className={`absolute right-2 top-1/2 -translate-y-1/2 p-2 rounded-lg transition-all ${
                    isDictating
                      ? "bg-red-600 text-white animate-pulse"
                      : "text-dark-text-secondary hover:text-brand-gold hover:bg-dark-surface"
                  } disabled:opacity-50 disabled:cursor-not-allowed`}
                  title={
                    isDictating
                      ? "Stop listening"
                      : "Start voice input"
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
            <button
              onClick={handlePlayAudio}
              className="p-1.5 border border-dark-border text-dark-text-secondary rounded-lg hover:border-brand-gold hover:text-brand-gold transition-all"
            >
              <Volume2 className="w-4 h-4" />
            </button>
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
            <div className="mt-4 flex gap-3">
              <button
                ref={yesButtonRef}
                onClick={() => handleFeedback(true)}
                className="flex-1 flex items-center justify-center gap-2 px-4 py-3 bg-green-600 text-white rounded-xl font-semibold hover:bg-green-700 transition-all"
              >
                <CheckCircle className="w-5 h-5" />
                Yes
              </button>
              <button
                ref={noButtonRef}
                onClick={() => handleFeedback(false)}
                className="flex-1 flex items-center justify-center gap-2 px-4 py-3 bg-red-600 text-white rounded-xl font-semibold hover:bg-red-700 transition-all"
              >
                <XCircle className="w-5 h-5" />
                No
              </button>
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
                    entry.type === "task_start"
                      ? "bg-blue-900/30 border-l-2 border-blue-500"
                      : entry.type === "task_complete"
                      ? "bg-green-900/30 border-l-2 border-green-500"
                      : entry.type === "feedback"
                      ? "bg-orange-900/30 border-l-2 border-orange-500"
                      : "bg-dark-bg/50"
                  }`}
                >
                  {/* Instruction text - takes most space */}
                  <p
                    className={`flex-1 leading-snug ${
                      entry.type === "task_start"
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
