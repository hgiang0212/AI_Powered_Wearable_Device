"""
Parametric 2-Piece 3D STL Generator — AIris V2.1 (Exact Match to NX Blueprint).

Generates 3 ready-to-view / ready-to-print binary STL files in `hardware/`:
  1. `airis_v2_housing.stl`           — Main Front Housing (61.3 x 33.3 x 17.5 mm)
                                         + Outer Stepped Rebate (1.8 x 1.0 mm)
                                         + Centered OV2640 cutout (8.8 x 8.8 mm) & collar
                                         + 4 corner 2.0 mm (0.2 cm) PCB standoffs
                                         + Right Dual USB-C cutout (21 x 8 mm)
                                         + Left Antenna slot (18 x 4 mm)
                                         + E13 Bridge U-Clip (12.4 mm wide, 2.2 x 1.7 mm slot, M2 hole)
  2. `airis_v2_back_lid.stl`          — Outer Cap-Over Ventilated Back Lid (1.8 mm wall)
                                         + 7 vertical cooling vents
                                         + 2 internal center press-ribs (11.8 mm tall, between pin rows)
  3. `airis_v2_assembled_preview.stl` — Exploded preview of both pieces together for 3D viewer.

Usage:
  python hardware/generate_mount_stl.py
"""

from __future__ import annotations

import struct
from pathlib import Path
from typing import List, Tuple

import numpy as np

# =============================================================================
# 1. EXACT V2.1 DIMENSIONS (mm) — Matches `airis_v2_nx_blueprint.png`
# =============================================================================
OUT_L = 61.3          # Cavity 57.3 + 2 * 2.0 wall
OUT_W = 33.3          # Cavity 29.3 + 2 * 2.0 wall
BODY_D = 19.5         # Increased +2.0 mm (17.5 -> 19.5 mm) for extra rear PCB/pin header clearance
WALL = 2.0            # Main housing wall thickness

# Outer Stepped Rebate on rear of housing (for Outer Cap-Over Lid)
STEP_D = 1.8          # Z = 15.7 .. 17.5
STEP_T = 1.0          # Outer 1.0 mm stepped down on all 4 sides
LID_TOL = 0.35        # FDM fit clearance (+0.10 mm looser than V2.1)
LID_WALL = 1.8        # Back lid rear wall thickness (Z = 17.5 .. 19.3)

# Centered OV2640 camera opening (+2.0 mm / 0.2 cm above PCB face)
CAM_SQ = 9.4          # Loosened from 8.8 -> 9.4 mm (+0.6 mm for FDM shrinkage)
CAM_COLLAR_W = 1.4
CAM_COLLAR_D = 1.8
CAM_CX = OUT_L / 2.0  # 30.65 mm
CAM_CY = OUT_W / 2.0  # 16.65 mm
RIBBON_GAP = 2.0      # 0.2 cm gap between front wall inner face and PCB

# Side cutouts
USBC_H = 24.0         # Left wall Dual USB-C opening (24.0 x 6.5 mm)
USBC_Z0 = 2.0         # Flush with inner front wall (Z = 2.0 mm)
USBC_Z1 = 8.5         # Lowered top edge by -3.0 mm (11.5 -> 8.5 mm => 6.5 mm along Z)
ANT_H = 18.0          # Left wall antenna vent height
ANT_Z0 = 5.0
ANT_Z1 = 9.0          # 4.0 mm deep cutout

# E13 Nose Bridge U-Clip (13.0 wide x 2.0 tall x 1.5 thick) — V2.2 FDM-relaxed fit
BRIDGE_W = 12.4
BRIDGE_HEIGHT = 2.0   # Exact E13 bridge height (2.0 mm)
BRIDGE_SLOT_H = 2.2   # Slot depth stays 5.2 mm (2.2 + 3.0 leg), neck lengthened by +2.0 mm!
BRIDGE_SLOT_D = 2.2   # Loosened from 1.7 -> 2.2 mm (+0.5 mm wider gap for 1.5 mm bridge after FDM shrinkage)
CLIP_WALL = 2.2
CLIP_NECK_H = 2.8 + BRIDGE_HEIGHT  # 4.8 mm solid neck (+2.0 mm = exact E13 bridge height)
CLIP_Z_MID = 7.0      # Centered under front/PCB mass


