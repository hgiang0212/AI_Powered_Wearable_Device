"""
Scene Description Service - On-demand single-frame scene description (Vietnamese)
Combines YOLO26s object detection + BLIP image captioning + Groq LLM (or Vietnamese fallback)
"""

import asyncio
import cv2
import json
import os
import re
import time
from datetime import datetime
from typing import Dict, List, Optional, Any
import numpy as np
from PIL import Image
from groq import Groq

from services.model_service import ModelService
from services.activity_guide_service import YOLO_TO_VI_NAME
from utils.frame_utils import draw_guidance_on_frame, load_font
from utils.ablation import get_ablation_flags

# Extended COCO class -> Vietnamese map (builds on ActivityGuide's map)
SCENE_YOLO_TO_VI: Dict[str, str] = {
    **YOLO_TO_VI_NAME,
    "dining table": "bàn ăn",
    "table": "cái bàn",
    "couch": "ghế sofa",
    "sofa": "ghế sofa",
    "bed": "giường",
    "potted plant": "chậu cây",
    "refrigerator": "tủ lạnh",
    "microwave": "lò vi sóng",
    "oven": "lò nướng",
    "sink": "bồn rửa",
    "clock": "đồng hồ",
    "suitcase": "va li",
    "tie": "cà vạt",
    "wine glass": "ly thủy tinh",
    "cat": "con mèo",
    "dog": "con chó",
    "bicycle": "xe đạp",
    "car": "ô tô",
    "motorcycle": "xe máy",
    "bus": "xe buýt",
    "truck": "xe tải",
    "traffic light": "đèn giao thông",
    "bench": "ghế dài",
    "bird": "con chim",
    "orange": "quả cam",
    "apple": "quả táo",
    "banana": "quả chuối",
    "sandwich": "bánh mì kẹp",
    "cake": "bánh ngọt",
    "pizza": "bánh pizza",
    "donut": "bánh vòng",
    "hair drier": "máy sấy tóc",
    "toilet": "bồn cầu",
    "stop sign": "biển báo dừng",
}

# Lightweight fallback translation for BLIP English captions when GROQ_API_KEY is not set
_EN_VI_PHRASES = [
    ("a person sitting in front of a computer", "một người đang ngồi trước máy tính"),
    ("a person sitting in front of a laptop", "một người đang ngồi trước máy tính xách tay"),
    ("a person sitting at a desk", "một người đang ngồi tại bàn làm việc"),
    ("a person sitting on a chair", "một người đang ngồi trên ghế"),
    ("a person holding a water bottle", "một người đang cầm chai nước"),
    ("a person holding a cell phone", "một người đang cầm điện thoại"),
    ("a person holding a phone", "một người đang cầm điện thoại"),
    ("a person holding a bottle", "một người đang cầm chai nước"),
    ("a person holding a cup", "một người đang cầm cốc"),
    ("a man sitting", "một người đàn ông đang ngồi"),
    ("a woman sitting", "một người phụ nữ đang ngồi"),
    ("a man wearing glasses", "một người đàn ông đeo kính"),
    ("a woman wearing glasses", "một người phụ nữ đeo kính"),
    ("a close up of a person", "cận cảnh một người"),
    ("a water bottle", "một chai nước"),
    ("a cell phone", "một chiếc điện thoại"),
    ("a computer monitor", "một màn hình máy tính"),
    ("a laptop computer", "một máy tính xách tay"),
    ("in front of a", "trước một"),
    ("in front of", "phía trước"),
    ("on a table", "trên bàn"),
    ("on a desk", "trên bàn làm việc"),
    ("on the floor", "trên sàn nhà"),
    ("in a room", "trong phòng"),
    ("living room", "phòng khách"),
    ("bedroom", "phòng ngủ"),
    ("kitchen", "nhà bếp"),
    ("cell phone", "điện thoại"),
    ("water bottle", "chai nước"),
    ("computer monitor", "màn hình máy tính"),
    ("laptop computer", "máy tính xách tay"),
    ("wearing glasses", "đeo kính"),
    ("looking at the camera", "đang nhìn vào camera"),
    ("a person", "một người"),
    ("a man", "một người đàn ông"),
    ("a woman", "một người phụ nữ"),
    ("a hand", "một bàn tay"),
    ("a bottle", "một chai nước"),
    ("a cup", "một cái cốc"),
    ("a book", "một quyển sách"),
    ("a laptop", "một máy tính xách tay"),
    ("a computer", "một máy tính"),
    ("a keyboard", "một bàn phím"),
    ("a chair", "một cái ghế"),
    ("a table", "một cái bàn"),
    ("a desk", "một bàn làm việc"),
    ("a window", "một cửa sổ"),
    ("a door", "một cánh cửa"),
    ("a bed", "một cái giường"),
    ("a wall", "một bức tường"),
    ("sitting", "đang ngồi"),
    ("standing", "đang đứng"),
    ("walking", "đang đi bộ"),
    ("holding", "đang cầm"),
    ("with", "với"),
    ("and", "và"),
]


