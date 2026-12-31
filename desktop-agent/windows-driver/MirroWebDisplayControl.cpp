#include <windows.h>
#include <swdevice.h>
#include <conio.h>
#include <cstdio>
#include <cwchar>
#include <string>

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
    // In service mode the controller stays alive for exactly as long as its Host
    // process. Windows tears down the software device when this process exits.
    HANDLE parentProcess = nullptr;
    DWORD hostProcessId = GetCurrentProcessId();
    const bool serviceMode = argc == 3 && std::wcscmp(argv[1], L"--service") == 0;
    if (serviceMode) {
        wchar_t* end = nullptr;
        const unsigned long long parentPid = std::wcstoull(argv[2], &end, 10);
        if (end == argv[2] || *end != L'\0' || parentPid == 0 || parentPid > MAXDWORD) {
            fwprintf(stderr, L"Invalid Host process identifier.\n");
            return 2;
        }

        hostProcessId = static_cast<DWORD>(parentPid);
        parentProcess = OpenProcess(SYNCHRONIZE, FALSE, hostProcessId);
        if (!parentProcess) {
            fwprintf(stderr, L"Could not monitor the MirroWeb Host process: %lu\n", GetLastError());
            return 1;
        }
    } else if (argc != 1) {
        fwprintf(stderr, L"Usage: MirroWebDisplayControl.exe [--service <host-pid>]\n");
        return 2;
    }

    CreationState state{};
    state.eventHandle = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!state.eventHandle) {
        fwprintf(stderr, L"CreateEventW failed: %lu\n", GetLastError());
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
        if (parentProcess) CloseHandle(parentProcess);
        return 1;
    }

    wprintf(L"MirroWeb virtual display device created.\n");
    if (serviceMode) {
        // The helper holds the software-device handle until Host exits. This also
        // prevents an orphaned virtual monitor if the user closes the Host app.
        const DWORD parentWait = WaitForSingleObject(parentProcess, INFINITE);
        if (parentWait != WAIT_OBJECT_0) {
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
    if (parentProcess) CloseHandle(parentProcess);
    wprintf(L"MirroWeb virtual display disconnected.\n");
    return 0;
}