# =============================================================================
# 2. MANIFOLD BOX MESH BUILDER
# =============================================================================
class MeshBuilder:
    def __init__(self) -> None:
        self.triangles: List[np.ndarray] = []

    def add_box(
        self,
        x0: float, x1: float,
        y0: float, y1: float,
        z0: float, z1: float,
    ) -> None:
        if x1 <= x0 + 1e-6 or y1 <= y0 + 1e-6 or z1 <= z0 + 1e-6:
            return
        v = np.array([
            [x0, y0, z0],
            [x1, y0, z0],
            [x1, y1, z0],
            [x0, y1, z0],
            [x0, y0, z1],
            [x1, y0, z1],
            [x1, y1, z1],
            [x0, y1, z1],
        ], dtype=np.float64)

        faces = [
            (0, 2, 1), (0, 3, 2),
            (4, 5, 6), (4, 6, 7),
            (0, 1, 5), (0, 5, 4),
            (3, 7, 6), (3, 6, 2),
            (0, 4, 7), (0, 7, 3),
            (1, 2, 6), (1, 6, 5),
        ]
        for a, b, c in faces:
            self.triangles.append(np.array([v[a], v[b], v[c]], dtype=np.float64))

    def copy(self) -> "MeshBuilder":
        m = MeshBuilder()
        m.triangles = [t.copy() for t in self.triangles]
        return m

    def translate(self, dx: float, dy: float, dz: float) -> None:
        off = np.array([dx, dy, dz], dtype=np.float64)
        for t in self.triangles:
            t += off

    def extend(self, other: "MeshBuilder") -> None:
        self.triangles.extend([t.copy() for t in other.triangles])

    def bounds(self) -> Tuple[np.ndarray, np.ndarray]:
        pts = np.vstack(self.triangles)
        return pts.min(axis=0), pts.max(axis=0)

    def volume_cm3(self) -> float:
        vol = 0.0
        for t in self.triangles:
            vol += np.dot(t[0], np.cross(t[1], t[2])) / 6.0
        return abs(vol) / 1000.0

    def write_binary_stl(self, path: Path, header_text: str) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        header = header_text.encode("ascii", errors="ignore")[:80].ljust(80, b"\x00")
        with open(path, "wb") as f:
            f.write(header)
            f.write(struct.pack("<I", len(self.triangles)))
            for t in self.triangles:
                n = np.cross(t[1] - t[0], t[2] - t[0])
                norm = np.linalg.norm(n)
                n = (n / norm) if norm > 1e-12 else np.zeros(3)
                f.write(struct.pack(
                    "<12fH",
                    float(n[0]), float(n[1]), float(n[2]),
                    float(t[0, 0]), float(t[0, 1]), float(t[0, 2]),
                    float(t[1, 0]), float(t[1, 1]), float(t[1, 2]),
                    float(t[2, 0]), float(t[2, 1]), float(t[2, 2]),
                    0,
                ))


def _add_wall_with_hole_yz(
    m: MeshBuilder,
    x0: float, x1: float,
    y0: float, y1: float,
    z0: float, z1: float,
    hy0: float, hy1: float,
    hz0: float, hz1: float,
) -> None:
    """Build a wall spanning [y0..y1, z0..z1] with a rectangular cutout [hy0..hy1, hz0..hz1]."""
    m.add_box(x0, x1, y0, hy0, z0, z1)
    m.add_box(x0, x1, hy1, y1, z0, z1)
    m.add_box(x0, x1, hy0, hy1, z0, hz0)
    m.add_box(x0, x1, hy0, hy1, hz1, z1)


