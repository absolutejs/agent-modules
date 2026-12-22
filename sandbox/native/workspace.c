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

#include <dirent.h>
#include <sys/file.h>

struct quota { unsigned long entries, bytes; };
static int charge(struct quota *q, unsigned long bytes) {
  if (!q->entries || bytes > q->bytes) return 1;
  q->entries--;
  q->bytes -= bytes;
  return 0;
}

// Caller holds the tenant lock. Never descend into symlinks or mounts.
static int scan(int fd, struct quota *q, unsigned depth) {
  if (depth > 17) return 1;
  DIR *d = fdopendir(child(fd,".",O_DIRECTORY|O_RDONLY));
  if (!d) return 1;
  for (;;) {
    errno = 0;
    struct dirent *e = readdir(d);
    if (!e) {
      if (errno) return 1;
      return closedir(d) != 0;
    }
    const char *s = e->d_name;
    if (!strcmp(s,".") || !strcmp(s,"..")) continue;
    struct stat st;
    if (fstatat(fd,s,&st,AT_SYMLINK_NOFOLLOW) || st.st_uid != geteuid()) return 1;
    if (S_ISDIR(st.st_mode)) {
      int sub = child(fd,s,O_DIRECTORY|O_RDONLY);
      if (charge(q,0) || !private_dir(sub) || scan(sub,q,depth+1)) return 1;
      close(sub);
    } else {
      if (!S_ISREG(st.st_mode) || st.st_size < 0 || st.st_nlink != 1) return 1;
      if (!strncmp(s,".abs-tmp-",9) && strlen(s)==25 &&
          strspn(s+9,"abcdef0123456789")==16) {
        if (unlinkat(fd,s,0)) return 1;
      } else if (charge(q,st.st_size)) return 1;
    }
  }
}
static unsigned long number(const char *s, unsigned long ceiling) {
  char *end;
  unsigned long n = strtoul(s,&end,10);
  if (*end || !n || n>ceiling) exit(1);
  return n;
}

int main(int argc, char **argv) {
  if (argc==3 && !strcmp(argv[1],"--probe")) {
    struct open_how how = {.flags=O_RDONLY|O_DIRECTORY,.resolve=RESOLVE_NO_SYMLINKS};
    int fd = syscall(SYS_openat2,AT_FDCWD,argv[2],&how,sizeof how);
    return !private_dir(fd) || flock(fd,LOCK_SH|LOCK_NB);
  }
  if ((argc != 6 && argc != 11) || geteuid() != getuid() || argv[1][0] != '/') return 1;
  umask(077);
  char *scope = argv[2], *name = argv[4], *end;
  unsigned long max = strtoul(argv[5], &end, 10);
  if (*end || !max || max > 4194304 || strlen(scope) != 64 ||
      strspn(scope, "abcdef0123456789") != 64 || !*name || *name == '/') return 1;
  struct open_how how = {.flags = O_DIRECTORY | O_RDONLY | O_CLOEXEC,
                         .resolve = RESOLVE_NO_SYMLINKS};
  int root = syscall(SYS_openat2, AT_FDCWD, argv[1], &how, sizeof how);
  if (!private_dir(root)) return 1;
  int managed = argc == 11;
  int writing = !strcmp(argv[3],"write");
  struct quota tenant = {0}, run = {0};
  if (managed) {
    char *id = argv[6];
    if (strlen(id)!=64 || strspn(id,"abcdef0123456789")!=64) return 1;
    tenant = (struct quota){number(argv[7],65536),number(argv[8],1073741824)};
    run = (struct quota){number(argv[9],65536),number(argv[10],1073741824)};
    if (writing && mkdirat(root,id,0700) && errno!=EEXIST) return 1;
    root = child(root,id,O_DIRECTORY|O_RDONLY);
    if (!private_dir(root) || flock(root,writing?LOCK_EX:LOCK_SH)) return 1;
    if (writing && scan(root,&tenant,0)) return 1;
  }
  if ((!managed || writing) && mkdirat(root, scope, 0700)) {
    if (errno != EEXIST) return 1;
  } else if (managed && writing && charge(&tenant,0)) {
    unlinkat(root,scope,AT_REMOVEDIR);
    return 1;
  }
  int dir = child(root, scope, O_RDONLY | O_DIRECTORY);
  if (!private_dir(dir) || (managed && writing && scan(dir,&run,0))) return 1;
  int depth = 0;
  char *slash;
  while ((slash = strchr(name, '/'))) {
    *slash = 0;
    if (!*name || !strcmp(name,".") || !strcmp(name,"..")) return 1;
    if (managed && (++depth>16 || !strncmp(name,".abs-tmp-",9))) return 1;
    if (managed && writing && mkdirat(dir,name,0700)==0) {
      if (charge(&tenant,0) || charge(&run,0)) {
        unlinkat(dir,name,AT_REMOVEDIR);
        return 1;
      }
    }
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
    if (managed) {
      tenant.bytes += st.st_size;
      run.bytes += st.st_size;
    }
  } else if (errno != ENOENT || (managed && (charge(&tenant,0) || charge(&run,0)))) return 1;
  if (managed && tenant.bytes < max) max = tenant.bytes;
  if (managed && run.bytes < max) max = run.bytes;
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
