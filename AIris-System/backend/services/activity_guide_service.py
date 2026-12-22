"""
Activity Guide Service - Handles activity guide mode logic (Vietnamese voice guidance)
"""

import numpy as np
import cv2
import mediapipe as mp
import time
import re
import ast
from typing import Dict, List, Optional, Tuple, Any
from groq import Groq
import os

from services.model_service import ModelService
from utils.frame_utils import draw_guidance_on_frame, load_font
from utils.ablation import get_ablation_flags

# Vietnamese phrase -> (YOLO COCO class names, Vietnamese display name)
# Ordered from more specific (longer) phrases to shorter ones
VIETNAMESE_OBJECT_MAP: List[Tuple[str, List[str], str]] = [
    ("chai nước", ["bottle", "cup"], "chai nước"),
    ("bình nước", ["bottle", "cup"], "bình nước"),
    ("lọ nước", ["bottle"], "chai nước"),
    ("điện thoại", ["cell phone"], "điện thoại"),
    ("di động", ["cell phone"], "điện thoại"),
    ("cell phone", ["cell phone"], "điện thoại"),
    ("máy tính xách tay", ["laptop"], "máy tính xách tay"),
    ("máy tính", ["laptop"], "máy tính"),
    ("laptop", ["laptop"], "máy tính xách tay"),
    ("chuột máy tính", ["mouse"], "chuột máy tính"),
    ("con chuột", ["mouse"], "chuột máy tính"),
    ("bàn phím", ["keyboard"], "bàn phím"),
    ("điều khiển", ["remote"], "điều khiển"),
    ("đồng hồ", ["clock", "watch"], "đồng hồ"),
    ("quyển sách", ["book"], "quyển sách"),
    ("cuốn sách", ["book"], "quyển sách"),
    ("cốc nước", ["cup", "bottle"], "cốc nước"),
    ("ly nước", ["cup", "bottle"], "ly nước"),
    ("cái cốc", ["cup", "bottle"], "cái cốc"),
    ("cái ly", ["cup", "bottle"], "cái ly"),
    ("cái tách", ["cup"], "cái tách"),
    ("bàn chải", ["toothbrush"], "bàn chải"),
    ("túi xách", ["handbag", "backpack"], "túi xách"),
    ("cặp sách", ["backpack", "handbag"], "ba lô"),
    ("ba lô", ["backpack"], "ba lô"),
    ("balo", ["backpack"], "ba lô"),
    ("gấu bông", ["teddy bear"], "gấu bông"),
    ("bình hoa", ["vase"], "bình hoa"),
    ("lọ hoa", ["vase"], "lọ hoa"),
    ("màn hình", ["tv"], "màn hình"),
    ("quả táo", ["apple"], "quả táo"),
    ("quả chuối", ["banana"], "quả chuối"),
    ("quả cam", ["orange"], "quả cam"),
    ("cái kéo", ["scissors"], "cái kéo"),
    ("cái bát", ["bowl", "cup"], "cái bát"),
    ("cái tô", ["bowl"], "cái tô"),
    ("cái chén", ["cup", "bowl"], "cái chén"),
    ("cái thìa", ["spoon"], "cái thìa"),
    ("cái muỗng", ["spoon"], "cái muỗng"),
    ("cái nĩa", ["fork"], "cái nĩa"),
    ("cái dĩa", ["fork"], "cái dĩa"),
    ("con dao", ["knife"], "con dao"),
    ("cái ghế", ["chair"], "cái ghế"),
    ("cái ô", ["umbrella"], "cái ô"),
    ("cây dù", ["umbrella"], "cái dù"),
    ("chai", ["bottle", "cup"], "chai nước"),
    ("bình", ["bottle"], "bình nước"),
    ("cốc", ["cup", "bottle"], "cốc"),
    ("ly", ["cup", "bottle"], "ly"),
    ("tách", ["cup"], "tách"),
    ("sách", ["book"], "quyển sách"),
    ("vở", ["book"], "quyển vở"),
    ("chuột", ["mouse"], "chuột máy tính"),
    ("kéo", ["scissors"], "cái kéo"),
    ("bát", ["bowl"], "cái bát"),
    ("tô", ["bowl"], "cái tô"),
    ("chén", ["cup", "bowl"], "cái chén"),
    ("thìa", ["spoon"], "cái thìa"),
    ("muỗng", ["spoon"], "cái muỗng"),
    ("nĩa", ["fork"], "cái nĩa"),
    ("dao", ["knife"], "con dao"),
    ("ghế", ["chair"], "cái ghế"),
    ("túi", ["handbag", "backpack"], "túi xách"),
    ("táo", ["apple"], "quả táo"),
    ("chuối", ["banana"], "quả chuối"),
    ("cam", ["orange"], "quả cam"),
    ("tivi", ["tv"], "tivi"),
    ("tv", ["tv"], "tivi"),
    # English fallback keywords
    ("keyboard", ["keyboard"], "bàn phím"),
    ("mouse", ["mouse"], "chuột máy tính"),
    ("bottle", ["bottle", "cup"], "chai nước"),
    ("cup", ["cup", "bottle"], "cái cốc"),
    ("mug", ["cup"], "cái cốc"),
    ("watch", ["clock", "watch"], "đồng hồ"),
    ("clock", ["clock"], "đồng hồ"),
    ("phone", ["cell phone"], "điện thoại"),
    ("remote", ["remote"], "điều khiển"),
    ("book", ["book"], "quyển sách"),
    ("scissors", ["scissors"], "cái kéo"),
    ("backpack", ["backpack"], "ba lô"),
    ("handbag", ["handbag"], "túi xách"),
    ("bowl", ["bowl"], "cái bát"),
    ("spoon", ["spoon"], "cái thìa"),
    ("fork", ["fork"], "cái nĩa"),
    ("knife", ["knife"], "con dao"),
    ("chair", ["chair"], "cái ghế"),
    ("apple", ["apple"], "quả táo"),
    ("banana", ["banana"], "quả chuối"),
    ("orange", ["orange"], "quả cam"),
    ("umbrella", ["umbrella"], "cái ô"),
    ("toothbrush", ["toothbrush"], "bàn chải"),
    ("vase", ["vase"], "bình hoa"),
]