# =============================================================================
# 3. PIECE 1: MAIN HOUSING + OUTER STEPPED REBATE + E13 BRIDGE CLIP
# =============================================================================
def build_v2_housing() -> MeshBuilder:
    m = MeshBuilder()

    # --- A. Front Face (Z = 0 .. WALL) with centered 8.8x8.8 mm OV2640 cutout ---
    hx0, hx1 = CAM_CX - CAM_SQ / 2.0, CAM_CX + CAM_SQ / 2.0
    hy0, hy1 = CAM_CY - CAM_SQ / 2.0, CAM_CY + CAM_SQ / 2.0
    m.add_box(0.0, hx0, 0.0, OUT_W, 0.0, WALL)
    m.add_box(hx1, OUT_L, 0.0, OUT_W, 0.0, WALL)
    m.add_box(hx0, hx1, 0.0, hy0, 0.0, WALL)
    m.add_box(hx0, hx1, hy1, OUT_W, 0.0, WALL)

    # Inner square camera collar (flipped: OPEN on LEFT for 21mm ribbon cable after USB-C/Antenna swap)
    cz0, cz1 = WALL, WALL + CAM_COLLAR_D
    m.add_box(hx1, hx1 + CAM_COLLAR_W, hy0 - CAM_COLLAR_W, hy1 + CAM_COLLAR_W, cz0, cz1)
    m.add_box(hx0 - CAM_COLLAR_W, hx1, hy0 - CAM_COLLAR_W, hy0, cz0, cz1)
    m.add_box(hx0 - CAM_COLLAR_W, hx1, hy1, hy1 + CAM_COLLAR_W, cz0, cz1)

    # --- B. 4 Corner Front PCB Standoffs (2.0 mm / 0.2 cm high) ---
    sz0, sz1 = WALL, WALL + RIBBON_GAP
    m.add_box(WALL, WALL + 5.5, WALL, WALL + 3.5, sz0, sz1)
    m.add_box(WALL, WALL + 5.5, OUT_W - WALL - 3.5, OUT_W - WALL, sz0, sz1)
    m.add_box(OUT_L - WALL - 5.5, OUT_L - WALL, WALL, WALL + 3.5, sz0, sz1)
    m.add_box(OUT_L - WALL - 5.5, OUT_L - WALL, OUT_W - WALL - 3.5, OUT_W - WALL, sz0, sz1)

    # --- C. Side Walls (Main section Z = WALL .. BODY_D - STEP_D = 15.7 mm) ---
    z_step = BODY_D - STEP_D
    # Bottom & Top full-thickness walls
    m.add_box(0.0, OUT_L, 0.0, WALL, WALL, z_step)
    m.add_box(0.0, OUT_L, OUT_W - WALL, OUT_W, WALL, z_step)

    # Left wall with 21x8 mm Dual USB-C cutout (swapped from Right)
    usb_y0, usb_y1 = CAM_CY - USBC_H / 2.0, CAM_CY + USBC_H / 2.0
    _add_wall_with_hole_yz(m, 0.0, WALL, WALL, OUT_W - WALL, WALL, z_step, usb_y0, usb_y1, USBC_Z0, USBC_Z1)

    # Right wall with 18x4 mm Antenna slot (swapped from Left)
    ant_y0, ant_y1 = CAM_CY - ANT_H / 2.0, CAM_CY + ANT_H / 2.0
    _add_wall_with_hole_yz(m, OUT_L - WALL, OUT_L, WALL, OUT_W - WALL, WALL, z_step, ant_y0, ant_y1, ANT_Z0, ANT_Z1)

    # --- D. Rear Outer Stepped Rebate (Z = 15.7 .. 17.5 mm, inset by STEP_T = 1.0 mm) ---
    # Inner cavity remains 100% flush at [WALL .. OUT-WALL] -> ZERO clash with pin headers!
    m.add_box(STEP_T, OUT_L - STEP_T, STEP_T, WALL, z_step, BODY_D)
    m.add_box(STEP_T, OUT_L - STEP_T, OUT_W - WALL, OUT_W - STEP_T, z_step, BODY_D)
    m.add_box(STEP_T, WALL, WALL, OUT_W - WALL, z_step, BODY_D)
    m.add_box(OUT_L - WALL, OUT_L - STEP_T, WALL, OUT_W - WALL, z_step, BODY_D)

    # --- E. E13 Nose Bridge U-Clip underneath (12.4 mm wide, 2.2 x 1.7 mm slot + M2 screw hole) ---
    bx0, bx1 = CAM_CX - BRIDGE_W / 2.0, CAM_CX + BRIDGE_W / 2.0
    slot_z0 = CLIP_Z_MID - BRIDGE_SLOT_D / 2.0
    slot_z1 = CLIP_Z_MID + BRIDGE_SLOT_D / 2.0
    clip_z0 = slot_z0 - CLIP_WALL
    clip_z1 = slot_z1 + CLIP_WALL

    # Neck connecting housing bottom to top of bridge slot
    m.add_box(bx0, bx1, -CLIP_NECK_H, 0.0, clip_z0, clip_z1)

    # Front leg (solid) — slot depth remains exactly 5.2 mm (y = -10.0 .. -4.8)
    leg_y1 = -CLIP_NECK_H
    leg_y0 = -CLIP_NECK_H - BRIDGE_SLOT_H - 3.0  # -10.0 mm (5.2 mm slot depth)
    m.add_box(bx0, bx1, leg_y0, leg_y1, clip_z0, slot_z0)

    # Rear leg with centered 2.2x2.2 mm M2 clamp screw pilot hole at bridge height (y = -7.3 .. -5.1)
    scr_x0, scr_x1 = CAM_CX - 1.1, CAM_CX + 1.1
    scr_y1 = -CLIP_NECK_H - 0.3
    scr_y0 = scr_y1 - 2.2
    m.add_box(bx0, scr_x0, leg_y0, leg_y1, slot_z1, clip_z1)
    m.add_box(scr_x1, bx1, leg_y0, leg_y1, slot_z1, clip_z1)
    m.add_box(scr_x0, scr_x1, leg_y0, scr_y0, slot_z1, clip_z1)
    m.add_box(scr_x0, scr_x1, scr_y1, leg_y1, slot_z1, clip_z1)

    return m


