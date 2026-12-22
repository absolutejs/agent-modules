// Fixed commands only. No shell, dynamic linker, mounts or child processes.
#define _GNU_SOURCE
#include <ctype.h>
#include <fcntl.h>
#include <grp.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/reboot.h>
#include <sys/wait.h>
#include <sys/prctl.h>
#include <termios.h>
#include <unistd.h>

static void expired(int sig) { _exit(128 + sig); }
static int run(const char *cmd, const char *arg) {
  if (getuid() != 65534 || getgid() != 65534) return 1;
  if (!strcmp(cmd,"/usr/bin/id") && !strcmp(arg,"-u"))
    return printf("65534\n") < 0;
  if (strcmp(cmd,"/usr/bin/text-stats")) return 1;
  int space = 1, words = 0;
  for (const unsigned char *s=(const unsigned char *)arg; *s; ++s) {
    int next = !!isspace(*s);
    words += space && !next;
    space = next;
  }
  return printf("{\"bytes\":%zu,\"words\":%d}\n",strlen(arg),words) < 0;
}

static int guest(void) {
  char data[4096];
  int fd = open("/request",O_RDONLY);
  ssize_t n = read(fd,data,sizeof data);
  if (n <= 1 || n == sizeof data || data[n-1]) return 1;
  close(fd);
  char *arg = data + strlen(data) + 1;
  if (arg >= data+n || arg + strlen(arg) + 1 != data+n) return 1;
  struct termios tty;
  if (tcgetattr(1,&tty)) return 1;
  cfmakeraw(&tty);
  if (tcsetattr(1,TCSANOW,&tty)) return 1;
  if (setgroups(0,NULL) || setgid(65534) || setuid(65534) ||
      prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0)) return 1;
  printf("\nABS-BEGIN\n");
  if (run(data,arg)) return 1;
  printf("ABS-END\n");
  fflush(stdout);
  tcdrain(1);
  return 0;
}
int main(int argc, char **argv) {
  signal(SIGALRM,expired);
  if (argc == 1 && getpid() == 1 && !strcmp(argv[0],"/init")) {
    alarm(5);
    pid_t pid = fork();
    if (!pid) _exit(guest());
    int status;
    if (pid < 0 || waitpid(pid,&status,0) != pid) return 1;
    reboot(RB_AUTOBOOT);
    return 1;
  }
  if (argc != 6 || strcmp(argv[1],"-s") || strcmp(argv[2],"KILL")) return 1;
  int seconds = atoi(argv[3]);
  if (seconds < 1 || seconds > 60) return 1;
  alarm(seconds);
  return run(argv[4],argv[5]);
}
