"""
Camera Service - Handles camera operations (Laptop Webcam default, ESP32-CAM optional)
"""

import cv2
import asyncio
import os
import time
import threading
from collections import deque
from typing import Optional


class CameraService:
    def __init__(self):
        self.vid_cap: Optional[cv2.VideoCapture] = None
        self.is_running_flag = False
        self.last_frame = None
        self.last_timestamp: Optional[float] = None
        self.source_type = "webcam"  # Default: laptop webcam
        self.ip_address = ""
        # Default 90° clockwise (xoay phải 90°) for horizontal ESP32-S3 glass mount; override via ESP32_ROTATE_DEG (0/90/180/270)
        try:
            self.esp32_rotate_deg = int(os.getenv("ESP32_ROTATE_DEG", "90")) % 360
        except ValueError:
            self.esp32_rotate_deg = 90
        self.frame_buffer = deque(maxlen=1)
        self._frame_lock = threading.Lock()
        self._stop_event = threading.Event()
        self._reader_thread: Optional[threading.Thread] = None
        self._read_lock = asyncio.Lock()
        self._cached_webcam_available: Optional[bool] = None
        self.last_error: str = ""

    async def set_config(self, source_type: str, ip_address: str = ""):
        """Set camera configuration"""
        self.source_type = source_type
        self.ip_address = ip_address or ""
        if self.is_running():
            await self.stop()

    def _open_webcam_sync(self) -> Optional[cv2.VideoCapture]:
        """Open laptop webcam synchronously (prefers DirectShow on Windows for stability)"""
        backends = (
            [cv2.CAP_DSHOW, cv2.CAP_MSMF, cv2.CAP_ANY]
            if os.name == "nt"
            else [cv2.CAP_ANY]
        )
        for camera_index in [0, 1, 2]:
            for backend in backends:
                print(f"Trying webcam index {camera_index} (backend={backend})...")
                cap = cv2.VideoCapture(camera_index, backend)
                if not cap.isOpened():
                    cap.release()
                    continue

                cap.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG"))
                cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
                cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)
                cap.set(cv2.CAP_PROP_FPS, 30)
                cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
                # Retry a few reads while camera sensor warms up
                test_frame = None
                for _ in range(5):
                    ret, frame = cap.read()
                    if ret and frame is not None:
                        test_frame = frame
                        break
                    time.sleep(0.1)

                if test_frame is not None:
                    with self._frame_lock:
                        self.last_frame = test_frame
                        self.last_timestamp = time.time()
                    self.last_error = ""
                    print(f"Successfully connected to webcam {camera_index}")
                    return cap

                cap.release()
        self.last_error = (
            "Không mở được webcam laptop (index 0–2). "
            "Hãy kiểm tra xem webcam có đang bị ứng dụng khác (Zoom, Meet, Camera...) chiếm dụng không."
        )
        return None

    def _apply_source_transform(self, frame):
        """Rotate ESP32-CAM frame according to horizontal glass mount orientation (default 90° clockwise)"""
        if self.source_type != "esp32" or frame is None:
            return frame
        if self.esp32_rotate_deg == 90:
            return cv2.rotate(frame, cv2.ROTATE_90_CLOCKWISE)
        if self.esp32_rotate_deg == 180:
            return cv2.rotate(frame, cv2.ROTATE_180)
        if self.esp32_rotate_deg == 270:
            return cv2.rotate(frame, cv2.ROTATE_90_COUNTERCLOCKWISE)
        return frame

    def _start_reader_thread(self):
        """Start dedicated background thread to continuously drain camera buffer for lowest latency"""
        self._stop_event.clear()

        def _reader_loop():
            while not self._stop_event.is_set() and self.is_running_flag and self.vid_cap is not None:
                try:
                    ret, frame = self.vid_cap.read()
                    if ret and frame is not None:
                        frame = self._apply_source_transform(frame)
                        now = time.time()
                        with self._frame_lock:
                            self.last_frame = frame
                            self.last_timestamp = now
                            self.frame_buffer.append((frame, now))
                    else:
                        time.sleep(0.01)
                except Exception as e:
                    print(f"Error reading camera frame: {e}")
                    time.sleep(0.05)

        self._reader_thread = threading.Thread(target=_reader_loop, daemon=True)
        self._reader_thread.start()

    async def start(self) -> bool:
        """Start the camera"""
        if self.is_running():
            return True

        loop = asyncio.get_event_loop()

        if self.source_type == "esp32":
            if not self.ip_address:
                self.last_error = (
                    "Đang chọn chế độ ESP32-CAM nhưng chưa nhập địa chỉ IP. "
                    "Hãy mở Cài đặt (biểu tượng bánh răng) để chọn Webcam Laptop hoặc nhập IP ESP32-CAM."
                )
                print("ESP32 IP not set")
                return False

            # Support both port 80 (repo firmware) and port 81 (legacy firmware)
            candidate_urls = [
                f"http://{self.ip_address}:80/stream",
                f"http://{self.ip_address}:81/stream",
            ]
            last_err = ""
            for stream_url in candidate_urls:
                print(f"Connecting to ESP32 stream: {stream_url}")
                try:
                    cap = await loop.run_in_executor(None, cv2.VideoCapture, stream_url)
                    if cap.isOpened():
                        cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
                        ret, test_frame = await loop.run_in_executor(None, cap.read)
                        if ret and test_frame is not None:
                            test_frame = self._apply_source_transform(test_frame)
                            self.vid_cap = cap
                            self.is_running_flag = True
                            with self._frame_lock:
                                self.frame_buffer.clear()
                                self.last_frame = test_frame
                                self.last_timestamp = time.time()
                            self.last_error = ""
                            print(f"Successfully connected to ESP32 stream: {stream_url}")
                            self._start_reader_thread()
                            return True
                        last_err = f"Đã kết nối {stream_url} nhưng không đọc được khung hình từ ESP32-CAM."
                    else:
                        last_err = f"Không kết nối được luồng ESP32-CAM tại {stream_url}."
                    cap.release()
                except Exception as e:
                    last_err = f"Lỗi kết nối ESP32-CAM ({stream_url}): {e}"
                    print(last_err)

            self.last_error = last_err or "Không kết nối được ESP32-CAM (cổng 80/81). Hãy kiểm tra WiFi/IP."
            return False

        else:
            # Laptop webcam mode
            cap = await loop.run_in_executor(None, self._open_webcam_sync)
            if cap is not None:
                self.vid_cap = cap
                self.is_running_flag = True
                self._cached_webcam_available = True
                self._start_reader_thread()
                return True
            self._cached_webcam_available = False
            return False

    async def stop(self):
        """Stop the camera"""
        async with self._read_lock:
            self.is_running_flag = False
            self._stop_event.set()
            if self._reader_thread is not None and self._reader_thread.is_alive():
                await asyncio.get_event_loop().run_in_executor(None, self._reader_thread.join, 1.5)
            self._reader_thread = None
            if self.vid_cap is not None:
                self.vid_cap.release()
                self.vid_cap = None
            with self._frame_lock:
                self.last_frame = None
                self.frame_buffer.clear()

    async def get_frame(self) -> Optional[object]:
        """Get the latest frame from camera instantly (zero blocking wait)"""
        if not self.is_running():
            return None

        with self._frame_lock:
            if self.last_frame is not None:
                return self.last_frame.copy()
        return None

    def is_running(self) -> bool:
        """Check if camera is running"""
        return self.is_running_flag and self.vid_cap is not None and self.vid_cap.isOpened()

    def is_available(self) -> bool:
        """Check if camera is available without disrupting an active webcam capture"""
        if self.is_running():
            return True

        if self.source_type == "esp32":
            return bool(self.ip_address)

        if self._cached_webcam_available is not None:
            return self._cached_webcam_available

        backend = cv2.CAP_DSHOW if os.name == "nt" else cv2.CAP_ANY
        test_cap = cv2.VideoCapture(0, backend)
        available = test_cap.isOpened()
        test_cap.release()
        self._cached_webcam_available = available
        return available

    def get_timestamp(self) -> float:
        """Get the timestamp of the last frame"""
        return self.last_timestamp or time.time()

    async def cleanup(self):
        """Cleanup resources"""
        await self.stop()