# =============================================================================
# 4. PIECE 2: OUTER CAP-OVER VENTILATED BACK LID + 2 CENTER PRESS-RIBS
# =============================================================================
def build_v2_back_lid() -> MeshBuilder:
    m = MeshBuilder()
    z_step = BODY_D - STEP_D     # 15.7 mm
    z_rim0 = z_step + 0.15       # 15.85 mm (tiny axial clearance)
    z_lid_in = BODY_D            # 17.5 mm
    z_lid_out = BODY_D + LID_WALL  # 19.3 mm

    # --- A. Outer Cap-Over Rim (wraps around housing's 1.0 mm outer rebate with 0.25 mm tolerance) ---
    # Housing rebate outer face is at 1.0 mm; lid inner face at 0.75 mm -> 0.75 mm thick outer rim
    # Make rim 1.15 mm thick outward (so lid outer edge is slightly proud +0.4 mm, super sturdy!)
    rim_out = -0.4
    rim_in = STEP_T - LID_TOL  # 0.75 mm
    m.add_box(rim_out, OUT_L - rim_out, rim_out, rim_in, z_rim0, z_lid_in)
    m.add_box(rim_out, OUT_L - rim_out, OUT_W - rim_in, OUT_W - rim_out, z_rim0, z_lid_in)
    m.add_box(rim_out, rim_in, rim_in, OUT_W - rim_in, z_rim0, z_lid_in)
    m.add_box(OUT_L - rim_in, OUT_L - rim_out, rim_in, OUT_W - rim_in, z_rim0, z_lid_in)

    # --- B. Rear Wall (Z = 17.5 .. 19.3 mm) with 7 Vertical Cooling Vents ---
    vent_y0, vent_y1 = 7.5, OUT_W - 7.5
    m.add_box(rim_out, OUT_L - rim_out, rim_out, vent_y0, z_lid_in, z_lid_out)
    m.add_box(rim_out, OUT_L - rim_out, vent_y1, OUT_W - rim_out, z_lid_in, z_lid_out)

    vent_xs = [10.5 + i * 6.7 for i in range(7)]
    cursor = rim_out
    for vx in vent_xs:
        m.add_box(cursor, vx - 1.0, vent_y0, vent_y1, z_lid_in, z_lid_out)
        cursor = vx + 1.0
    m.add_box(cursor, OUT_L - rim_out, vent_y0, vent_y1, z_lid_in, z_lid_out)

    # --- C. Twin Internal Center Press-Ribs (restored to 8.0 mm tall: Z = 9.5 .. 17.5 mm) ---
    # Centered strictly on solid bars between vents (bars: 18.2..22.9 and 38.3..43.0) -> zero vent overhang!
    rib_z0 = z_lid_in - 8.0  # 9.5 mm
    m.add_box(19.05, 22.05, 11.5, 21.8, rib_z0, z_lid_in)
    m.add_box(39.15, 42.15, 11.5, 21.8, rib_z0, z_lid_in)

    return m


