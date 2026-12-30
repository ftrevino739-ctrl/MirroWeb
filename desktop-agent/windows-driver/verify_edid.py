#!/usr/bin/env python3
"""Validate the MirroWeb IddCx monitor EDID embedded in Driver.cpp."""

from pathlib import Path
import re
import sys

source = Path(__file__).with_name("Driver.cpp").read_text(encoding="utf-8-sig")
anchor = "static const struct IndirectSampleMonitor s_SampleMonitors"
if anchor not in source:
    raise SystemExit("FAIL: monitor descriptor array is missing")

start = source.index("0x00,0xFF,0xFF,0xFF", source.index(anchor))
end = source.index("\n        },", start)
edid = [int(value, 16) for value in re.findall(r"0x([0-9A-Fa-f]{2})", source[start:end])]

if len(edid) != 128:
    raise SystemExit(f"FAIL: expected 128 EDID bytes, found {len(edid)}")
if sum(edid) % 256:
    raise SystemExit("FAIL: EDID checksum is invalid")

encoded_vendor = (edid[8] << 8) | edid[9]
vendor = "".join(chr(((encoded_vendor >> shift) & 0x1F) + 64) for shift in (10, 5, 0))
if vendor != "MRW":
    raise SystemExit(f"FAIL: expected MRW EDID manufacturer, found {vendor}")

monitor_name = None
for offset in range(54, 126, 18):
    if edid[offset:offset + 5] == [0x00, 0x00, 0x00, 0xFC, 0x00]:
        raw_name = edid[offset + 5:offset + 18]
        monitor_name = bytes(raw_name).split(b"\n", 1)[0].decode("ascii", errors="strict").strip()
        break
if monitor_name != "MirroWeb":
    raise SystemExit(f"FAIL: expected MirroWeb monitor name, found {monitor_name!r}")

dtd = edid[54:72]
pixel_clock_10khz = dtd[0] | (dtd[1] << 8)
h_active = dtd[2] | ((dtd[4] & 0xF0) << 4)
h_blank = dtd[3] | ((dtd[4] & 0x0F) << 8)
v_active = dtd[5] | ((dtd[7] & 0xF0) << 4)
v_blank = dtd[6] | ((dtd[7] & 0x0F) << 8)
refresh_hz = (pixel_clock_10khz * 10000) / ((h_active + h_blank) * (v_active + v_blank))
if (h_active, v_active) != (1920, 1080) or not 59.5 <= refresh_hz <= 60.5:
    raise SystemExit(f"FAIL: expected 1920x1080@60Hz, found {h_active}x{v_active}@{refresh_hz:.2f}Hz")

if "IDD_SAMPLE_MONITOR_COUNT = 1" not in source:
    raise SystemExit("FAIL: driver must expose exactly one virtual monitor")

print(f"PASS: {vendor} / {monitor_name}, 1920x1080@{refresh_hz:.2f}Hz, valid 128-byte EDID")
