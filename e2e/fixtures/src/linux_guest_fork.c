/* Run inside a designated Linux guest. Both sides of fork must continue
 * untraced, with the provider's normal seccomp policy, after auto-detach. */
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

static int untraced_with_policy(int expected_mode, int expected_filters)
{
    FILE *status = fopen("/proc/self/status", "r");
    if (!status) return 0;
    char line[256];
    int tracer = -1, mode = -1, filters = -1;
    while (fgets(line, sizeof(line), status)) {
        if (sscanf(line, "TracerPid: %d", &tracer) == 1) continue;
        if (sscanf(line, "Seccomp: %d", &mode) == 1) continue;
        sscanf(line, "Seccomp_filters: %d", &filters);
    }
    fclose(status);
    return tracer == 0 && mode == expected_mode && filters == expected_filters;
}

int main(int argc, char **argv)
{
    if (argc != 3) return 1;
    const int mode = atoi(argv[1]), filters = atoi(argv[2]);
    pid_t child = fork();
    if (child < 0) return 2;
    if (!child) _exit(untraced_with_policy(mode, filters) ? 42 : 3);
    int status;
    while (waitpid(child, &status, 0) < 0) if (errno != EINTR) return 4;
    if (!WIFEXITED(status) || WEXITSTATUS(status) != 42 || !untraced_with_policy(mode, filters)) return 5;
    FILE *marker = fopen("fork-complete", "wx");
    return marker && fclose(marker) == 0 ? 0 : 6;
}
