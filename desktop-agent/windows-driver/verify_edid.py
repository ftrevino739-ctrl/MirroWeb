#!/usr/bin/env python3
"""Validate the MirroWeb IddCx monitor EDID embedded in Driver.cpp."""

from pathlib import Path
import re
import sys

source = Path(__file__).with_name("Driver.cpp").read_text(encoding="utf-8-sig")
trace_header = (Path(__file__).parent / "Trace.h").read_text(encoding="utf-8-sig")

commented_trace_guid = re.search(
    r"Tracing GUID\s*-\s*([0-9a-fA-F-]{36})",
    trace_header,
)
provider_guid = re.search(
    r"WPP_DEFINE_CONTROL_GUID[\t ]*\([\t ]*\\\r?\n[\t ]*"
    r"\w+[\t ]*,[\t ]*"
    r"\(([0-9a-fA-F]{8}),[\t ]*([0-9a-fA-F]{4}),[\t ]*"
    r"([0-9a-fA-F]{4}),[\t ]*([0-9a-fA-F]{4}),[\t ]*([0-9a-fA-F]{12})\)",
    trace_header,
)
if not commented_trace_guid or not provider_guid:
    raise SystemExit("FAIL: WPP provider GUID is missing from Trace.h")
actual_trace_guid = "-".join(provider_guid.groups()).lower()
if commented_trace_guid.group(1).lower() != actual_trace_guid:
    raise SystemExit(
        f"FAIL: WPP provider GUID comment {commented_trace_guid.group(1)} "
        f"does not match the registered GUID {actual_trace_guid}"
    )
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

expected_modes = [(1920, 1080, 60), (1600, 900, 60), (1280, 720, 60)]

def read_mode_tuples(block: str) -> list[tuple[int, int, int]]:
    return [
        tuple(map(int, values))
        for values in re.findall(r"\{\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\}", block)
    ]

default_start = source.index("s_SampleDefaultModes[]")
default_end = source.index("};", default_start)
default_modes = read_mode_tuples(source[default_start:default_end])
if default_modes != expected_modes:
    raise SystemExit(f"FAIL: no-EDID fallback modes differ from the supported EDID modes: {default_modes}")

monitor_start = source.index("s_SampleMonitors[]")
monitor_end = source.index("#pragma endregion", monitor_start)
monitor_modes = read_mode_tuples(source[monitor_start:monitor_end])
if monitor_modes != expected_modes:
    raise SystemExit(f"FAIL: EDID monitor mode list differs from the supported modes: {monitor_modes}")

query_start = source.index("NTSTATUS IddSampleMonitorQueryModes")
query_end = source.index("#pragma endregion", query_start)
query_block = source[query_start:query_end]
target_modes = [
    tuple(map(int, values))
    for values in re.findall(
        r"CreateIddCxTargetMode\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)",
        query_block,
    )
]
if target_modes != expected_modes:
    raise SystemExit(f"FAIL: IddCx target modes differ from the EDID modes: {target_modes}")

driver_dir = Path(__file__).parent
inf_source = (driver_dir / "MirroWebDisplayDriver.inf").read_text(encoding="utf-8-sig")
controller_source = (driver_dir / "MirroWebDisplayControl.cpp").read_text(encoding="utf-8-sig")
display_source = (driver_dir.parent / "src" / "display.rs").read_text(encoding="utf-8-sig")
main_source = (driver_dir.parent / "src" / "main.rs").read_text(encoding="utf-8-sig")
attestation_script = (driver_dir / "Package-MirroWebDriverAttestation.ps1").read_text(encoding="utf-8-sig")

