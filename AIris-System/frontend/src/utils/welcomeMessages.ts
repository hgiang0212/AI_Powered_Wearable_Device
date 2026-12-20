/**
 * Welcome message generator for voice-only mode (Vietnamese)
 */

type TimeOfDay = "morning" | "afternoon" | "evening" | "night";

interface WelcomeMessageConfig {
  mode: "Activity Guide" | "Scene Description";
  cameraOn: boolean;
}

function getTimeOfDay(): TimeOfDay {
  const hour = new Date().getHours();
  if (hour >= 5 && hour < 12) return "morning";
  if (hour >= 12 && hour < 18) return "afternoon";
  if (hour >= 18 && hour < 22) return "evening";
  return "night";
}

const WELCOME_MESSAGES: Record<TimeOfDay, string[]> = {
  morning: [
    "Chào buổi sáng. Tôi có thể giúp gì cho bạn?",
    "Chào buổi sáng. Hôm nay bạn muốn tìm gì?",
    "Chào buổi sáng. AIris đã sẵn sàng hỗ trợ bạn.",
  ],
  afternoon: [
    "Chào buổi chiều. Tôi có thể giúp gì cho bạn?",
    "Chào buổi chiều. Bạn cần tôi hỗ trợ việc gì?",
    "Chào buổi chiều. AIris đã sẵn sàng.",
  ],
  evening: [
    "Chào buổi tối. Tôi có thể giúp gì cho bạn?",
    "Chào buổi tối. Bạn cần tìm đồ vật gì không?",
    "Chào buổi tối. AIris luôn sẵn sàng hỗ trợ bạn.",
  ],
  night: [
    "Chào buổi tối. Tôi có thể giúp gì cho bạn?",
    "Chào buổi tối. AIris đã sẵn sàng hỗ trợ bạn.",
  ],
};

export function generateWelcomeMessage(config: WelcomeMessageConfig): string {
  const timeOfDay = getTimeOfDay();
  const messages = WELCOME_MESSAGES[timeOfDay];
  const greeting = messages[Math.floor(Math.random() * messages.length)];

  const parts: string[] = [greeting];

  if (config.mode === "Activity Guide") {
    parts.push("Đang ở chế độ hướng dẫn tìm đồ.");
  } else {
    parts.push("Đang ở chế độ mô tả khung cảnh.");
  }

  if (!config.cameraOn) {
    parts.push('Hãy nói "bật camera" khi bạn sẵn sàng.');
  }

  return parts.join(" ");
}
