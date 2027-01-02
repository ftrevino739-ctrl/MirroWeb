#include <windows.h>
#include <shellapi.h>
#include <sddl.h>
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

static std::wstring GetDisplayLifetimeMutexName(DWORD hostProcessId)
{
    return std::wstring(L"Local\\MirroWebDisplayLifetime-") + std::to_wstring(hostProcessId);
}

static HANDLE CreateDisplayLifetimeMutex(DWORD hostProcessId)
{
    // The Host and elevated helper may run under different user tokens when
    // UAC uses administrator credentials for a standard-user session. Use an
    // owner-rights and Administrators ACL so the elevated helper can observe
    // this mutex without granting full access to every authenticated user.
    const std::wstring mutexName = GetDisplayLifetimeMutexName(hostProcessId);

    PSECURITY_DESCRIPTOR securityDescriptor = nullptr;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
        L"D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;OW)",
        SDDL_REVISION_1,
        &securityDescriptor,
        nullptr))
    {
        fwprintf(stderr, L"Could not create the MirroWeb display lifetime security descriptor: %lu\n", GetLastError());
        return nullptr;
    }

    SECURITY_ATTRIBUTES attributes{};
    attributes.nLength = sizeof(attributes);
    attributes.lpSecurityDescriptor = securityDescriptor;
    attributes.bInheritHandle = FALSE;

    SetLastError(ERROR_SUCCESS);
    HANDLE lifetimeMutex = CreateMutexW(&attributes, TRUE, mutexName.c_str());
    const DWORD createError = GetLastError();
    LocalFree(securityDescriptor);

    if (!lifetimeMutex)
    {
        fwprintf(stderr, L"Could not create the MirroWeb display lifetime mutex: %lu\n", createError);
        return nullptr;
    }
    if (createError == ERROR_ALREADY_EXISTS)
    {
        fwprintf(stderr, L"A MirroWeb display lifetime mutex already exists for Host process %lu.\n", hostProcessId);
        CloseHandle(lifetimeMutex);
        SetLastError(createError);
        return nullptr;
    }

    return lifetimeMutex;
}