# Keep actionable WPP diagnostics in the IddCx path. Without these events,
# monitor creation and swap-chain failures collapse into the Host's generic timeout.
driver_trace_markers = [
    "WdfDriverCreate failed with status",
    "IddCxDeviceInitConfig failed with status",
    "WdfDeviceCreate failed with status",
    "IddCxDeviceInitialize failed with status",
    "CreateEvent failed for IddCx swap-chain termination",
    "CreateThread failed for IddCx swap-chain processing",
    "IddCxAdapterInitAsync failed",
    "CreateDXGIFactory2 failed for the IddCx render device",
    "DXGI could not find render adapter LUID",
    "D3D11CreateDevice failed for the IddCx render adapter",
    "CoCreateGuid failed for connector",
    "IddCxMonitorCreate failed for connector",
    "IddCxMonitorArrival failed for connector",
    "IddCx adapter initialization failed",
    "Direct3D device initialization failed before swap-chain processing",
    "IddCxSwapChainSetDevice failed",
    "IddCxSwapChainFinishedProcessingFrame failed",
    "IddCxSwapChainReleaseAndAcquireBuffer ended the processor",
]
# The Microsoft submission CAB is a separate handoff artifact. It must
# contain the INF, driver DLL, PDB and catalog, then re-expand and compare
# hashes without signing or installing the development package.
attestation_markers = [
    'MirroWeb-Driver-Attestation.cab',
    'MirroWebDisplayDriver.inf',
    'MirroWebDisplayDriver.dll',
    'MirroWebDisplayDriver.pdb',
    '$catalogs[0].Name',
    '".Set DestinationDir=MirroWebDisplayDriver"',
    '.Set DiskDirectory1=.',
    'Join-Path $stagingPackage "MirroWebDisplayDriver.inf"',
    'Join-Path $stagingPackage "MirroWebDisplayDriver.dll"',
    'Join-Path $stagingPackage "MirroWebDisplayDriver.pdb"',
    'Push-Location $OutputDirectory',
    '& $makeCab.Source /F $ddfPath',
    '& $expand /F:* $cabPath $verificationRoot',
    'Get-FileHash -LiteralPath $sourceFile -Algorithm SHA256',
    'Get-FileHash -LiteralPath $expandedFile -Algorithm SHA256',
    'The attestation CAB changed file contents during packaging:',
]
for marker in attestation_markers:
    if marker not in attestation_script:
        raise SystemExit(f"FAIL: Microsoft attestation CAB packaging is missing its integrity check: {marker}")
if "pnputil" in attestation_script.lower() or "Set-AuthenticodeSignature" in attestation_script:
    raise SystemExit("FAIL: attestation CAB creation must not install or sign the unsigned development driver")

for marker in driver_trace_markers:
    if marker not in source:
        raise SystemExit(f"FAIL: IddCx driver is missing its diagnostic trace for: {marker}")

if "bool IsRunning();" not in (driver_dir / "Driver.h").read_text(encoding="utf-8-sig"):
    raise SystemExit("FAIL: IddCx swap-chain processor startup status is not exposed to its owner")
if "if (!NewFrameEvent)" not in source or "if (!TerminateEvent)" not in source or "if (!ProcessingThread)" not in source:
    raise SystemExit("FAIL: IddCx swap-chain processor does not validate its event and thread handles")
if "if (m_hTerminateEvent.Get())" not in source:
    raise SystemExit("FAIL: IddCx swap-chain processor destructor must tolerate failed event creation")
assign_start = source.index("void IndirectMonitorContext::AssignSwapChain")
assign_end = source.index("void IndirectMonitorContext::UnassignSwapChain", assign_start)
assign_body = source[assign_start:assign_end]
if "if (!m_ProcessingThread->IsRunning())" not in assign_body or "WdfObjectDelete(SwapChain)" not in assign_body:
    raise SystemExit("FAIL: a failed IddCx swap-chain processor startup must release its unconsumed swap chain")

if "pub fn enable_extended_topology()" not in display_source:
    raise SystemExit("FAIL: Windows Host is missing its extended-topology activation function")
if "SDC_TOPOLOGY_EXTEND" not in display_source or "SDC_APPLY" not in display_source:
    raise SystemExit("FAIL: Windows Host no longer requests and applies the extended-desktop topology")
if "pub fn prepare_mirroweb_extended_display()" not in display_source:
    raise SystemExit("FAIL: Windows Host is missing the extended-display readiness check")
if "enable_extended_topology()?" not in display_source or "verify_mirroweb_capture_ready()?" not in display_source:
    raise SystemExit("FAIL: extended-display readiness does not apply the topology and verify a real capture frame")
prepare_start = display_source.index("pub fn prepare_mirroweb_extended_display()")
prepare_end = display_source.index("\n}", prepare_start)
prepare_body = display_source[prepare_start:prepare_end]
topology_index = prepare_body.find("enable_extended_topology()?")
ready_index = prepare_body.find("verify_mirroweb_extended_display_ready()")
if not (0 <= topology_index < ready_index):
    raise SystemExit("FAIL: Host must apply Extend before checking virtual monitor readiness")