YOLO_TO_VI_NAME: Dict[str, str] = {
    "bottle": "chai nước",
    "cell phone": "điện thoại",
    "phone": "điện thoại",
    "cup": "cái cốc",
    "mug": "cái cốc",
    "clock": "đồng hồ",
    "watch": "đồng hồ",
    "book": "quyển sách",
    "laptop": "máy tính xách tay",
    "mouse": "chuột máy tính",
    "keyboard": "bàn phím",
    "remote": "điều khiển",
    "scissors": "cái kéo",
    "backpack": "ba lô",
    "handbag": "túi xách",
    "bowl": "cái bát",
    "spoon": "cái thìa",
    "fork": "cái nĩa",
    "knife": "con dao",
    "chair": "cái ghế",
    "apple": "quả táo",
    "banana": "quả chuối",
    "orange": "quả cam",
    "umbrella": "cái ô",
    "toothbrush": "bàn chải",
    "teddy bear": "gấu bông",
    "vase": "bình hoa",
    "tv": "màn hình",
    "person": "người",
}


class ActivityGuideService:
    def __init__(self, model_service: ModelService):
        self.model_service = model_service
        self.groq_client = None
        self._init_groq()

        # State management
        self.guidance_stage = "IDLE"
        self.current_instruction = "Hãy bật camera và nhập đồ vật cần tìm."
        self.instruction_history: List[str] = []
        self.target_objects: List[str] = []
        self.display_target_name: str = "đồ vật"
        self.found_object_location = None
        self.last_guidance_time = 0.0
        self.verification_pairs = []
        self.next_stage_after_guiding = ""
        self.task_done_displayed = False
        self.object_last_seen_time = None
        self.object_disappeared_notified = False

        # Camera orientation: True = facing towards user (webcam), False = facing away (ESP32 on chest)
        self.camera_facing_towards_user = True

        # Feedback tracking
        self.failed_attempts = 0
        self.last_failed_reason = None

        self.ablation = get_ablation_flags()
        if self.ablation.any_active():
            print(f"⚠️  Activity Guide ablation: {self.ablation.describe()}")

        # Constants (hysteresis thresholds + anti-flicker grace period)
        self.DEFAULT_CONFIDENCE_THRESHOLD = 0.30
        self.CONFIDENCE_THRESHOLD = self.DEFAULT_CONFIDENCE_THRESHOLD
        self.TRACKING_CONFIDENCE_THRESHOLD = 0.22
        self.OBJECT_LOST_GRACE_SEC = 2.5
        self.DISTANCE_THRESHOLD_PIXELS = 100
        self.OCCLUSION_IOU_THRESHOLD = 0.3
        self.GUIDANCE_UPDATE_INTERVAL_SEC = 3
        self.POST_SPEECH_DELAY_SEC = 3

        # Font path (cached once for high FPS)
        self.FONT_PATH = os.path.join(os.path.dirname(__file__), "..", "RobotoCondensed-Regular.ttf")
        if not os.path.exists(self.FONT_PATH):
            self.FONT_PATH = os.path.join(
                os.path.dirname(__file__), "..", "..", "Merged_System", "RobotoCondensed-Regular.ttf"
            )
        self._cached_font = load_font(self.FONT_PATH, size=22)

        # Object aliases
        self.OBJECT_ALIASES = {
            "phone": ["cell phone"],
            "watch": ["clock"],
            "bottle": ["cup", "mug"],
        }
        self.VERIFICATION_PAIRS = [("watch", "clock")]

    def _to_vi_name(self, yolo_label: str) -> str:
        return YOLO_TO_VI_NAME.get(yolo_label.lower(), yolo_label)

    def _init_groq(self):
        """Initialize Groq client"""
        api_key = os.environ.get("GROQ_API_KEY") or os.environ.get("groq_api_key")
        if not api_key or not api_key.strip():
            print("⚠️  GROQ_API_KEY not found — Activity Guide will use built-in Vietnamese parser")
            self.groq_client = None
            return

        try:
            self.groq_client = Groq(api_key=api_key)
            print("✓ Groq client initialized successfully (Activity Guide)")
        except Exception as e:
            print(f"❌ Failed to initialize Groq client: {e}")
            self.groq_client = None

    def _get_groq_response(
        self,
        prompt: str,
        system_prompt: str = "You are a helpful assistant.",
        model: str = "openai/gpt-oss-120b",
    ) -> Optional[str]:
        """Get response from Groq API. Returns None if unavailable."""
        if not self.groq_client:
            return None
        try:
            messages = [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": prompt},
            ]
            chat_completion = self.groq_client.chat.completions.create(
                messages=messages,
                model=model,
            )
            return chat_completion.choices[0].message.content
        except Exception as e:
            print(f"Error calling Groq API: {e}")
            return None

    async def start_task(
        self, goal: str, target_objects: Optional[List[str]] = None
    ) -> Dict[str, Any]:
        """Start a new task (supports Vietnamese and English requests)"""
        self.instruction_history = []
        self.task_done_displayed = False
        self.is_speaking = False
        self.object_last_seen_time = None
        self.object_disappeared_notified = False

        self.failed_attempts = 0
        self.last_failed_reason = None
        self.CONFIDENCE_THRESHOLD = self.DEFAULT_CONFIDENCE_THRESHOLD
        if hasattr(self, "DEPTH_STRICTNESS_MULTIPLIER"):
            del self.DEPTH_STRICTNESS_MULTIPLIER

        if target_objects is None:
            target_extracted = False
            goal_lower = goal.lower().strip()

            # 1. Fast built-in Vietnamese + English dictionary match first
            for phrase, yolo_classes, vi_display in VIETNAMESE_OBJECT_MAP:
                # Word-boundary check that also works cleanly with Vietnamese diacritics
                pattern = r"(?<!\w)" + re.escape(phrase) + r"(?!\w)"
                if re.search(pattern, goal_lower):
                    self.verification_pairs = self.VERIFICATION_PAIRS
                    self.target_objects = list(dict.fromkeys(yolo_classes))
                    self.display_target_name = vi_display
                    target_extracted = True
                    print(f"✓ Matched '{phrase}' -> YOLO {self.target_objects} (VI: {vi_display})")
                    break

            # 2. Fallback to Groq LLM extraction for less common COCO objects
            if not target_extracted and self.groq_client:
                extraction_prompt = (
                    f"From the user's request (may be in Vietnamese or English): '{goal}', "
                    "identify the single primary physical object in standard English COCO/YOLO class names "
                    "(e.g., 'bottle', 'cell phone', 'cup', 'book', 'laptop', 'mouse', 'keyboard', 'remote', 'chair', 'backpack'). "
                    "Respond ONLY with a Python list of lowercase English names, e.g. ['bottle']."
                )
                response = self._get_groq_response(extraction_prompt)
                if response:
                    match = re.search(r"\[.*?\]", response)
                    if match:
                        try:
                            target_list = ast.literal_eval(match.group(0))
                            if isinstance(target_list, list) and target_list:
                                primary_target = str(target_list[0]).strip().lower()
                                self.verification_pairs = self.VERIFICATION_PAIRS
                                if primary_target in self.OBJECT_ALIASES:
                                    target_list.extend(self.OBJECT_ALIASES[primary_target])
                                self.target_objects = list(
                                    dict.fromkeys(str(t).strip().lower() for t in target_list)
                                )
                                self.display_target_name = self._to_vi_name(primary_target)
                                target_extracted = True
                        except (ValueError, SyntaxError) as e:
                            print(f"Failed to parse list from LLM response: {e}")

            if not target_extracted:
                return {
                    "status": "error",
                    "message": (
                        f"Tôi chưa nhận diện được đồ vật trong yêu cầu '{goal}'. "
                        "Hãy thử nói rõ hơn, ví dụ: 'tìm chai nước', 'tìm điện thoại', 'tìm cái cốc', 'tìm quyển sách'."
                    ),
                    "target_objects": [],
                    "primary_target": "",
                    "stage": "IDLE",
                }
        else:
            self.target_objects = [t.strip().lower() for t in target_objects]
            self.display_target_name = (
                self._to_vi_name(self.target_objects[0]) if self.target_objects else "đồ vật"
            )

        if not self.target_objects:
            return {
                "status": "error",
                "message": "Không xác định được đồ vật cần tìm. Hãy thử nhập lại (VD: 'tìm chai nước', 'tìm điện thoại').",
                "target_objects": [],
                "primary_target": "",
                "stage": "IDLE",
            }

        self.guidance_stage = "FINDING_OBJECT"
        self.current_instruction = f"Được rồi, tôi sẽ giúp bạn tìm {self.display_target_name}."
        self.instruction_history.append(self.current_instruction)
        self.last_guidance_time = time.time()
        self.found_object_location = None

        return {
            "status": "success",
            "message": self.current_instruction,
            "target_objects": self.target_objects,
            "primary_target": self.display_target_name,
            "stage": self.guidance_stage,
        }

    async def process_frame(self, frame: np.ndarray) -> Dict[str, Any]:
        """Process a frame for activity guide - always shows YOLO boxes and hand tracking"""
        yolo_model = self.model_service.get_yolo_model()
        hand_model = self.model_service.get_hand_model()

        if yolo_model is None:
            annotated_frame = frame.copy()
            detected_hands = []
            if hand_model is not None and not self.ablation.no_hand_tracking:
                try:
                    rgb_frame = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
                    mp_results = hand_model.process(rgb_frame)
                    if mp_results.multi_hand_landmarks:
                        for hand_landmarks in mp_results.multi_hand_landmarks:
                            h, w, _ = frame.shape
                            coords = [(lm.x, lm.y) for lm in hand_landmarks.landmark]
                            x_min, y_min = np.min(coords, axis=0)
                            x_max, y_max = np.max(coords, axis=0)
                            current_hand_box = [
                                int(x_min * w),
                                int(y_min * h),
                                int(x_max * w),
                                int(y_max * h),
                            ]
                            detected_hands.append({"box": current_hand_box})
                            mp.solutions.drawing_utils.draw_landmarks(
                                annotated_frame,
                                hand_landmarks,
                                mp.solutions.hands.HAND_CONNECTIONS,
                            )
                except Exception as e:
                    print(f"Error processing hand detection: {e}")

            custom_font = load_font(self.FONT_PATH, size=22)
            annotated_frame = draw_guidance_on_frame(
                annotated_frame, self.current_instruction, custom_font
            )

            return {
                "annotated_frame": annotated_frame,
                "guidance": None,
                "stage": self.guidance_stage,
                "instruction": "Chưa tải được mô hình YOLO",
                "detected_objects": [],
                "hand_detected": len(detected_hands) > 0,
            }

        device = self.model_service.get_yolo_device()
        inference_conf = min(self.CONFIDENCE_THRESHOLD, self.TRACKING_CONFIDENCE_THRESHOLD)

        yolo_results = None
        try:
            yolo_results = yolo_model.track(
                frame,
                persist=True,
                conf=inference_conf,
                verbose=False,
                device=device,
                tracker="botsort.yaml",
            )
            annotated_frame = yolo_results[0].plot(line_width=2)
        except Exception as e:
            print(f"Error running YOLO tracking: {e}")
            try:
                yolo_results = yolo_model.predict(
                    frame,
                    conf=inference_conf,
                    verbose=False,
                    device=device,
                )
                annotated_frame = yolo_results[0].plot(line_width=2)
            except Exception as e2:
                print(f"Error with YOLO predict fallback: {e2}")
                annotated_frame = frame.copy()

        detected_hands = []
        if hand_model is not None and not self.ablation.no_hand_tracking:
            try:
                rgb_frame = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
                mp_results = hand_model.process(rgb_frame)

                if mp_results.multi_hand_landmarks:
                    for hand_landmarks in mp_results.multi_hand_landmarks:
                        h, w, _ = frame.shape
                        coords = [(lm.x, lm.y) for lm in hand_landmarks.landmark]
                        x_min, y_min = np.min(coords, axis=0)
                        x_max, y_max = np.max(coords, axis=0)
                        current_hand_box = [
                            int(x_min * w),
                            int(y_min * h),
                            int(x_max * w),
                            int(y_max * h),
                        ]
                        detected_hands.append({"box": current_hand_box})
                        mp.solutions.drawing_utils.draw_landmarks(
                            annotated_frame,
                            hand_landmarks,
                            mp.solutions.hands.HAND_CONNECTIONS,
                        )
            except Exception as e:
                print(f"Error processing hand detection: {e}")
                detected_hands = []

        # Collect all candidate detections with confidence, picking the best box per class
        # (closest to tracked location if already locked, otherwise highest confidence)
        detected_objects: Dict[str, List[float]] = {}
        detected_objects_conf: Dict[str, float] = {}
        target_candidates: List[Tuple[str, List[float], float]] = []

        if yolo_results is not None and yolo_results[0].boxes is not None and len(yolo_results[0].boxes) > 0:
            boxes_xyxy = yolo_results[0].boxes.xyxy
            boxes_cls = yolo_results[0].boxes.cls
            boxes_conf = yolo_results[0].boxes.conf
            for box_t, cls_t, conf_t in zip(boxes_xyxy, boxes_cls, boxes_conf):
                obj_name = yolo_model.names[int(cls_t)]
                box_list = box_t.cpu().numpy().tolist()
                conf_val = float(conf_t.item())

                # Require normal threshold for initial finding, allow lower continuation threshold while tracking
                is_target = obj_name in self.target_objects
                min_conf = (
                    self.TRACKING_CONFIDENCE_THRESHOLD
                    if (is_target and self.guidance_stage == "GUIDING_TO_PICKUP" and self.found_object_location is not None)
                    else self.CONFIDENCE_THRESHOLD
                )
                if conf_val < min_conf:
                    continue

                if is_target:
                    target_candidates.append((obj_name, box_list, conf_val))

                if obj_name not in detected_objects or conf_val > detected_objects_conf.get(obj_name, -1.0):
                    detected_objects[obj_name] = box_list
                    detected_objects_conf[obj_name] = conf_val

        # Pick best target candidate on EVERY frame so 1-2 frame flickers never reset tracking
        target_visible_this_frame = False
        if target_candidates:
            if self.found_object_location is not None:
                prev_center = np.array(self._get_box_center(self.found_object_location))
                best_name, best_box, _ = min(
                    target_candidates,
                    key=lambda item: float(np.linalg.norm(prev_center - np.array(self._get_box_center(item[1]))))
                    - item[2] * 30.0,
                )
                # Mild EMA smoothing (65% new + 35% previous) to stabilize box jitter
                smoothed_box = [
                    0.65 * best_box[i] + 0.35 * self.found_object_location[i]
                    for i in range(4)
                ]
                self.found_object_location = smoothed_box
                detected_objects[best_name] = smoothed_box
            else:
                best_name, best_box, _ = max(target_candidates, key=lambda item: item[2])
                detected_objects[best_name] = best_box
            self.object_last_seen_time = time.time()
            self.object_disappeared_notified = False
            target_visible_this_frame = True

        # Compute real-time proximity metrics on EVERY frame (for live audio sonar beeps + instant reach trigger)
        proximity_info: Dict[str, Any] = {
            "distance_px": None,
            "relative_distance": None,
            "level": "none",
            "target_visible": target_visible_this_frame,
            "hand_detected": len(detected_hands) > 0,
        }
        instant_trigger = False

        if self.guidance_stage == "FINDING_OBJECT" and target_visible_this_frame:
            # Lock onto target immediately as soon as seen on ANY frame (no 3s delay!)
            instant_trigger = True

        if (
            self.guidance_stage == "GUIDING_TO_PICKUP"
            and self.found_object_location is not None
            and detected_hands
        ):
            target_center = self._get_box_center(self.found_object_location)
            closest_hand = min(
                detected_hands,
                key=lambda h_item: np.linalg.norm(
                    np.array(target_center) - np.array(self._get_box_center(h_item["box"]))
                ),
            )
            reached_now, dist_now, _, _ = self._is_hand_at_object(
                closest_hand["box"], self.found_object_location, frame.shape
            )
            frame_w = max(frame.shape[1], 1)
            rel_dist = float(dist_now / frame_w)

            if reached_now:
                prox_level = "reached"
                self.guidance_stage = self.next_stage_after_guiding or "CONFIRMING_PICKUP"
            elif rel_dist < 0.10:
                prox_level = "very_close"
            elif rel_dist < 0.18:
                prox_level = "close"
            elif rel_dist < 0.30:
                prox_level = "medium"
            else:
                prox_level = "far"

            proximity_info = {
                "distance_px": round(float(dist_now), 1),
                "relative_distance": round(rel_dist, 4),
                "level": prox_level,
                "target_visible": target_visible_this_frame,
                "hand_detected": True,
            }

        should_update = (
            (instant_trigger or (time.time() - self.last_guidance_time > self.GUIDANCE_UPDATE_INTERVAL_SEC))
            and self.guidance_stage not in ["IDLE", "DONE", "AWAITING_FEEDBACK", "CONFIRMING_PICKUP", "VERIFYING_OBJECT"]
            and len(self.target_objects) > 0
        )

        if should_update:
            await self._update_guidance(frame, detected_objects, detected_hands, yolo_model)

        if self.guidance_stage in ["CONFIRMING_PICKUP", "VERIFYING_OBJECT"]:
            target_vi = (
                "đồ vật"
                if self.guidance_stage == "VERIFYING_OBJECT"
                else self.display_target_name
            )
            confirmation_text = (
                f"Tay bạn đã chạm tới {target_vi}. Có đúng vật bạn cần không? "
                "Hãy nói có hoặc không, hoặc bấm nút xác nhận."
            )
            if self.current_instruction != confirmation_text:
                print("✓ Hand reached object! Transitioning to AWAITING_FEEDBACK stage.")
                self._update_instruction(confirmation_text)
                self.guidance_stage = "AWAITING_FEEDBACK"
                proximity_info["level"] = "reached"

        if self.found_object_location and self.guidance_stage == "GUIDING_TO_PICKUP":
            box = self.found_object_location
            # Solid yellow when detected on this frame, amber/orange when held during brief flicker grace period
            box_color = (0, 255, 255) if target_visible_this_frame else (0, 165, 255)
            cv2.rectangle(
                annotated_frame,
                (int(box[0]), int(box[1])),
                (int(box[2]), int(box[3])),
                box_color,
                3,
            )

        annotated_frame = draw_guidance_on_frame(
            annotated_frame, self.current_instruction, self._cached_font
        )

        return {
            "annotated_frame": annotated_frame,
            "guidance": {
                "instruction": self.current_instruction,
                "stage": self.guidance_stage,
            },
            "stage": self.guidance_stage,
            "instruction": self.current_instruction,
            "detected_objects": [
                {"name": name, "box": box} for name, box in detected_objects.items()
            ],
            "hand_detected": len(detected_hands) > 0,
            "object_location": self.found_object_location,
            "hand_location": detected_hands[0]["box"] if detected_hands else None,
            "proximity": proximity_info,
        }

    async def _update_guidance(
        self, frame: np.ndarray, detected_objects: Dict, detected_hands: List, yolo_model
    ):
        """Update guidance based on current state"""
        primary_target = self.target_objects[0] if self.target_objects else None
        target_vi = self.display_target_name or (self._to_vi_name(primary_target) if primary_target else "đồ vật")

        if self.guidance_stage == "FINDING_OBJECT":
            found_target_name = next(
                (target for target in self.target_objects if target in detected_objects),
                None,
            )
            if found_target_name:
                self.found_object_location = detected_objects[found_target_name]
                location_desc = self._describe_location_detailed(
                    self.found_object_location, frame.shape
                )

                if self.ablation.no_active_guidance:
                    instruction = (
                        f"Tôi thấy {target_vi} {location_desc}. "
                        "Chế độ dẫn hướng đã tắt. Hãy xác nhận khi bạn lấy được vật."
                    )
                    self._update_instruction(instruction)
                    self.guidance_stage = "AWAITING_FEEDBACK"
                    return

                verification_needed = (primary_target, found_target_name) in self.verification_pairs
                if verification_needed:
                    found_vi = self._to_vi_name(found_target_name)
                    instruction = (
                        f"Tôi thấy vật có thể là {target_vi}, trông giống {found_vi}. "
                        "Tôi sẽ hướng dẫn tay bạn tới để kiểm tra."
                    )
                    self._update_instruction(instruction)
                    self.next_stage_after_guiding = "VERIFYING_OBJECT"
                    self.guidance_stage = "GUIDING_TO_PICKUP"
                else:
                    instruction = (
                        f"Tuyệt vời, tôi thấy {target_vi} {location_desc}. "
                        "Bây giờ tôi sẽ hướng dẫn tay bạn đến đó."
                    )
                    self._update_instruction(instruction)
                    self.next_stage_after_guiding = "CONFIRMING_PICKUP"
                    self.guidance_stage = "GUIDING_TO_PICKUP"
            else:
                new_instruction = (
                    f"Tôi đang tìm {target_vi}. Hãy xoay nhẹ camera để quét khu vực xung quanh."
                )
                if self.current_instruction != new_instruction:
                    self._update_instruction(new_instruction)

        elif self.guidance_stage == "GUIDING_TO_PICKUP":
            target_box = self.found_object_location

            object_still_visible = any(
                target in detected_objects for target in self.target_objects
            )
            if object_still_visible:
                for target in self.target_objects:
                    if target in detected_objects:
                        self.found_object_location = detected_objects[target]
                        target_box = detected_objects[target]
                        break
                self.object_last_seen_time = time.time()
                self.object_disappeared_notified = False

            if self.ablation.no_hand_tracking:
                if not target_box:
                    self._update_instruction(
                        f"Tôi đang tìm {target_vi}. Hãy xoay nhẹ camera để quét xung quanh."
                    )
                    return
                h, w = frame.shape[:2]
                cx, cy = w / 2.0, h / 2.0
                gaze_box = [cx - 20, cy - 20, cx + 20, cy + 20]
                distance = self._calculate_distance(
                    self._get_box_center(gaze_box), self._get_box_center(target_box)
                )
                guidance = self._generate_rule_based_guidance(
                    gaze_box, target_box, target_vi, distance, frame.shape
                )
                reached, *_ = self._is_hand_at_object(gaze_box, target_box, frame.shape)
                if reached:
                    self._update_instruction(
                        f"{target_vi.capitalize()} đã ở giữa khung hình. Hãy xác nhận nếu bạn đã lấy được."
                    )
                    self.guidance_stage = "AWAITING_FEEDBACK"
                else:
                    self._update_instruction(guidance)
                return

            if not detected_hands:
                self._update_instruction("Tôi không thấy tay bạn. Hãy đưa tay vào khung hình.")
            else:
                object_still_visible = any(
                    target in detected_objects for target in self.target_objects
                )

                target_center = self._get_box_center(target_box)
                closest_hand = min(
                    detected_hands,
                    key=lambda h: np.linalg.norm(
                        np.array(target_center) - np.array(self._get_box_center(h["box"]))
                    ),
                )

                reached, distance, iou, overlap_ratio = self._is_hand_at_object(
                    closest_hand["box"], target_box, frame.shape
                )

                if reached:
                    self.guidance_stage = self.next_stage_after_guiding
                elif not object_still_visible and self.object_last_seen_time is not None:
                    time_since_disappeared = time.time() - self.object_last_seen_time
                    hand_center = self._get_box_center(closest_hand["box"])
                    last_object_center = self._get_box_center(target_box)
                    dist_to_last_location = self._calculate_distance(
                        hand_center, last_object_center
                    )

                    if time_since_disappeared > 1.0 and dist_to_last_location < self.DISTANCE_THRESHOLD_PIXELS * 1.5:
                        # Hand likely occluded the object right on top of it
                        self.guidance_stage = self.next_stage_after_guiding
                        self.object_disappeared_notified = False
                    elif time_since_disappeared > self.OBJECT_LOST_GRACE_SEC:
                        # Genuinely lost for > 2.5 seconds (not a 1-2 frame flicker)
                        if not self.object_disappeared_notified:
                            self._update_instruction(
                                f"Tôi không còn thấy {target_vi}. Nếu bạn đã cầm được thì tuyệt vời, "
                                "nếu chưa hãy quét lại khu vực xung quanh."
                            )
                            self.object_disappeared_notified = True
                    else:
                        # Brief flicker (< 2.5s): keep guiding smoothly using last known location!
                        guidance = self._generate_rule_based_guidance(
                            closest_hand["box"], target_box, target_vi, distance, frame.shape
                        )
                        self._update_instruction(guidance)
                else:
                    if object_still_visible:
                        self.object_last_seen_time = time.time()
                        self.object_disappeared_notified = False

                        for target in self.target_objects:
                            if target in detected_objects:
                                self.found_object_location = detected_objects[target]
                                target_box = detected_objects[target]
                                break

                    guidance = self._generate_rule_based_guidance(
                        closest_hand["box"], target_box, target_vi, distance, frame.shape
                    )
                    self._update_instruction(guidance)

    def _update_instruction(self, new_instruction: str):
        """Update current instruction"""
        self.last_guidance_time = time.time()
        if self.current_instruction != new_instruction:
            self.current_instruction = new_instruction
            if not self.instruction_history or self.instruction_history[0] != new_instruction:
                self.instruction_history.insert(0, new_instruction)
                self.instruction_history = self.instruction_history[:20]

    def _describe_location_detailed(self, box: List[float], frame_shape: Tuple) -> str:
        """Describe object location in Vietnamese (corrected for camera orientation)"""
        h, w = frame_shape[:2]
        center_x, center_y = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2

        if self.camera_facing_towards_user:
            h_pos = (
                "bên phải bạn"
                if center_x < w / 3
                else "bên trái bạn"
                if center_x > 2 * w / 3
                else "ngay trước mặt bạn"
            )
        else:
            h_pos = (
                "bên trái bạn"
                if center_x < w / 3
                else "bên phải bạn"
                if center_x > 2 * w / 3
                else "ngay trước mặt bạn"
            )

        v_pos = (
            "ở phía trên"
            if center_y < h / 3
            else "ở phía dưới"
            if center_y > 2 * h / 3
            else "ngang tầm ngực"
        )

        if self.ablation.no_depth_heuristic:
            return f"{h_pos}, {v_pos}"

        relative_area = ((box[2] - box[0]) * (box[3] - box[1])) / (w * h)
        if self.camera_facing_towards_user:
            dist = (
                "hơi xa người bạn"
                if relative_area > 0.1
                else "trong tầm với"
                if relative_area > 0.03
                else "khá gần người bạn"
            )
        else:
            dist = (
                "rất gần bạn"
                if relative_area > 0.1
                else "trong tầm với"
                if relative_area > 0.03
                else "hơi xa bạn"
            )

        return f"{h_pos}, {v_pos}, {dist}"

    def _get_distance_description(self, distance_pixels: float, frame_width: int) -> str:
        """Convert pixel distance to Vietnamese descriptive terms"""
        relative_distance = distance_pixels / frame_width
        if relative_distance < 0.05:
            return "rất gần, sắp chạm tới"
        elif relative_distance < 0.1:
            return "rất gần"
        elif relative_distance < 0.15:
            return "khá gần"
        elif relative_distance < 0.25:
            return "ở gần đó"
        else:
            return "còn cách một đoạn"

    def _generate_rule_based_guidance(
        self,
        hand_box: List[float],
        object_box: List[float],
        target_name: str,
        distance: float,
        frame_shape: Tuple,
    ) -> str:
        """Generate fast rule-based directional guidance in Vietnamese"""
        h, w = frame_shape[:2]

        hand_center = self._get_box_center(hand_box)
        object_center = self._get_box_center(object_box)

        dx = object_center[0] - hand_center[0]
        dy = object_center[1] - hand_center[1]

        hand_area = (hand_box[2] - hand_box[0]) * (hand_box[3] - hand_box[1])
        object_area = (object_box[2] - object_box[0]) * (object_box[3] - object_box[1])

        frame_area = w * h
        hand_relative_size = hand_area / frame_area
        object_relative_size = object_area / frame_area
        depth_ratio = (
            object_relative_size / hand_relative_size if hand_relative_size > 0 else 1.0
        )

        directions: List[str] = []

        if not self.ablation.no_depth_heuristic:
            if self.camera_facing_towards_user:
                if depth_ratio < 0.4:
                    directions.append("kéo tay lại gần người")
                elif depth_ratio > 2.5:
                    directions.append("vươn tay ra xa hơn")
            else:
                if depth_ratio < 0.4:
                    directions.append("vươn tay ra phía trước")
                elif depth_ratio > 2.5:
                    directions.append("kéo tay lại gần người")

        if abs(dx) > w * 0.05:
            if self.camera_facing_towards_user:
                directions.append("sang trái" if dx > 0 else "sang phải")
            else:
                directions.append("sang phải" if dx > 0 else "sang trái")

        if abs(dy) > h * 0.05:
            directions.append("xuống dưới" if dy > 0 else "lên trên")

        distance_desc = self._get_distance_description(distance, w)

        if not directions:
            return f"Tay bạn đang {distance_desc} {target_name}. Hãy giữ hướng này và tiến tới."
        elif len(directions) == 1:
            return f"Di chuyển tay {directions[0]}. {target_name.capitalize()} đang {distance_desc}."
        else:
            direction_str = ", ".join(directions[:-1]) + " và " + directions[-1]
            return f"Di chuyển tay {direction_str}. {target_name.capitalize()} đang {distance_desc}."

    def _get_box_center(self, box: List[float]) -> List[float]:
        return [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2]

    def _calculate_distance(self, point1: List[float], point2: List[float]) -> float:
        return float(np.sqrt((point1[0] - point2[0]) ** 2 + (point1[1] - point2[1]) ** 2))

    def _calculate_iou(self, boxA: List[float], boxB: List[float]) -> float:
        xA, yA = max(boxA[0], boxB[0]), max(boxA[1], boxB[1])
        xB, yB = min(boxA[2], boxB[2]), min(boxA[3], boxB[3])
        interArea = max(0, xB - xA) * max(0, yB - yA)
        boxAArea = (boxA[2] - boxA[0]) * (boxA[3] - boxA[1])
        boxBArea = (boxB[2] - boxB[0]) * (boxB[3] - boxB[1])
        denominator = float(boxAArea + boxBArea - interArea)
        return interArea / denominator if denominator != 0 else 0

    def _calculate_box_overlap_area(self, hand_box: List[float], object_box: List[float]) -> float:
        xA = max(hand_box[0], object_box[0])
        yA = max(hand_box[1], object_box[1])
        xB = min(hand_box[2], object_box[2])
        yB = min(hand_box[3], object_box[3])
        if xB < xA or yB < yA:
            return 0
        return (xB - xA) * (yB - yA)

    def _is_hand_at_object(
        self, hand_box: List[float], object_box: List[float], frame_shape: Tuple
    ) -> Tuple[bool, float, float, float]:
        hand_center = self._get_box_center(hand_box)
        object_center = self._get_box_center(object_box)

        distance = self._calculate_distance(hand_center, object_center)
        iou = self._calculate_iou(hand_box, object_box)
        overlap_area = self._calculate_box_overlap_area(hand_box, object_box)
        object_area = (object_box[2] - object_box[0]) * (object_box[3] - object_box[1])
        overlap_ratio = overlap_area / object_area if object_area > 0 else 0

        hand_area = (hand_box[2] - hand_box[0]) * (hand_box[3] - hand_box[1])
        depth_ratio = (object_area / hand_area) if hand_area > 0 else 0

        strictness = getattr(self, "DEPTH_STRICTNESS_MULTIPLIER", 1.0)
        min_depth_ratio = 0.3 / strictness
        max_depth_ratio = 3.0 * strictness
        depth_similar = min_depth_ratio <= depth_ratio <= max_depth_ratio

        proximity_2d = (
            distance < self.DISTANCE_THRESHOLD_PIXELS
            or iou > self.OCCLUSION_IOU_THRESHOLD
            or overlap_ratio > 0.4
        )

        if self.ablation.no_depth_heuristic:
            return proximity_2d, distance, iou, overlap_ratio

        reached = proximity_2d and depth_similar
        return reached, distance, iou, overlap_ratio

    async def handle_feedback(
        self, confirmed: bool, feedback_text: Optional[str] = None
    ) -> Dict[str, Any]:
        """Handle user feedback in Vietnamese"""
        if confirmed:
            self.failed_attempts = 0
            self.last_failed_reason = None
            self._update_instruction("Tuyệt vời, bạn đã tìm thấy đồ vật. Hoàn thành nhiệm vụ!")
            self.guidance_stage = "DONE"
            self.task_done_displayed = True
            return {
                "status": "success",
                "message": "Tuyệt vời, bạn đã tìm thấy đồ vật. Hoàn thành nhiệm vụ!",
                "next_stage": "DONE",
            }
        else:
            self.failed_attempts += 1
            self.found_object_location = None
            target_vi = self.display_target_name or "đồ vật"

            if self.failed_attempts == 1:
                instruction = (
                    f"Để tôi thử lại nhé. Có thể tay bạn bị lệch độ sâu so với {target_vi}. "
                    "Lần này tôi sẽ hướng dẫn kỹ hơn."
                )
                self.last_failed_reason = "depth"
                self.DEPTH_STRICTNESS_MULTIPLIER = 0.7
            elif self.failed_attempts == 2:
                instruction = (
                    f"Tôi sẽ quét lại cẩn thận hơn, có thể vật vừa rồi không phải {target_vi}. "
                    f"Hãy đảm bảo {target_vi} nằm rõ trong khung hình camera."
                )
                self.last_failed_reason = "misclassification"
                self.CONFIDENCE_THRESHOLD = min(0.7, self.CONFIDENCE_THRESHOLD + 0.1)
            else:
                instruction = (
                    f"Đang gặp khó khăn khi tìm {target_vi}. "
                    "Hãy xoay nhẹ camera hoặc đặt vật vào vị trí sáng và dễ thấy hơn, tôi đang quét lại."
                )
                self.last_failed_reason = "unknown"
                self.CONFIDENCE_THRESHOLD = self.DEFAULT_CONFIDENCE_THRESHOLD
                if hasattr(self, "DEPTH_STRICTNESS_MULTIPLIER"):
                    del self.DEPTH_STRICTNESS_MULTIPLIER

            self._update_instruction(instruction)
            self.guidance_stage = "FINDING_OBJECT"

            return {
                "status": "success",
                "message": instruction,
                "next_stage": "FINDING_OBJECT",
                "failed_attempts": self.failed_attempts,
                "suspected_reason": self.last_failed_reason,
            }

    def set_camera_orientation(self, facing_towards_user: bool):
        self.camera_facing_towards_user = facing_towards_user
        print(
            f"✓ Camera orientation set: {'facing towards user' if facing_towards_user else 'facing away from user'}"
        )

    def get_status(self) -> Dict[str, Any]:
        return {
            "stage": self.guidance_stage,
            "current_instruction": self.current_instruction,
            "target_objects": self.target_objects,
            "instruction_history": self.instruction_history[-10:],
            "camera_facing_towards_user": self.camera_facing_towards_user,
        }

    def reset(self):
        self.guidance_stage = "IDLE"
        self.current_instruction = "Hãy bật camera và nhập đồ vật cần tìm."
        self.instruction_history = []
        self.target_objects = []
        self.display_target_name = "đồ vật"
        self.found_object_location = None
        self.last_guidance_time = 0.0
        self.task_done_displayed = False
        self.object_last_seen_time = None
        self.object_disappeared_notified = False
        self.failed_attempts = 0
        self.last_failed_reason = None
        self.CONFIDENCE_THRESHOLD = self.DEFAULT_CONFIDENCE_THRESHOLD
        if hasattr(self, "DEPTH_STRICTNESS_MULTIPLIER"):
            del self.DEPTH_STRICTNESS_MULTIPLIER
