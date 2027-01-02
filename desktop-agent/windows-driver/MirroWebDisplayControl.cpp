#include <windows.h>
#include <shellapi.h>
#include <swdevice.h>
#include <conio.h>
#include <cstdio>
#include <cwchar>
#include <string>


#pragma comment(lib, "Shell32.lib")
#pragma comment(lib, "Advapi32.lib")

// SwDeviceCreate requires an administrator token. Keep the Host unelevated and
// elevate only this short-lived display controller when Windows needs it.
static int GetElevationState()
{
    HANDLE tokenHandle = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &tokenHandle))
    {
        return -1;
    }

    TOKEN_ELEVATION elevation{};
    DWORD returnedLength = 0;
    const BOOL queried = GetTokenInformation(
        tokenHandle,
        TokenElevation,
        &elevation,
        sizeof(elevation),
        &returnedLength);
    CloseHandle(tokenHandle);

    if (!queried || returnedLength < sizeof(elevation))
    {
        return -1;
    }

    return elevation.TokenIsElevated != 0 ? 1 : 0;
}

static int RelaunchElevatedAndWait(const std::wstring& parameters)
{
    std::wstring executablePath(32768, L'\0');
    const DWORD pathLength = GetModuleFileNameW(
        nullptr,
        executablePath.data(),
        static_cast<DWORD>(executablePath.size()));
    if (pathLength == 0 || pathLength >= executablePath.size())
    {
        fwprintf(stderr, L"Could not resolve the MirroWeb display controller path: %lu\n", GetLastError());
        return 1;
    }
    executablePath.resize(pathLength);

    SHELLEXECUTEINFOW executeInfo{};
    executeInfo.cbSize = sizeof(executeInfo);
    executeInfo.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
    executeInfo.lpVerb = L"runas";
    executeInfo.lpFile = executablePath.c_str();
    executeInfo.lpParameters = parameters.empty() ? nullptr : parameters.c_str();
    executeInfo.nShow = SW_HIDE;

    if (!ShellExecuteExW(&executeInfo))
    {
        const DWORD error = GetLastError();
        fwprintf(stderr, L"Administrator approval for the MirroWeb virtual display was not completed (Windows error %lu).\n", error);
        return error == ERROR_CANCELLED ? static_cast<int>(ERROR_CANCELLED) : 1;
    }

    const DWORD waitResult = WaitForSingleObject(executeInfo.hProcess, INFINITE);
    DWORD exitCode = 1;
    const BOOL gotExitCode = waitResult == WAIT_OBJECT_0 &&
        GetExitCodeProcess(executeInfo.hProcess, &exitCode);
    if (!gotExitCode)
    {
        fwprintf(stderr, L"Could not read the elevated display controller exit status (Windows error %lu).\n", GetLastError());
    }
    CloseHandle(executeInfo.hProcess);

    return gotExitCode ? static_cast<int>(exitCode) : 1;
}

struct CreationState {
    HANDLE eventHandle;
    HRESULT result;
};

static VOID WINAPI OnDeviceCreated(
    HSWDEVICE,
    HRESULT result,
    PVOID context,
    PCWSTR instanceId)
{
    auto* state = static_cast<CreationState*>(context);
    state->result = result;
    if (SUCCEEDED(result) && instanceId) {
        wprintf(L"MirroWeb virtual display device: %ls\n", instanceId);
    }
    SetEvent(state->eventHandle);
}