ready_start = display_source.index("pub fn verify_mirroweb_extended_display_ready()")
ready_end = display_source.index("\n}", ready_start)
ready_body = display_source[ready_start:ready_end]
bounds_index = ready_body.find("mirroweb_display_bounds()?")
capture_index = ready_body.find("verify_mirroweb_capture_ready()?")
if not (0 <= bounds_index < capture_index):
    raise SystemExit("FAIL: Host must find the active virtual monitor before validating its first DXGI frame")

if "display::prepare_mirroweb_extended_display()" not in main_source:
    raise SystemExit("FAIL: reconnect path does not require the extended-display readiness check")
if "display::enable_extended_topology()" not in main_source or "display::mirroweb_display_bounds()" not in main_source or "display::verify_mirroweb_capture_ready()" not in main_source:
    raise SystemExit("FAIL: Windows startup does not activate Extend, wait for the active MirroWeb output, and verify its first frame")
controller_start = main_source.index("fn start_virtual_display_controller()")
controller_end = main_source.index("\n}", controller_start)
controller_body = main_source[controller_start:controller_end]
startup_topology_index = controller_body.find("display::enable_extended_topology()")
startup_bounds_index = controller_body.find("display::mirroweb_display_bounds()")
startup_capture_index = controller_body.find("display::verify_mirroweb_capture_ready()")
if not (0 <= startup_topology_index < startup_bounds_index < startup_capture_index):
    raise SystemExit("FAIL: Windows startup must apply Extend, wait for the active MirroWeb monitor, then verify a DXGI frame")
if "Duration::from_secs(60)" not in controller_body or "within 60 seconds" not in controller_body:
    raise SystemExit("FAIL: Windows display startup timeout must allow a user to complete the UAC prompt")

if "if !monitor_enumerated" not in controller_body or "next_topology_attempt" not in controller_body:
    raise SystemExit("FAIL: Windows startup must retry topology until the IddCx monitor is enumerated, at a bounded interval")

inf_ids = set(re.findall(
    r"^\s*%DeviceName%=MirroWebDevice_Install,\s*([^;\s]+)",
    inf_source,
    re.MULTILINE,
))
controller_match = re.search(
    r'pszzHardwareIds\s*=\s*L"([^"]+)"',
    controller_source,
)
if not controller_match:
    raise SystemExit("FAIL: software device hardware IDs are missing from the controller")
controller_ids = controller_match.group(1).split(r"\0")[0]

# SwDeviceCreate requires administrator access. Keep elevation limited to the
# software-device controller. The elevated process can run under a different
# administrator account, so it must not open the Host's process object.
elevation_markers = [
    '#pragma comment(lib, "Advapi32.lib")',
    '#include <shellapi.h>',
    '#include <sddl.h>',
    'static int GetElevationState()',
    'GetTokenInformation(',
    'TokenElevation',
    'static std::wstring GetDisplayLifetimeMutexName(',
    'ConvertStringSecurityDescriptorToSecurityDescriptorW(',
    'L"D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;OW)"',
    'CreateMutexW(&attributes, TRUE, mutexName.c_str())',
    'SetLastError(ERROR_SUCCESS)',
    'static int RelaunchElevatedAndWait(',
    'executeInfo.lpVerb = L"runas"',
    'executeInfo.nShow = parameters.empty() ? SW_SHOWNORMAL : SW_HIDE;',
    'SEE_MASK_NOCLOSEPROCESS',
    'ShellExecuteExW(&executeInfo)',
    'GetExitCodeProcess(executeInfo.hProcess',
    'WaitForMultipleObjects(',
    'OpenMutexW(SYNCHRONIZE, FALSE, lifetimeMutexName.c_str())',
    'ReleaseMutex(lifetimeMutex)',
    'ReleaseMutex(lifetimeHandle)',
    'WAIT_ABANDONED',
    'L"--elevated-service "',
]
for marker in elevation_markers:
    if marker not in controller_source:
        raise SystemExit(f"FAIL: display controller is missing scoped UAC/lifetime handling: {marker}")
if "OpenMutexW(SYNCHRONIZE | MUTEX_MODIFY_STATE" in controller_source:
    raise SystemExit("FAIL: elevated helper must not request the reserved MUTEX_MODIFY_STATE access bit")


