// Linux 5.6+. Run as the unprivileged supervisor, never setuid.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/openat2.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

static int private_dir(int fd) {
  struct stat st;
  return fd >= 0 && fstat(fd, &st) == 0 && S_ISDIR(st.st_mode)
    && st.st_uid == geteuid() && (st.st_mode & 077) == 0;
}

static int child(int parent, const char *path, uint64_t flags) {
  struct open_how how = {
    .flags = flags | O_CLOEXEC | O_NOFOLLOW,
    .resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_XDEV
  };
  return syscall(SYS_openat2, parent, path, &how, sizeof how);
}

static int transfer(int in, int out, size_t remaining) {
  char buf[16384];
  for (;;) {
    ssize_t n = read(in, buf, remaining < sizeof buf ? remaining + 1 : sizeof buf);
    if (n == 0) return 0;
    if (n < 0 || (size_t)n > remaining) return 1;
    remaining -= n;
    for (ssize_t i = 0; i < n;) {
      ssize_t written = write(out, buf + i, n - i);
      if (written <= 0) return 1;
      i += written;
    }
  }
}

int main(int argc, char **argv) {
  if (argc != 6 || geteuid() != getuid() || argv[1][0] != '/') return 1;
  umask(077);
  char *scope = argv[2], *name = argv[4], *end;
  unsigned long max = strtoul(argv[5], &end, 10);
  if (*end || !max || max > 4194304 || strlen(scope) != 64 ||
      strspn(scope, "abcdef0123456789") != 64 || !*name || *name == '/') return 1;
  struct open_how how = {.flags = O_DIRECTORY | O_RDONLY | O_CLOEXEC,
                         .resolve = RESOLVE_NO_SYMLINKS};
  int root = syscall(SYS_openat2, AT_FDCWD, argv[1], &how, sizeof how);
  if (!private_dir(root)) return 1;
  if (mkdirat(root, scope, 0700) && errno != EEXIST) return 1;
  int dir = child(root, scope, O_RDONLY | O_DIRECTORY);
  if (!private_dir(dir)) return 1;
  char *slash;
  while ((slash = strchr(name, '/'))) {
    *slash = 0;
    if (!*name || !strcmp(name,".") || !strcmp(name,"..")) return 1;
    int next = child(dir, name, O_DIRECTORY | O_RDONLY);
    if (!private_dir(next)) return 1;
    close(dir);
    dir = next;
    name = slash + 1;
  }
  if (!*name || !strcmp(name,".") || !strcmp(name,"..") ||
      !strncmp(name,".abs-tmp-",9)) return 1;
  struct stat st;
  if (!strcmp(argv[3],"read")) {
    int fd = child(dir, name, O_RDONLY | O_NONBLOCK);
    if (fd < 0 || fstat(fd,&st) || !S_ISREG(st.st_mode) || st.st_nlink != 1 ||
        st.st_uid != geteuid() || st.st_size < 0 || (unsigned long)st.st_size > max) return 1;
    return transfer(fd, STDOUT_FILENO, max);
  }
  if (strcmp(argv[3],"write")) return 1;
  if (fstatat(dir,name,&st,AT_SYMLINK_NOFOLLOW) == 0) {
    if (!S_ISREG(st.st_mode) || st.st_nlink != 1 || st.st_uid != geteuid()) return 1;
  } else if (errno != ENOENT) return 1;
  unsigned long long nonce;
  if (getrandom(&nonce,sizeof nonce,0) != sizeof nonce) return 1;
  char temp[32];
  snprintf(temp,sizeof temp,".abs-tmp-%016llx",nonce);
  int fd = openat(dir,temp,O_CREAT|O_EXCL|O_NOFOLLOW|O_WRONLY|O_CLOEXEC,0600);
  if (fd < 0) return 1;
  if (transfer(STDIN_FILENO,fd,max) || fsync(fd) || close(fd) ||
      renameat(dir,temp,dir,name)) {
    unlinkat(dir,temp,0);
    return 1;
  }
  return fsync(dir) != 0;
}
