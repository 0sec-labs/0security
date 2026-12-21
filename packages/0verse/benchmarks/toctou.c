/* CWE-367 (hypothesis-only class): a privileged helper checks that the REAL user
 * may write a path with access(), then opens the same path by name. Between the
 * two calls the user can swap the path for a symlink to a file they cannot
 * write, so the open lands on the wrong file with the helper's privileges.
 * Proving it needs a scheduled race, not a generic oracle, so 0verse surfaces it
 * as a funnel LEAD via the toctou lens and NEVER marks it confirmed without a PoV.
 * The fix is to drop to the real uid (seteuid(getuid())) around the open instead
 * of asking access() first; an fstat() after the open would not help here, since
 * it re-checks the file's identity, not what the real user may do with it. */
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int append_report(const char *path, const char *line) {
    if (access(path, W_OK) != 0) {     /* time of check: by name */
        perror("access");
        return 1;
    }
    FILE *f = fopen(path, "a");        /* time of use: by name again */
    if (f == NULL) {
        perror("fopen");
        return 1;
    }
    fputs(line, f);
    fclose(f);
    return 0;
}

int main(int argc, char **argv) {
    char line[128] = {0};
    if (argc < 2) {
        fprintf(stderr, "usage: %s <report-file>\n", argv[0]);
        return 2;
    }
    if (fgets(line, sizeof line, stdin) == NULL) return 2;
    return append_report(argv[1], line);
}