int wmain(int argc, wchar_t* argv[])
{
    const bool serviceMode = argc >= 3 && std::wcscmp(argv[1], L"--service") == 0;
    if ((!serviceMode && argc != 1) || (serviceMode && argc != 3 && argc != 4)) {
        fwprintf(stderr, L"Usage: MirroWebDisplayControl.exe [--service <host-pid> [launcher-pid]]\n");
        return 2;
    }

    DWORD hostProcessId = GetCurrentProcessId();
    DWORD launcherProcessId = 0;
    if (serviceMode) {
        wchar_t* end = nullptr;
        const unsigned long long parentPid = std::wcstoull(argv[2], &end, 10);
        if (end == argv[2] || *end != L'\0' || parentPid == 0 || parentPid > MAXDWORD) {
            fwprintf(stderr, L"Invalid Host process identifier.\n");
            return 2;
        }
        hostProcessId = static_cast<DWORD>(parentPid);

        if (argc == 4) {
            end = nullptr;
            const unsigned long long launcherPid = std::wcstoull(argv[3], &end, 10);
            if (end == argv[3] || *end != L'\0' || launcherPid == 0 ||
                launcherPid > MAXDWORD || launcherPid == GetCurrentProcessId()) {
                fwprintf(stderr, L"Invalid display controller launcher process identifier.\n");
                return 2;
            }
            launcherProcessId = static_cast<DWORD>(launcherPid);
        }
    }

    // The Host intentionally remains a normal user process. Only the controller
    // that creates/removes the PnP software device crosses the UAC boundary.
    const int elevationState = GetElevationState();
    if (elevationState < 0) {
        fwprintf(stderr, L"Could not determine whether the display controller has administrator access.\n");
        return 1;
    }
    if (elevationState == 0) {
        const std::wstring parameters = serviceMode
            ? std::wstring(L"--service ") + argv[2] + L" " +
                std::to_wstring(GetCurrentProcessId())
            : std::wstring();
        return RelaunchElevatedAndWait(parameters);
    }

    // The elevated process owns the software-device handle and waits for either
    // Host shutdown or the unelevated launcher being cancelled by a startup timeout.
    HANDLE parentProcess = nullptr;
    HANDLE launcherProcess = nullptr;
    if (serviceMode) {
        parentProcess = OpenProcess(SYNCHRONIZE, FALSE, hostProcessId);
        if (!parentProcess) {
            fwprintf(stderr, L"Could not monitor the MirroWeb Host process: %lu\n", GetLastError());
            return 1;
        }
        if (launcherProcessId != 0) {
            launcherProcess = OpenProcess(SYNCHRONIZE, FALSE, launcherProcessId);
            if (!launcherProcess) {
                fwprintf(stderr, L"Could not monitor the MirroWeb display controller launcher: %lu\n", GetLastError());
                CloseHandle(parentProcess);
                return 1;
            }
            if (WaitForSingleObject(launcherProcess, 0) == WAIT_OBJECT_0) {
                fwprintf(stderr, L"MirroWeb display startup was cancelled before the elevated controller became ready.\n");
                CloseHandle(launcherProcess);
                CloseHandle(parentProcess);
                return 1;
            }
        }
    }

    CreationState state{};
    state.eventHandle = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!state.eventHandle) {
        fwprintf(stderr, L"CreateEventW failed: %lu\n", GetLastError());
        if (launcherProcess) CloseHandle(launcherProcess);
        if (parentProcess) CloseHandle(parentProcess);
        return 1;
    }

    SW_DEVICE_CREATE_INFO createInfo{};
    createInfo.cbSize = sizeof(createInfo);
    // Software-device instance IDs must be unique within their enumerator.
    // The INF hardware IDs remain stable so Windows can match the same driver package.
    const std::wstring instanceId =
        std::wstring(L"MirroWebDisplayDriver-") + std::to_wstring(hostProcessId);
    createInfo.pszInstanceId = instanceId.c_str();
    createInfo.pszzHardwareIds = L"MirroWebDisplayDriver\0\0";
    createInfo.pszzCompatibleIds = L"MirroWebDisplayDriver\0\0";
    createInfo.pszDeviceDescription = L"MirroWeb Virtual Display";
    createInfo.CapabilityFlags =
        SWDeviceCapabilitiesRemovable |
        SWDeviceCapabilitiesSilentInstall |
        SWDeviceCapabilitiesDriverRequired;

    HSWDEVICE device = nullptr;
    const HRESULT createResult = SwDeviceCreate(
        L"MirroWebDisplayDriver",
        L"HTREE\\ROOT\\0",
        &createInfo,
        0,
        nullptr,
        OnDeviceCreated,
        &state,
        &device);

    if (FAILED(createResult)) {
        fwprintf(stderr, L"SwDeviceCreate failed: 0x%08X\n", createResult);
        CloseHandle(state.eventHandle);
        if (launcherProcess) CloseHandle(launcherProcess);
        if (parentProcess) CloseHandle(parentProcess);
        return 1;
    }

    wprintf(L"Starting MirroWeb virtual display...\n");
    const DWORD waitResult = WaitForSingleObject(state.eventHandle, 15000);
    if (waitResult != WAIT_OBJECT_0 || FAILED(state.result)) {
        fwprintf(stderr, L"Windows did not create the virtual display device (wait=%lu, result=0x%08X).\n",
            waitResult, state.result);
        SwDeviceClose(device);
        CloseHandle(state.eventHandle);
        if (launcherProcess) CloseHandle(launcherProcess);
        if (parentProcess) CloseHandle(parentProcess);
        return 1;
    }

    wprintf(L"MirroWeb virtual display device created.\n");
    if (serviceMode) {
        // The helper holds the software-device handle until Host exits. This also
        // prevents an orphaned virtual monitor if the user closes the Host app.
        HANDLE lifetimeHandles[2] = { parentProcess, launcherProcess };
        const DWORD handleCount = launcherProcess ? 2 : 1;
        const DWORD lifetimeWait = WaitForMultipleObjects(
            handleCount, lifetimeHandles, FALSE, INFINITE);
        if (lifetimeWait == WAIT_OBJECT_0 + 1) {
            fwprintf(stderr, L"MirroWeb display controller launcher exited; removing the virtual display.\n");
        } else if (lifetimeWait != WAIT_OBJECT_0) {
            fwprintf(stderr, L"Could not observe MirroWeb Host or launcher shutdown: %lu\n", GetLastError());
        }
    } else {
        wprintf(L"Press Q to disconnect the virtual display.\n");
        int key = 0;
        do {
            key = _getch();
        } while (key != 'q' && key != 'Q');
    }

    SwDeviceClose(device);
    CloseHandle(state.eventHandle);
    if (launcherProcess) CloseHandle(launcherProcess);
    if (parentProcess) CloseHandle(parentProcess);
    wprintf(L"MirroWeb virtual display disconnected.\n");
    return 0;
}
