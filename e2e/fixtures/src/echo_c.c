// E2E fixture standing in for `cmd.exe /c echo ...` off Windows: prints its
// arguments and exits 0. The Windows specs launch cmd.exe because every machine
// has it and its ntdll/kernel32 come with full symbols; a Linux system binary is
// stripped, so this fixture (built with `cc -g`) is the symbolised default
// target instead — `echo_c!main`, DWARF lines, libc/ld.so loaded by the time
// the initial breakpoint (the entry point) is reached.
#include "portable.h"
#include <string.h>
#ifdef _WIN32
#include <intrin.h>
#endif

// Specs navigate the disassembly to `pc + 0x2000` from the initial breakpoint
// and expect decodable code there (on Windows that is still inside ntdll).
// Keep enough .text after `_start` for that: 0x3000 bytes of nop.
// The jump-route spec writes a small diagram 0x80 bytes into this uncalled
// function. Keep at least 256 native nops, with no incoming branches there.
NOINLINE void e2e_text_padding(void)
{
#ifdef _WIN32
#define NOP16 __nop(); __nop(); __nop(); __nop(); __nop(); __nop(); __nop(); __nop(); \
              __nop(); __nop(); __nop(); __nop(); __nop(); __nop(); __nop(); __nop();
    NOP16 NOP16 NOP16 NOP16 NOP16 NOP16 NOP16 NOP16
    NOP16 NOP16 NOP16 NOP16 NOP16 NOP16 NOP16 NOP16
#undef NOP16
    fflush(stdout); /* non-leaf so the Windows image includes function bounds */
#elif defined(__aarch64__)
    __asm__ volatile(".rept 0xc00\nnop\n.endr");
#else
    __asm__ volatile(".fill 0x3000, 1, 0x90");
#endif
}

/* A breakpoint at this function enters code with no calls or syscalls. The
 * real process never has to run the loop; the tests step it under the debugger. */
static volatile unsigned emulation_counter;
NOINLINE void emulation_loop(void)
{
    while (emulation_counter != 1) emulation_counter += 2;
}

int main(int argc, char **argv)
{
    if (argc == 2 && strcmp(argv[1], "--emulation-loop") == 0) emulation_loop();
    for (int i = 1; i < argc; i++)
        printf("%s%s", i > 1 ? " " : "", argv[i]);
    printf("\n");
    fflush(stdout);
    if (argc > 100) e2e_text_padding();
    return 0;
}
