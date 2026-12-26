/* Node extends this empty file only after the volume has accepted sparse IO. */
#include <windows.h>
#include <winioctl.h>
#include <stdio.h>

int wmain(int argc, wchar_t **argv)
{
    if (argc != 2) return 2;
    HANDLE file = CreateFileW(argv[1], GENERIC_WRITE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
    if (file == INVALID_HANDLE_VALUE) {
        fwprintf(stderr, L"Cannot create %ls (Windows error %lu)\n", argv[1], GetLastError());
        return 1;
    }
    DWORD returned;
    BOOL ok = DeviceIoControl(file, FSCTL_SET_SPARSE, NULL, 0, NULL, 0, &returned, NULL);
    if (!ok) {
        fwprintf(stderr, L"The E2E temp directory must support sparse files (e.g. NTFS); "
                         L"FSCTL_SET_SPARSE failed for %ls (Windows error %lu)\n", argv[1], GetLastError());
    }
    CloseHandle(file);
    return ok ? 0 : 1;
}