controller_main_start = controller_source.index("int wmain(")
controller_main = controller_source[controller_main_start:]
elevation_check_index = controller_main.find("if (elevationState == 0)")
device_create_index = controller_main.find("SwDeviceCreate(")
mutex_create_index = controller_main.find("CreateDisplayLifetimeMutex(hostProcessId)")
relaunch_index = controller_main.find("RelaunchElevatedAndWait(parameters, hostProcess)")
if not (0 <= elevation_check_index < device_create_index):
    raise SystemExit("FAIL: display controller must obtain administrator access before calling SwDeviceCreate")
if not (0 <= mutex_create_index < relaunch_index < device_create_index):
    raise SystemExit("FAIL: unelevated launcher must create its lifetime mutex before elevating the display helper")
if "OpenProcess(SYNCHRONIZE, FALSE, hostProcessId)" not in controller_main:
    raise SystemExit("FAIL: same-user launcher must monitor the Host process before UAC elevation")
launcher_result_index = controller_main.find("const int result = RelaunchElevatedAndWait(parameters, hostProcess);")
mutex_release_index = controller_main.find("ReleaseMutex(lifetimeMutex);", launcher_result_index)
host_close_index = controller_main.find("if (hostProcess) CloseHandle(hostProcess);", launcher_result_index)
result_return_index = controller_main.find("return result;", launcher_result_index)
if not (0 <= launcher_result_index < mutex_release_index < host_close_index < result_return_index):
    raise SystemExit("FAIL: unelevated display controller must relay the elevated exit status after releasing its lifetime handles")
if "ReleaseMutex(lifetimeMutex);" not in controller_main:
    raise SystemExit("FAIL: unelevated launcher must signal normal Host shutdown through the lifetime mutex")
elevated_branch_start = controller_main.index("else if (elevatedServiceMode)")
elevated_branch_end = controller_main.index("\n    }\n\n    if (lifetimeHandle)", elevated_branch_start)
elevated_branch = controller_main[elevated_branch_start:elevated_branch_end]

if "lifetimeIsMutex = true;" not in elevated_branch:
    raise SystemExit("FAIL: elevated helper must distinguish mutex ownership from the direct Host process handle")

if "OpenMutexW(SYNCHRONIZE, FALSE, lifetimeMutexName.c_str())" not in elevated_branch:
    raise SystemExit("FAIL: elevated helper must wait on the shared lifetime mutex")
if "OpenMutexW(SYNCHRONIZE | MUTEX_MODIFY_STATE" in elevated_branch:
    raise SystemExit("FAIL: elevated helper must not request the reserved MUTEX_MODIFY_STATE access bit")
if "OpenProcess(" in elevated_branch:
    raise SystemExit("FAIL: elevated helper must not open the unelevated Host process across user-account boundaries")

callback_failure_start = controller_source.index("if (waitResult != WAIT_OBJECT_0 || FAILED(state.result))")
callback_failure_end = controller_source.index("MirroWeb virtual display device created.", callback_failure_start)
callback_failure_body = controller_source[callback_failure_start:callback_failure_end]
if "if (lifetimeHandle) CloseHandle(lifetimeHandle);" not in callback_failure_body:
    raise SystemExit("FAIL: display controller must release its lifetime mutex/process handle when PnP initialization fails")
if "ReleaseMutex(lifetimeHandle)" not in controller_source:
    raise SystemExit("FAIL: elevated helper must release its lifetime mutex after observing launcher termination")


if controller_ids not in inf_ids:
    raise SystemExit(
        f"FAIL: controller hardware ID {controller_ids!r} is not declared in the INF model list: {sorted(inf_ids)}"
    )

if 'MIRROWEB_DISPLAY_NAME: &str = "MirroWeb"' not in display_source:
    raise SystemExit("FAIL: Host display matching no longer targets the MirroWeb monitor name")
if 'pEndPointFriendlyName = L"MirroWeb Virtual Display"' not in source:
    raise SystemExit("FAIL: IddCx adapter friendly name no longer identifies the MirroWeb display")

print(
    f"PASS: {vendor} / {monitor_name}, valid 128-byte EDID; "
    "EDID, fallback, and IddCx modes match; INF hardware ID matches controller; Host applies Extend and checks a captured frame"
)