class SceneDescriptionService:
    def __init__(self, model_service: ModelService):
        self.model_service = model_service
        self.groq_client = None
        self._init_groq()

        self.RECORDINGS_DIR = "recordings"
        self.HISTORY_FILE = os.path.join(self.RECORDINGS_DIR, "scene_history.json")
        self.YOLO_CONFIDENCE = 0.45
        self.MAX_HISTORY = 50
        self.history: List[Dict[str, Any]] = []

        self.FONT_PATH = os.path.join(os.path.dirname(__file__), "..", "RobotoCondensed-Regular.ttf")
        if not os.path.exists(self.FONT_PATH):
            self.FONT_PATH = os.path.join(
                os.path.dirname(__file__), "..", "..", "Merged_System", "RobotoCondensed-Regular.ttf"
            )

        os.makedirs(self.RECORDINGS_DIR, exist_ok=True)
        self._load_history()

        self.ablation = get_ablation_flags()
        if self.ablation.any_active():
            print(f"⚠️  Scene Description ablation: {self.ablation.describe()}")

    def _init_groq(self):
        """Initialize Groq client"""
        api_key = os.environ.get("GROQ_API_KEY")
        if not api_key or not api_key.strip():
            print("⚠️  [Scene Description] GROQ_API_KEY not found — will use local Vietnamese fallback")
            self.groq_client = None
            return

        try:
            self.groq_client = Groq(api_key=api_key)
            print("✅ [Scene Description] Groq client ready")
        except Exception as e:
            print(f"❌ [Scene Description] Failed to create Groq client: {e}")
            self.groq_client = None

    def _load_history(self):
        """Load persisted on-demand scene history from disk"""
        if not os.path.exists(self.HISTORY_FILE):
            self.history = []
            return
        try:
            with open(self.HISTORY_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
                if isinstance(data, list):
                    self.history = data[: self.MAX_HISTORY]
        except Exception as e:
            print(f"⚠️  Could not load scene history: {e}")
            self.history = []

    def _save_history(self):
        """Persist scene history as UTF-8 JSON"""
        try:
            with open(self.HISTORY_FILE, "w", encoding="utf-8") as f:
                json.dump(self.history[: self.MAX_HISTORY], f, indent=2, ensure_ascii=False)
        except Exception as e:
            print(f"⚠️  Could not save scene history: {e}")

    def _translate_caption_fallback(self, text: str) -> str:
        """Simple rule-based Vietnamese translation when Groq LLM is unavailable"""
        result = text.strip().lower()
        for en, vi in _EN_VI_PHRASES:
            result = re.sub(r"\b" + re.escape(en) + r"\b", vi, result)
        return result.capitalize() if result else text

    def _to_vi_object_name(self, label: str) -> str:
        return SCENE_YOLO_TO_VI.get(label.lower(), label)

    def _detect_objects_sync(
        self, frame: np.ndarray, camera_facing_towards_user: bool = True
    ):
        """Run YOLO26s on a single frame and extract Vietnamese names + rough positions"""
        yolo_model = self.model_service.get_yolo_model()
        if yolo_model is None:
            return frame.copy(), []

        device = self.model_service.get_yolo_device()
        h, w = frame.shape[:2]
        detected: List[Dict[str, Any]] = []

        try:
            results = yolo_model.predict(
                frame,
                conf=self.YOLO_CONFIDENCE,
                verbose=False,
                device=device,
            )
            annotated = results[0].plot(line_width=2)

            if results[0].boxes is not None and len(results[0].boxes) > 0:
                for box, cls, conf in zip(
                    results[0].boxes.xyxy, results[0].boxes.cls, results[0].boxes.conf
                ):
                    xyxy = box.cpu().numpy().tolist()
                    label = yolo_model.names[int(cls)]
                    cx = (xyxy[0] + xyxy[2]) / 2.0

                    if camera_facing_towards_user:
                        pos = (
                            "bên phải"
                            if cx < w / 3
                            else "bên trái"
                            if cx > 2 * w / 3
                            else "trước mặt"
                        )
                    else:
                        pos = (
                            "bên trái"
                            if cx < w / 3
                            else "bên phải"
                            if cx > 2 * w / 3
                            else "trước mặt"
                        )

                    detected.append(
                        {
                            "name": label,
                            "vi_name": self._to_vi_object_name(label),
                            "position": pos,
                            "confidence": round(float(conf), 2),
                        }
                    )
            return annotated, detected
        except Exception as e:
            print(f"⚠️  YOLO detection error in SceneDescription: {e}")
            return frame.copy(), []

    def _run_blip_sync(self, frame: np.ndarray, processor, model, device: str) -> str:
        """Run BLIP captioning on a single frame synchronously"""
        rgb_frame = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        image = Image.fromarray(rgb_frame)
        inputs = processor(images=image, return_tensors="pt").to(device)
        generated_ids = model.generate(**inputs, max_length=50)
        return processor.decode(generated_ids[0], skip_special_tokens=True).strip()

    def _get_groq_response(
        self,
        prompt: str,
        system_prompt: str,
        model: str = "openai/gpt-oss-120b",
    ) -> Optional[str]:
        if not self.groq_client:
            return None
        try:
            chat_completion = self.groq_client.chat.completions.create(
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": prompt},
                ],
                model=model,
                temperature=0.3,
                max_tokens=220,
            )
            return chat_completion.choices[0].message.content
        except Exception as e:
            print(f"⚠️  Groq API error in SceneDescription: {e}")
            return None

    def _format_object_summary(self, detected_objects: List[Dict[str, Any]]) -> str:
        """Create a deduplicated Vietnamese summary of detected objects and positions"""
        if not detected_objects:
            return ""
        grouped: Dict[tuple, int] = {}
        for obj in detected_objects:
            key = (obj["vi_name"], obj["position"])
            grouped[key] = grouped.get(key, 0) + 1

        parts = []
        for (vi_name, pos), count in grouped.items():
            if count > 1:
                parts.append(f"{count} {vi_name} ở {pos}")
            else:
                parts.append(f"{vi_name} ở {pos}")
        return ", ".join(parts)

    def _synthesize_vietnamese_description(
        self,
        raw_caption: Optional[str],
        vi_caption: Optional[str],
        detected_objects: List[Dict[str, Any]],
    ) -> str:
        """Combine BLIP caption + YOLO object list into a natural Vietnamese description"""
        objects_text = self._format_object_summary(detected_objects)

        # Use Groq LLM if available and not ablated
        if self.groq_client and not self.ablation.no_llm and (raw_caption or objects_text):
            prompt = (
                "Bạn là trợ lý thị giác cho người khiếm thị Việt Nam.\n"
                f"- Mô tả tổng quát từ camera (BLIP): {raw_caption or 'Không có'}\n"
                f"- Các vật thể nhận diện được và vị trí (YOLO): {objects_text or 'Không có'}\n\n"
                "Hãy viết 1 đến 2 câu TIẾNG VIỆT tự nhiên, ngắn gọn, dễ nghe mô tả khung cảnh trước mặt "
                "và vị trí những vật quan trọng (bên trái / trước mặt / bên phải). "
                "Chỉ trả về câu mô tả trực tiếp, không giải thích thêm, không markdown."
            )
            system_prompt = (
                "Bạn mô tả khung cảnh xung quanh bằng tiếng Việt rõ ràng, thân thiện, ngắn gọn cho người khiếm thị."
            )
            llm_text = self._get_groq_response(prompt, system_prompt=system_prompt)
            if llm_text and llm_text.strip():
                return llm_text.strip().strip('"')

        # Fallback without Groq LLM
        if vi_caption and objects_text:
            return f"{vi_caption}. Xung quanh có: {objects_text}."
        if vi_caption:
            return f"{vi_caption}."
        if objects_text:
            return f"Trước mặt có: {objects_text}."
        return "Không nhận diện rõ vật thể nào trong khung hình hiện tại."

    async def describe_frame(
        self, frame: np.ndarray, camera_facing_towards_user: bool = True
    ) -> Dict[str, Any]:
        """On-demand single-frame description combining YOLO26s + BLIP + Vietnamese synthesis"""
        t0 = time.time()
        loop = asyncio.get_event_loop()

        # 1. Fast YOLO26s object detection (~40-80ms)
        annotated_frame, detected_objects = await loop.run_in_executor(
            None, self._detect_objects_sync, frame, camera_facing_towards_user
        )

        # 2. Single-frame BLIP captioning (unless --noBLIP ablation)
        raw_caption: Optional[str] = None
        vi_caption: Optional[str] = None
        if not self.ablation.no_blip:
            vision_processor, vision_model, device = await self.model_service.load_vision_model()
            if vision_processor and vision_model:
                raw_caption = await loop.run_in_executor(
                    None, self._run_blip_sync, frame, vision_processor, vision_model, device
                )
                vi_caption = self._translate_caption_fallback(raw_caption)

        # 3. Synthesize final Vietnamese description (Groq LLM or local fallback)
        description_vi = await loop.run_in_executor(
            None,
            self._synthesize_vietnamese_description,
            raw_caption,
            vi_caption,
            detected_objects,
        )

        elapsed_ms = int((time.time() - t0) * 1000)
        timestamp = datetime.now().isoformat()

        # Draw Vietnamese description on the snapshot frame
        custom_font = load_font(self.FONT_PATH, size=20)
        annotated_frame = draw_guidance_on_frame(annotated_frame, description_vi, custom_font)

        # Save to history
        entry = {
            "id": f"scene_{datetime.now().strftime('%Y%m%d_%H%M%S_%f')}",
            "timestamp": timestamp,
            "description": description_vi,
            "caption": vi_caption or "",
            "detected_objects": detected_objects,
            "processing_time_ms": elapsed_ms,
        }
        self.history.insert(0, entry)
        self.history = self.history[: self.MAX_HISTORY]
        self._save_history()

        return {
            "annotated_frame": annotated_frame,
            "description": description_vi,
            "caption": vi_caption,
            "detected_objects": detected_objects,
            "timestamp": timestamp,
            "processing_time_ms": elapsed_ms,
        }

    def get_history(self) -> List[Dict[str, Any]]:
        return self.history

    def clear_history(self) -> None:
        self.history = []
        self._save_history()
