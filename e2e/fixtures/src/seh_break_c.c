#include <windows.h>
#include <intrin.h>

int main(void)
{
    __try {
        __debugbreak(); /* INT3 on x64, BRK on ARM64 */
    } __except (GetExceptionCode() == EXCEPTION_BREAKPOINT
                ? EXCEPTION_EXECUTE_HANDLER : EXCEPTION_CONTINUE_SEARCH) {
        return 42;
    }
    return 1; /* The debugger swallowed the exception. */
}
