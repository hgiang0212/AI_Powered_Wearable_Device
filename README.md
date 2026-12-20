# AIris — Hệ thống Trợ lý Thị giác Thông minh Hỗ trợ Người Khiếm thị

Phiên bản tinh gọn hỗ trợ **tiếng Việt hoàn toàn** của hệ thống trợ lý thị giác AIris (kế thừa và cải tiến từ [rajin-khan/AIris](https://github.com/rajin-khan/AIris)), chạy ổn định trên webcam laptop và hỗ trợ mở rộng sang phần cứng đeo **ESP32-CAM (OV2640)**.

## Tính năng cốt lõi

1. **Hướng dẫn tìm đồ chủ động (Activity Guide):**
   - Kết hợp **YOLO26s + BoT-SORT** (nhận diện 80 lớp đồ vật COCO, giữ ổn định ID và bù chuyển động camera CMC) cùng **MediaPipe Hands** (21 điểm mốc khớp bàn tay).
   - Dẫn đường bàn tay theo 3 chiều (trái/phải, lên/xuống, gần/xa) theo thời gian thực (~10 FPS, nhịp đọc chỉ dẫn 3 giây/lần), tích hợp vùng chết 5%, ước lượng độ sâu đơn camera ($R_{\text{depth}} = A_o / A_h$), xác nhận chạm vật ($\text{IoU}$ / $\text{OverlapRatio}$ / dự phòng che khuất) và phản hồi thích nghi (`handle_feedback`).
2. **Mô tả khung cảnh theo yêu cầu trên 1 khung hình (On-Demand Scene Description):**
   - Chỉ chụp và phân tích đúng **1 khung hình** khi người dùng yêu cầu (bằng nút bấm hoặc giọng nói), độ trễ 1–3 giây.
   - Kết hợp **YOLO26s** (vật thể + vị trí trái/trước mặt/phải), **BLIP-large** (nạp trễ, hiểu ngữ cảnh tổng thể $\le 50$ token) và **Groq LLM** (tổng hợp 1–2 câu tiếng Việt tự nhiên; tự động chuyển về chế độ ghép câu tiếng Việt cục bộ nếu không có API key).
3. **Điều khiển & phản hồi hoàn toàn bằng tiếng Việt:**
   - Nhận diện lệnh rảnh tay qua Web Speech API (`vi-VN`, hỗ trợ so khớp không dấu) và tùy chọn Whisper cục bộ.
   - Tổng hợp giọng đọc tiếng Việt 2 tầng: trình duyệt `SpeechSynthesis` (`vi-VN`) ưu tiên + `gTTS` máy chủ FastAPI dự phòng.
4. **Kiến trúc tinh gọn:** Đã lược bỏ hoàn toàn các mô-đun phát hiện té ngã, chấm điểm rủi ro và gửi email cảnh báo.

## Cấu trúc dự án

```text
├── AIris-System/
│   ├── backend/          # FastAPI Server, YOLO26s + BoT-SORT, MediaPipe, BLIP, TTS/STT
│   ├── frontend/         # Giao diện web React + TypeScript + Vite + Voice Control (vi-VN)
│   └── start_airis.ps1   # Script khởi chạy nhanh cả Backend & Frontend trên Windows
└── Documentation/
    ├── LaTeX_Report/     # Báo cáo LaTeX hoàn chỉnh (HUST) và hình vẽ minh họa
    ├── Thong_so_Chuc_nang_va_Phi_chuc_nang_AIris.docx
    ├── Khoi_Activity_Guide_AIris.pptx
    └── Khoi_Scene_Description_AIris.pptx
```

## Cài đặt và Chạy hệ thống (Windows)

### 1. Cấu hình biến môi trường (tùy chọn Groq LLM)
Sao chép file mẫu cấu hình và điền khóa API Groq miễn phí (lấy tại [console.groq.com/keys](https://console.groq.com/keys)):
```powershell
Copy-Item AIris-System\backend\.env.example AIris-System\backend\.env
# Mở AIris-System\backend\.env và bỏ dấu # ở dòng GROQ_API_KEY=...
```
*(Nếu không điền khóa Groq, hệ thống vẫn hoạt động bình thường ở chế độ dự phòng tiếng Việt cục bộ.)*

### 2. Cài đặt Backend (Python 3.11)
```powershell
cd AIris-System\backend
python -m venv venv
.\venv\Scripts\Activate.ps1
pip install -r requirements.txt
```
*(Trọng số `yolo26s.pt` sẽ được Ultralytics tự động tải ở lần chạy đầu tiên.)*

### 3. Cài đặt Frontend (Node.js 18+)
```powershell
cd AIris-System\frontend
npm install
```

### 4. Khởi chạy hệ thống
Chạy script khởi động nhanh từ thư mục gốc:
```powershell
.\AIris-System\start_airis.ps1
```
Hoặc chạy thủ công từng tiến trình:
- **Backend:** `cd AIris-System\backend; .\venv\Scripts\python.exe main.py` (chạy tại `http://localhost:8000`)
- **Frontend:** `cd AIris-System\frontend; npm run dev` (mở trình duyệt tại `http://localhost:5173`)

> **Gợi ý:** Nên mở ứng dụng trên **Microsoft Edge** hoặc **Google Chrome** để hỗ trợ tốt Web Speech API (`vi-VN`) và giọng đọc tiếng Việt tích hợp.

## Ghi nhận nguồn gốc

Dự án được phát triển, tinh gọn và Việt hóa dựa trên nền tảng mã nguồn mở [AIris](https://github.com/rajin-khan/AIris) của Rajin Khan & Saumik Saha Kabbya.
