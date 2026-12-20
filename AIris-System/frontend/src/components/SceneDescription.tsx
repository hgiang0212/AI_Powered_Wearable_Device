import { useState, useEffect, useRef, useCallback } from "react";
import {
  Volume2,
  Eye,
  Sparkles,
  Loader2,
  Clock,
  Trash2,
  Camera,
  Box,
  History,
} from "lucide-react";
import {
  apiClient,
  type SceneDetectedObject,
  type SceneHistoryEntry,
} from "../services/api";
import { getVoiceControlService } from "../services/voiceControl";

interface SceneDescriptionProps {
  cameraOn: boolean;
  voiceOnlyMode?: boolean;
}

export default function SceneDescription({
  cameraOn,
  voiceOnlyMode = false,
}: SceneDescriptionProps) {
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [autoSpeak, setAutoSpeak] = useState(true);
  const [cameraFacingTowardsUser, setCameraFacingTowardsUser] = useState(true);
  const [currentDescription, setCurrentDescription] = useState("");
  const [detectedObjects, setDetectedObjects] = useState<SceneDetectedObject[]>(
    []
  );
  const [processingTimeMs, setProcessingTimeMs] = useState<number | null>(null);
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [snapshotUrl, setSnapshotUrl] = useState<string | null>(null);
  const [history, setHistory] = useState<SceneHistoryEntry[]>([]);

  const frameIntervalRef = useRef<number | null>(null);
  const previousFrameUrlRef = useRef<string | null>(null);
  const snapshotTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isAnalyzingRef = useRef(false);
  const voiceControlRef = useRef(getVoiceControlService());
  const describeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    loadHistory();
    return () => {
      if (previousFrameUrlRef.current) {
        URL.revokeObjectURL(previousFrameUrlRef.current);
      }
      if (snapshotTimerRef.current) {
        clearTimeout(snapshotTimerRef.current);
      }
    };
  }, []);

  const loadHistory = async () => {
    try {
      const items = await apiClient.getSceneHistory();
      setHistory(items);
    } catch (error) {
      console.error("Error loading scene history:", error);
    }
  };

  const handleDescribeScene = useCallback(async () => {
    if (!cameraOn) {
      const msg = "Hãy bật camera trước khi mô tả khung cảnh.";
      if (voiceOnlyMode) {
        voiceControlRef.current.markUserInteracted();
        voiceControlRef.current.speakText(msg, true);
      } else {
        alert(msg);
      }
      return;
    }

    if (isAnalyzingRef.current) return;
    isAnalyzingRef.current = true;
    setIsAnalyzing(true);

    // Quick audio cue so visually impaired users know processing started
    if (voiceOnlyMode || autoSpeak) {
      voiceControlRef.current.markUserInteracted();
      voiceControlRef.current.speakText("Đang quan sát khung cảnh...", true);
    }

    try {
      const result = await apiClient.describeScene(cameraFacingTowardsUser);
      setCurrentDescription(result.description);
      setDetectedObjects(result.detected_objects || []);
      setProcessingTimeMs(result.processing_time_ms);

      // Briefly show annotated snapshot (with YOLO boxes + Vietnamese label) for 3.5s
      if (result.frame) {
        setSnapshotUrl(`data:image/jpeg;base64,${result.frame}`);
        if (snapshotTimerRef.current) clearTimeout(snapshotTimerRef.current);
        snapshotTimerRef.current = setTimeout(() => {
          setSnapshotUrl(null);
        }, 3500);
      }

      if (voiceOnlyMode || autoSpeak) {
        voiceControlRef.current.markUserInteracted();
        voiceControlRef.current.speakText(result.description, true);
      }

      await loadHistory();
    } catch (error) {
      console.error("Error describing scene:", error);
      const errMsg = "Không thể mô tả khung cảnh lúc này. Hãy thử lại.";
      if (voiceOnlyMode) {
        voiceControlRef.current.speakText(errMsg, true);
      } else {
        alert(errMsg);
      }
    } finally {
      isAnalyzingRef.current = false;
      setIsAnalyzing(false);
    }
  }, [cameraOn, cameraFacingTowardsUser, voiceOnlyMode, autoSpeak]);

  // Voice control setup for on-demand description
  useEffect(() => {
    if (!voiceOnlyMode) return;

    const voiceControl = voiceControlRef.current;
    const unregister = voiceControl.registerCommandCallback((command) => {
      if (command === "describe_scene") {
        if (describeButtonRef.current) {
          describeButtonRef.current.click();
        } else {
          handleDescribeScene();
        }
      }
    });

    return () => unregister();
  }, [voiceOnlyMode, handleDescribeScene]);

  // Lightweight live camera preview (~5 FPS) — no heavy AI running continuously
  useEffect(() => {
    if (!cameraOn) {
      if (frameIntervalRef.current) {
        clearInterval(frameIntervalRef.current);
        frameIntervalRef.current = null;
      }
      if (previousFrameUrlRef.current) {
        URL.revokeObjectURL(previousFrameUrlRef.current);
        previousFrameUrlRef.current = null;
      }
      setFrameUrl(null);
      setSnapshotUrl(null);
      return;
    }

    let lastFrameTime = 0;
    const FRAME_INTERVAL_MS = 200;

    const updateFrame = async () => {
      const now = Date.now();
      if (now - lastFrameTime < FRAME_INTERVAL_MS) return;
      lastFrameTime = now;

      try {
        const nextUrl = await apiClient.getCameraFrame();
        if (previousFrameUrlRef.current) {
          URL.revokeObjectURL(previousFrameUrlRef.current);
        }
        previousFrameUrlRef.current = nextUrl;
        setFrameUrl(nextUrl);
      } catch (error: any) {
        if (
          error?.code !== "ERR_INSUFFICIENT_RESOURCES" &&
          error?.message?.includes("ERR_INSUFFICIENT_RESOURCES") === false
        ) {
          console.error("Error getting frame:", error);
        }
      }
    };

    updateFrame();
    frameIntervalRef.current = window.setInterval(
      updateFrame,
      FRAME_INTERVAL_MS
    );

    return () => {
      if (frameIntervalRef.current) {
        clearInterval(frameIntervalRef.current);
        frameIntervalRef.current = null;
      }
    };
  }, [cameraOn]);

  const handlePlayAudio = (text: string) => {
    if (!text) return;
    voiceControlRef.current.markUserInteracted();
    voiceControlRef.current.speakText(text, true);
  };

  const handleClearHistory = async () => {
    try {
      await apiClient.clearSceneHistory();
      setHistory([]);
    } catch (error) {
      console.error("Failed to clear scene history:", error);
    }
  };

  const formatTimeShort = (dateStr: string) => {
    try {
      return new Date(dateStr).toLocaleTimeString("vi-VN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    } catch {
      return "";
    }
  };

  const displayedImage = snapshotUrl || frameUrl;

  return (
    <div className="flex-1 flex flex-col lg:flex-row p-6 gap-5 overflow-hidden h-full">
      {/* Left Panel - Camera Feed & On-Demand Trigger */}
      <div className="flex-1 flex flex-col min-h-0 lg:h-full">
        {/* Header Controls */}
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <div className="flex items-center gap-3">
            <h2 className="text-base font-semibold font-heading text-dark-text-primary">
              Khung hình trực tiếp
            </h2>
            <label className="flex items-center gap-1.5 text-xs text-dark-text-secondary cursor-pointer hover:text-dark-text-primary">
              <input
                type="checkbox"
                checked={cameraFacingTowardsUser}
                onChange={(e) => setCameraFacingTowardsUser(e.target.checked)}
                className="w-3.5 h-3.5 rounded border-dark-border bg-dark-bg accent-brand-gold cursor-pointer"
              />
              <span>
                {cameraFacingTowardsUser ? "Webcam (đảo gương)" : "ESP32 (hướng ra ngoài)"}
              </span>
            </label>
          </div>

          <div className="flex items-center gap-3">
            <label className="flex items-center gap-1.5 text-xs text-dark-text-secondary cursor-pointer hover:text-dark-text-primary">
              <input
                type="checkbox"
                checked={autoSpeak}
                onChange={(e) => setAutoSpeak(e.target.checked)}
                className="w-3.5 h-3.5 rounded border-dark-border bg-dark-bg accent-brand-gold cursor-pointer"
              />
              <span>Tự động đọc</span>
            </label>

            <button
              ref={describeButtonRef}
              onClick={handleDescribeScene}
              disabled={!cameraOn || isAnalyzing}
              className="px-4 py-2 rounded-lg font-semibold text-sm transition-all flex items-center gap-2
                bg-brand-gold text-brand-charcoal hover:bg-opacity-90
                disabled:bg-dark-surface disabled:text-dark-text-secondary disabled:cursor-not-allowed"
            >
              {isAnalyzing ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Đang phân tích...
                </>
              ) : (
                <>
                  <Sparkles className="w-4 h-4" />
                  Mô tả cảnh này
                </>
              )}
            </button>
          </div>
        </div>

        {/* Video Feed */}
        <div className="flex-1 bg-black rounded-xl overflow-hidden relative border border-dark-border min-h-0 h-full">
          {cameraOn && displayedImage ? (
            <>
              <img
                src={displayedImage}
                alt="Camera feed"
                className="w-full h-full object-contain"
              />
              {snapshotUrl && (
                <div className="absolute top-3 left-3 flex items-center gap-1.5 bg-brand-gold text-brand-charcoal px-2.5 py-1 rounded text-xs font-semibold">
                  <Camera className="w-3.5 h-3.5" />
                  Ảnh vừa phân tích
                </div>
              )}
              {isAnalyzing && (
                <div className="absolute inset-0 bg-black/40 flex items-center justify-center">
                  <div className="bg-dark-surface border border-brand-gold/50 px-5 py-3 rounded-xl flex items-center gap-2.5 shadow-xl">
                    <Loader2 className="w-5 h-5 text-brand-gold animate-spin" />
                    <span className="text-sm font-medium text-dark-text-primary">
                      Đang phân tích 1 khung hình (YOLO + BLIP)...
                    </span>
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="w-full h-full flex items-center justify-center text-dark-text-secondary bg-dark-surface">
              <div className="text-center">
                <Eye className="w-10 h-10 mx-auto mb-2 opacity-30" />
                <p className="text-sm">Khung hình camera sẽ hiển thị tại đây</p>
                {!cameraOn && (
                  <p className="text-xs mt-1 opacity-60">
                    Hãy bật camera trước rồi bấm "Mô tả cảnh này" hoặc nói "mô tả cảnh này"
                  </p>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Voice hint bar */}
        <p className="text-xs text-dark-text-secondary mt-2">
          {voiceOnlyMode ? (
            <span>
              🎤 Chế độ giọng nói đang bật — nói{" "}
              <span className="text-brand-gold font-medium">"mô tả cảnh này"</span>{" "}
              hoặc{" "}
              <span className="text-brand-gold font-medium">"trước mặt có gì"</span>{" "}
              bất cứ lúc nào.
            </span>
          ) : (
            <span>
              💡 Chế độ mô tả 1 khung hình theo yêu cầu (không chạy nền liên tục). Bấm{" "}
              <span className="text-dark-text-primary font-medium">Mô tả cảnh này</span>{" "}
              khi bạn muốn nghe mô tả.
            </span>
          )}
        </p>
      </div>

      {/* Right Panel - Description & History */}
      <div className="lg:w-[38%] flex flex-col gap-4 min-h-0 lg:h-full overflow-hidden">
        {/* Current Scene Description */}
        <div className="bg-dark-surface rounded-xl border border-dark-border p-4 flex-shrink-0">
          <div className="flex items-center justify-between mb-2">
            <h3 className="text-xs font-semibold text-dark-text-secondary uppercase tracking-wider flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-brand-gold" />
              Mô tả khung cảnh
            </h3>
            <div className="flex items-center gap-2">
              {processingTimeMs !== null && (
                <span className="text-[11px] text-dark-text-secondary bg-dark-bg px-2 py-0.5 rounded">
                  {(processingTimeMs / 1000).toFixed(1)}s
                </span>
              )}
              <button
                onClick={() => handlePlayAudio(currentDescription)}
                disabled={!currentDescription}
                title="Đọc lại mô tả"
                className="p-1 text-dark-text-secondary hover:text-brand-gold transition-colors disabled:opacity-30"
              >
                <Volume2 className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="bg-dark-bg rounded-lg p-3.5 min-h-[76px]">
            {currentDescription ? (
              <p className="text-dark-text-primary text-sm leading-relaxed">
                {currentDescription}
              </p>
            ) : (
              <p className="text-dark-text-secondary text-sm opacity-60">
                Bấm "Mô tả cảnh này" hoặc nói "trước mặt có gì" để nhận mô tả tiếng Việt.
              </p>
            )}
          </div>

          {/* Detected Objects from YOLO26s */}
          {detectedObjects.length > 0 && (
            <div className="mt-3">
              <div className="flex items-center gap-1.5 text-[11px] text-dark-text-secondary uppercase tracking-wider mb-1.5">
                <Box className="w-3 h-3" />
                Vật thể nhận diện ({detectedObjects.length})
              </div>
              <div className="flex flex-wrap gap-1.5">
                {detectedObjects.map((obj, idx) => (
                  <span
                    key={`${obj.name}-${idx}`}
                    className="px-2 py-0.5 rounded-md text-xs bg-dark-bg border border-dark-border text-dark-text-primary"
                  >
                    {obj.vi_name}{" "}
                    <span className="text-brand-gold/80">· {obj.position}</span>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* History */}
        <div className="bg-dark-surface rounded-xl border border-dark-border flex-1 min-h-0 overflow-hidden flex flex-col">
          <div className="px-4 py-3 border-b border-dark-border flex items-center justify-between flex-shrink-0">
            <h3 className="text-xs font-semibold text-dark-text-secondary uppercase tracking-wider flex items-center gap-1.5">
              <History className="w-3.5 h-3.5" />
              Lịch sử mô tả ({history.length})
            </h3>
            {history.length > 0 && (
              <button
                onClick={handleClearHistory}
                title="Xóa lịch sử"
                className="p-1 text-dark-text-secondary hover:text-red-400 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="flex-1 overflow-y-auto custom-scrollbar p-3">
            {history.length === 0 ? (
              <div className="text-center py-8">
                <History className="w-8 h-8 text-dark-text-secondary/20 mx-auto mb-2" />
                <p className="text-dark-text-secondary text-sm">
                  Chưa có mô tả nào
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {history.map((item) => (
                  <div
                    key={item.id}
                    className="p-3 rounded-lg bg-dark-bg border border-dark-border hover:border-brand-gold/40 transition-colors"
                  >
                    <div className="flex items-center justify-between mb-1">
                      <div className="flex items-center gap-2 text-xs text-dark-text-secondary">
                        <Clock className="w-3 h-3" />
                        <span>{formatTimeShort(item.timestamp)}</span>
                        <span>· {(item.processing_time_ms / 1000).toFixed(1)}s</span>
                      </div>
                      <button
                        onClick={() => handlePlayAudio(item.description)}
                        title="Nghe lại"
                        className="p-1 text-dark-text-secondary hover:text-brand-gold transition-colors"
                      >
                        <Volume2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <p className="text-dark-text-primary text-xs leading-relaxed">
                      {item.description}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