static int RelaunchElevatedAndWait(const std::wstring& parameters, HANDLE hostProcess)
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
    executeInfo.nShow = parameters.empty() ? SW_SHOWNORMAL : SW_HIDE;

    if (!ShellExecuteExW(&executeInfo))
    {
        const DWORD error = GetLastError();
        fwprintf(stderr, L"Administrator approval for the MirroWeb virtual display was not completed (Windows error %lu).\n", error);
        return error == ERROR_CANCELLED ? static_cast<int>(ERROR_CANCELLED) : 1;
    }

    HANDLE waitHandles[2] = { hostProcess, executeInfo.hProcess };
    const DWORD waitCount = hostProcess ? 2 : 1;
    const DWORD waitResult = hostProcess
        ? WaitForMultipleObjects(waitCount, waitHandles, FALSE, INFINITE)
        : WaitForSingleObject(executeInfo.hProcess, INFINITE);

    if (hostProcess && waitResult == WAIT_OBJECT_0)
    {
        // The elevated helper watches the lifetime mutex. Returning now ends
        // this launcher thread and abandons that mutex, telling the helper to
        // remove the virtual device even when UAC used a different account.
        CloseHandle(executeInfo.hProcess);
        return static_cast<int>(ERROR_PROCESS_ABORTED);
    }

    const DWORD elevatedProcessIndex = hostProcess ? WAIT_OBJECT_0 + 1 : WAIT_OBJECT_0;
    DWORD exitCode = 1;
    const BOOL gotExitCode = waitResult == elevatedProcessIndex &&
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
    const bool serviceMode = argc == 3 && std::wcscmp(argv[1], L"--service") == 0;
    const bool elevatedServiceMode = argc == 3 && std::wcscmp(argv[1], L"--elevated-service") == 0;
    if ((!serviceMode && !elevatedServiceMode && argc != 1) ||
        ((serviceMode || elevatedServiceMode) && argc != 3)) {
        fwprintf(stderr, L"Usage: MirroWebDisplayControl.exe [--service <host-pid> | --elevated-service <host-pid>]\n");
        return 2;
    }

    DWORD hostProcessId = 0;
    if (serviceMode || elevatedServiceMode) {
        wchar_t* end = nullptr;
        const unsigned long long parentPid = std::wcstoull(argv[2], &end, 10);
        if (end == argv[2] || *end != L'\0' || parentPid == 0 || parentPid > MAXDWORD) {
            fwprintf(stderr, L"Invalid Host process identifier.\n");
            return 2;
        }
        hostProcessId = static_cast<DWORD>(parentPid);
    }

    // The Host and its unelevated launcher belong to the same user. The
    // elevated helper may belong to a different administrator account, so it
    // must observe the lifetime mutex rather than opening the Host process.
    const int elevationState = GetElevationState();
    if (elevationState < 0) {
        fwprintf(stderr, L"Could not determine whether the display controller has administrator access.\n");
        return 1;
    }
    if (elevationState == 0) {
        if (elevatedServiceMode) {
            fwprintf(stderr, L"The elevated MirroWeb display helper did not receive administrator access.\n");
            return 1;
        }

        HANDLE hostProcess = nullptr;
        HANDLE lifetimeMutex = nullptr;
        std::wstring parameters;
        if (serviceMode) {
            hostProcess = OpenProcess(SYNCHRONIZE, FALSE, hostProcessId);
            if (!hostProcess) {
                fwprintf(stderr, L"Could not monitor the MirroWeb Host process before UAC elevation: %lu\n", GetLastError());
                return 1;
            }

            lifetimeMutex = CreateDisplayLifetimeMutex(hostProcessId);
            if (!lifetimeMutex) {
                CloseHandle(hostProcess);
                return 1;
            }
            parameters = std::wstring(L"--elevated-service ") + std::to_wstring(hostProcessId);
        }

        const int result = RelaunchElevatedAndWait(parameters, hostProcess);
        if (lifetimeMutex) {
            ReleaseMutex(lifetimeMutex);
            CloseHandle(lifetimeMutex);
        }
        if (hostProcess) CloseHandle(hostProcess);
        return result;
    }

    HANDLE lifetimeHandle = nullptr;
    bool lifetimeIsMutex = false;
    if (serviceMode) {
        // Host itself is already elevated, so this process can monitor it
        // directly without crossing a user-account boundary.
        lifetimeHandle = OpenProcess(SYNCHRONIZE, FALSE, hostProcessId);
        if (!lifetimeHandle) {
            fwprintf(stderr, L"Could not monitor the MirroWeb Host process: %lu\n", GetLastError());
            return 1;
        }
    } else if (elevatedServiceMode) {
        const std::wstring lifetimeMutexName = GetDisplayLifetimeMutexName(hostProcessId);
        lifetimeHandle = OpenMutexW(SYNCHRONIZE | MUTEX_MODIFY_STATE, FALSE, lifetimeMutexName.c_str());
        if (!lifetimeHandle) {
            fwprintf(stderr, L"Could not open the MirroWeb display lifetime mutex: %lu\n", GetLastError());
            return 1;
        }
        lifetimeIsMutex = true;
    }

    if (lifetimeHandle) {
        const DWORD initialWait = WaitForSingleObject(lifetimeHandle, 0);
        if (initialWait != WAIT_TIMEOUT) {
            fwprintf(stderr, L"MirroWeb display startup was cancelled before the virtual device was created.\n");
            if (lifetimeIsMutex &&
                (initialWait == WAIT_OBJECT_0 || initialWait == WAIT_ABANDONED)) {
                ReleaseMutex(lifetimeHandle);
            }
            CloseHandle(lifetimeHandle);
            return 1;
        }
    }

    CreationState state{};
    state.eventHandle = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!state.eventHandle) {
        fwprintf(stderr, L"CreateEventW failed: %lu\n", GetLastError());
        if (lifetimeHandle) CloseHandle(lifetimeHandle);
        return 1;
    }

    SW_DEVICE_CREATE_INFO createInfo{};
    createInfo.cbSize = sizeof(createInfo);
    // Software-device instance IDs must be unique within their enumerator.
    // The INF hardware IDs remain stable so Windows can match the same driver package.
    const std::wstring instanceId =
        std::wstring(L"MirroWebDisplayDriver-") +
        std::to_wstring((serviceMode || elevatedServiceMode) ? hostProcessId : GetCurrentProcessId());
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
        if (lifetimeHandle) CloseHandle(lifetimeHandle);
        return 1;
    }

    wprintf(L"Starting MirroWeb virtual display...\n");
    const DWORD waitResult = WaitForSingleObject(state.eventHandle, 15000);
    if (waitResult != WAIT_OBJECT_0 || FAILED(state.result)) {
        fwprintf(stderr, L"Windows did not create the virtual display device (wait=%lu, result=0x%08X).\n",
            waitResult, state.result);
        SwDeviceClose(device);
        CloseHandle(state.eventHandle);
        if (lifetimeHandle) CloseHandle(lifetimeHandle);
        return 1;
    }

    wprintf(L"MirroWeb virtual display device created.\n");
    if (lifetimeHandle) {
        // A process handle signals normal Host shutdown when the Host is
        // already elevated. Otherwise, the named mutex becomes abandoned when
        // the unelevated launcher exits, including forced startup cancellation.
        const DWORD lifetimeWait = WaitForSingleObject(lifetimeHandle, INFINITE);
        if (lifetimeIsMutex) {
            if ((lifetimeWait == WAIT_OBJECT_0 || lifetimeWait == WAIT_ABANDONED) &&
                !ReleaseMutex(lifetimeHandle)) {
                fwprintf(stderr, L"Could not release the MirroWeb display lifetime mutex: %lu\n", GetLastError());
            } else if (lifetimeWait != WAIT_OBJECT_0 && lifetimeWait != WAIT_ABANDONED) {
                fwprintf(stderr, L"Could not observe MirroWeb launcher shutdown: %lu\n", GetLastError());
            }
        } else if (lifetimeWait != WAIT_OBJECT_0) {
            fwprintf(stderr, L"Could not observe MirroWeb Host shutdown: %lu\n", GetLastError());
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
    if (lifetimeHandle) CloseHandle(lifetimeHandle);
    wprintf(L"MirroWeb virtual display disconnected.\n");
    return 0;
}
