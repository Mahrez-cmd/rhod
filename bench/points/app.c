// Runs INSIDE the test machine. One process writes 4 KB + fsync about every
// 5 ms to a file (wraps at 64 MB). Another answers on TCP 8080: for each byte
// received it sends 16 bytes: write counter, longest gap between writes in ns
// (guest clock; byte 'r' also resets that gap).
#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/tcp.h>
#include <signal.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
static uint64_t now(void){struct timespec t;clock_gettime(CLOCK_MONOTONIC,&t);return t.tv_sec*1000000000ull+t.tv_nsec;}
int main(void){
  volatile uint64_t *m=mmap(0,4096,PROT_READ|PROT_WRITE,MAP_SHARED|MAP_ANONYMOUS,-1,0);
  signal(SIGCHLD,SIG_IGN);
  if(fork()==0){
    static char b[4096]; for(int i=0;i<4096;i++)b[i]=(char)(i*2654435761u>>24);
    int fd=open("/data.log",O_WRONLY|O_CREAT,0644); if(fd<0)return 1;
    uint64_t n=0,last=now(); off_t off=0;
    for(;;){
      memcpy(b,&n,8);
      if(pwrite(fd,b,4096,off)!=4096||fsync(fd))return 1;
      off=(off+4096)%(64<<20); m[0]=++n;
      uint64_t t=now(); if(t-last>m[1])m[1]=t-last; last=t;
      usleep(5000);
    }
  }
  int s=socket(AF_INET,SOCK_STREAM,0),one=1; setsockopt(s,SOL_SOCKET,SO_REUSEADDR,&one,sizeof one);
  struct sockaddr_in a={.sin_family=AF_INET,.sin_port=htons(8080)};
  if(bind(s,(void*)&a,sizeof a)||listen(s,16))return 1;
  for(;;){
    int c=accept(s,0,0); if(c<0)continue;
    if(fork()==0){
      setsockopt(c,IPPROTO_TCP,TCP_NODELAY,&one,sizeof one); char q;
      while(read(c,&q,1)==1){uint64_t r[2]={m[0],m[1]}; if(q=='r')m[1]=0; if(write(c,r,16)!=16)break;}
      _exit(0);
    }
    close(c);
  }
}
