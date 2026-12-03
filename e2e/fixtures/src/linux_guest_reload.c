/* Compiled only inside a designated guest: once as the driver and twice as
 * its shared object. The two builds have the same exports, bounds and names
 * except for the leaf called by inspected(). */
#ifdef LEAF
static __attribute__((noinline)) int LEAF(int x) { return x + 9; }
int inspected(int x) { return LEAF(x) + 1; }
#else
#include <dlfcn.h>
#include <stdio.h>

__attribute__((noinline)) void first_ready(void) { }
__attribute__((noinline)) void unloaded(void) { }
__attribute__((noinline)) void second_ready(void) { }

int main(void) {
    void *first = dlopen("./inspect.so", RTLD_NOW);
    if (!first) return 1;
    int (*inspect)(int) = (int (*)(int))dlsym(first, "inspected");
    first_ready();
    if (!inspect || inspect(1) != 11 || dlclose(first)) return 2;
    unloaded();
    if (rename("next.so", "inspect.so")) return 3;
    void *second = dlopen("./inspect.so", RTLD_NOW);
    if (!second) return 4;
    second_ready();
    return dlclose(second) != 0;
}
#endif
