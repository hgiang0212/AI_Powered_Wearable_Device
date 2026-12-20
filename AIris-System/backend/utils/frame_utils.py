"""
Frame utility functions for drawing annotations (with full Vietnamese Unicode support)
"""

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont
import os
import textwrap


def load_font(font_path: str = None, size: int = 24) -> ImageFont.FreeTypeFont:
    """Load a TrueType font with Vietnamese Unicode glyph support"""
    candidates = []
    if os.name == "nt":
        win_fonts = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts")
        candidates.extend([
            os.path.join(win_fonts, "segoeui.ttf"),
            os.path.join(win_fonts, "arial.ttf"),
            os.path.join(win_fonts, "tahoma.ttf"),
        ])
    if font_path:
        candidates.append(font_path)

    for path in candidates:
        if path and os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except IOError:
                continue
    return ImageFont.load_default()


def draw_guidance_on_frame(frame: np.ndarray, text: str, font: ImageFont.FreeTypeFont = None) -> np.ndarray:
    """Draw wrapped guidance text on frame with semi-opaque black background"""
    if font is None:
        font = load_font()

    pil_img = Image.fromarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
    draw = ImageDraw.Draw(pil_img)

    if text:
        frame_w = frame.shape[1]
        max_chars = max(24, int((frame_w - 40) / 11))
        wrapped = "\n".join(textwrap.wrap(text, width=max_chars)) or text

        try:
            text_bbox = draw.multiline_textbbox((0, 0), wrapped, font=font, spacing=4)
            text_width = text_bbox[2] - text_bbox[0]
            text_height = text_bbox[3] - text_bbox[1]
        except AttributeError:
            text_width, text_height = draw.textsize(wrapped, font=font)

        draw.rectangle([10, 10, min(frame_w - 10, 24 + text_width), 24 + text_height], fill="black")
        draw.multiline_text((16, 15), wrapped, font=font, fill="white", spacing=4)

    return cv2.cvtColor(np.array(pil_img), cv2.COLOR_RGB2BGR)
