# The init of the guest that tests QEMU's 9p server: unlike the guest's own, it keeps root and
# every capability, for the harness to take a device from the kernel and drive it. It mounts the
# kernel's filesystems, loads the modules the test lists in modules.s, mounts /usr by 9p, and runs
# the harness with Python from there. Any failure exits, which makes the kernel panic and QEMU end:
# the test then finds no results.
    .globl _start
    .text
_start:
    lea  s_proc(%rip), %rdi
    lea  s_procdir(%rip), %rsi
    lea  s_proc(%rip), %rdx
    call mount
    lea  s_devtmpfs(%rip), %rdi
    lea  s_dev(%rip), %rsi
    lea  s_devtmpfs(%rip), %rdx
    call mount
    lea  s_sysfs(%rip), %rdi
    lea  s_sysdir(%rip), %rsi
    lea  s_sysfs(%rip), %rdx
    call mount
    lea  plain(%rip), %rbx
    xor  %r13d, %r13d
    call load
    lea  compressed(%rip), %rbx
    mov  $4, %r13d
    call load
    lea  s_usr(%rip), %rdi
    lea  s_usrdir(%rip), %rsi
    lea  s_9p(%rip), %rdx
    mov  $7, %r10d
    lea  s_opts(%rip), %r8
    mov  $165, %eax
    syscall
    test %rax, %rax
    js   fail
    lea  s_python(%rip), %rdi
    lea  argv(%rip), %rsi
    lea  envp(%rip), %rdx
    mov  $59, %eax
    syscall
fail:
    mov  $1, %edi
    mov  $60, %eax
    syscall

# mount(%rdi, %rsi, %rdx, 0, NULL), or the end.
mount:
    xor  %r10d, %r10d
    xor  %r8d, %r8d
    mov  $165, %eax
    syscall
    test %rax, %rax
    js   fail
    ret

# Loads each module of the list at %rbx, with the flags of finit_module in %r13.
load:
    cmpb $0, (%rbx)
    je   loaded
    mov  %rbx, %rdi
    mov  $0x80000, %esi
    xor  %edx, %edx
    mov  $2, %eax
    syscall
    test %rax, %rax
    js   fail
    mov  %rax, %r12
    mov  %rax, %rdi
    lea  s_empty(%rip), %rsi
    mov  %r13, %rdx
    mov  $313, %eax
    syscall
    cmp  $-17, %rax
    je   closed
    test %rax, %rax
    js   fail
closed:
    mov  %r12, %rdi
    mov  $3, %eax
    syscall
skip:
    inc  %rbx
    cmpb $0, -1(%rbx)
    jne  skip
    jmp  load
loaded:
    ret

s_proc:     .asciz "proc"
s_procdir:  .asciz "/proc"
s_devtmpfs: .asciz "devtmpfs"
s_dev:      .asciz "/dev"
s_sysfs:    .asciz "sysfs"
s_sysdir:   .asciz "/sys"
s_empty:    .asciz ""
s_9p:       .asciz "9p"
s_usr:      .asciz "usr"
s_usrdir:   .asciz "/usr"
s_opts:     .asciz "trans=virtio,version=9p2000.L,msize=524288,cache=none"
s_python:   .asciz "/usr/bin/python3"
s_i:        .asciz "-I"
s_forge:    .asciz "/forge.py"
s_path:     .asciz "PATH=/usr/bin"
    .include "modules.s"
    .balign 8
argv:       .quad s_python, s_i, s_forge, 0
envp:       .quad s_path, 0
