"""
Camera Service - Handles camera operations (Laptop Webcam default, ESP32-CAM optional)
"""

import cv2
import asyncio
import os
import time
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
        self.frame_buffer = deque(maxlen=2)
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

            stream_url = f"http://{self.ip_address}:80/stream"
            print(f"Connecting to ESP32 stream: {stream_url}")

            try:
                self.vid_cap = await loop.run_in_executor(None, cv2.VideoCapture, stream_url)

                if self.vid_cap.isOpened():
                    self.vid_cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
                    await asyncio.sleep(0.5)

                    ret, test_frame = await loop.run_in_executor(None, self.vid_cap.read)
                    if ret and test_frame is not None:
                        self.is_running_flag = True
                        self.frame_buffer.clear()
                        self.last_frame = test_frame
                        self.last_timestamp = time.time()
                        self.last_error = ""
                        print("Successfully connected to ESP32 stream")
                        asyncio.create_task(self._esp32_frame_reader())
                        return True
                    else:
                        self.last_error = f"Đã kết nối {stream_url} nhưng không đọc được khung hình từ ESP32-CAM."
                        print("Connected to stream but failed to read frame")
                        self.vid_cap.release()
                        self.vid_cap = None
                else:
                    self.last_error = f"Không kết nối được luồng ESP32-CAM tại {stream_url}. Hãy kiểm tra WiFi/IP hoặc chuyển về Webcam Laptop."
                    print("Failed to open ESP32 stream")
            except Exception as e:
                self.last_error = f"Lỗi kết nối ESP32-CAM ({stream_url}): {e}"
                print(f"Error connecting to ESP32: {e}")
                if self.vid_cap:
                    self.vid_cap.release()
                    self.vid_cap = None

            return False

        else:
            # Laptop webcam mode
            cap = await loop.run_in_executor(None, self._open_webcam_sync)
            if cap is not None:
                self.vid_cap = cap
                self.is_running_flag = True
                self._cached_webcam_available = True
                return True
            self._cached_webcam_available = False
            return False

    async def stop(self):
        """Stop the camera"""
        async with self._read_lock:
            self.is_running_flag = False
            if self.vid_cap is not None:
                self.vid_cap.release()
                self.vid_cap = None
            self.last_frame = None
            self.frame_buffer.clear()

    async def _esp32_frame_reader(self):
        """Background task to continuously read frames from ESP32 stream"""
        while self.is_running() and self.source_type == "esp32" and self.vid_cap is not None:
            try:
                async with self._read_lock:
                    if not self.is_running() or self.vid_cap is None:
                        break
                    ret, frame = await asyncio.get_event_loop().run_in_executor(
                        None, self.vid_cap.read
                    )
                if ret and frame is not None:
                    now = time.time()
                    self.frame_buffer.append((frame, now))
                    self.last_frame = frame
                    self.last_timestamp = now
                await asyncio.sleep(0.01)
            except Exception as e:
                print(f"Error reading ESP32 frame: {e}")
                await asyncio.sleep(0.1)

    async def get_frame(self) -> Optional[object]:
        """Get the latest frame from camera"""
        if not self.is_running():
            return None

        if self.source_type == "esp32":
            if self.frame_buffer:
                frame, timestamp = self.frame_buffer[-1]
                self.last_frame = frame
                self.last_timestamp = timestamp
                return frame
            async with self._read_lock:
                if self.vid_cap and self.is_running():
                    ret, frame = await asyncio.get_event_loop().run_in_executor(
                        None, self.vid_cap.read
                    )
                    if ret and frame is not None:
                        self.last_frame = frame
                        self.last_timestamp = time.time()
                        return frame
            return self.last_frame

        # Webcam mode: serialize read() calls to prevent Windows OpenCV race conditions
        async with self._read_lock:
            if not self.is_running() or self.vid_cap is None:
                return None
            ret, frame = await asyncio.get_event_loop().run_in_executor(
                None, self.vid_cap.read
            )
            if ret and frame is not None:
                self.last_frame = frame
                self.last_timestamp = time.time()
                return frame
            return self.last_frame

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
