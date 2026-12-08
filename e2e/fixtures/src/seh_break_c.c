#include <windows.h>
#include <intrin.h>
#include <stdio.h>
#include <string.h>

/* On attach the OS raises its first breakpoint on a different thread, so a
 * process-wide handler, installed before the debugger attaches, observes it. */
static LONG CALLBACK initial_break(EXCEPTION_POINTERS *exception)
{
    if (exception->ExceptionRecord->ExceptionCode == EXCEPTION_BREAKPOINT)
        ExitProcess(43);
    return EXCEPTION_CONTINUE_SEARCH;
}

int main(int argc, char **argv)
{
    if (argc == 2 && strcmp(argv[1], "attach") == 0) {
        if (!AddVectoredExceptionHandler(1, initial_break)) return 2;
        puts("ready");
        fflush(stdout);
        Sleep(INFINITE);
        return 1;
    }
    __try {
        __debugbreak(); /* INT3 on x64, BRK on ARM64 */
    } __except (GetExceptionCode() == EXCEPTION_BREAKPOINT
                ? EXCEPTION_EXECUTE_HANDLER : EXCEPTION_CONTINUE_SEARCH) {
        return 42;
    }
    return 1; /* The debugger swallowed the exception. */
}