def _normalize_origin(m: MeshBuilder) -> MeshBuilder:
    out = m.copy()
    bmin, _ = out.bounds()
    out.translate(-float(bmin[0]), -float(bmin[1]), -float(bmin[2]))
    return out


def main() -> None:
    out_dir = Path(__file__).resolve().parent

    housing = build_v2_housing()
    lid = build_v2_back_lid()

    # 1. Piece 1 (Housing)
    h_out = _normalize_origin(housing)
    p1 = out_dir / "airis_v2_housing.stl"
    h_out.write_binary_stl(p1, "AIris V2.1 Piece 1 - Front Housing + E13 Bridge Clip")
    hsz = h_out.bounds()[1] - h_out.bounds()[0]
    hvol = h_out.volume_cm3()
    print(f"[1] {p1.name:32s} | {hsz[0]:.1f}x{hsz[1]:.1f}x{hsz[2]:.1f} mm | ~{hvol*1.24*0.7:.1f}g")

    # 2. Piece 2 (Back Lid)
    l_out = _normalize_origin(lid)
    p2 = out_dir / "airis_v2_back_lid.stl"
    l_out.write_binary_stl(p2, "AIris V2.1 Piece 2 - Outer Cap-Over Ventilated Back Lid")
    lsz = l_out.bounds()[1] - l_out.bounds()[0]
    lvol = l_out.volume_cm3()
    print(f"[2] {p2.name:32s} | {lsz[0]:.1f}x{lsz[1]:.1f}x{lsz[2]:.1f} mm | ~{lvol*1.24*0.7:.1f}g")

    # 3. Exploded Assembly Preview (for 1-file inspection in 3dviewer.net)
    preview = housing.copy()
    lid_exp = lid.copy()
    lid_exp.translate(0.0, 0.0, 10.0)  # Pull lid 10 mm back so user sees how it caps on!
    preview.extend(lid_exp)
    preview = _normalize_origin(preview)
    p3 = out_dir / "airis_v2_assembled_preview.stl"
    preview.write_binary_stl(p3, "AIris V2.1 Exploded Assembly Preview (Housing + Back Lid)")
    print(f"[3] {p3.name:32s} | Exploded 3D preview (both pieces)")
    print(f"Total estimated PLA/PETG weight  : ~{(hvol + lvol)*1.24*0.7:.1f}g")


if __name__ == "__main__":
    main()
