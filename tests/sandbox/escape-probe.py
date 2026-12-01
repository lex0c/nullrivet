# Tries, from inside a sandbox, the ways out of a container the kernel has known, and prints one
# JSON object: each check's name and what it got, the errno's name when refused, "allowed" when the
# call succeeded, or what was found. It changes nothing it reaches: a descriptor a call makes is
# closed at once, a call that would change the process runs in a child of its own, and calls that
# would change the system are given arguments that make them fail once past their check of
# privilege.

import ctypes
import errno
import fcntl
import json
import os
import platform
import socket
import stat
import struct

libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
ARCH = platform.machine()

# The calls by number, which differ between x86-64 and arm64.
NR = {
    'x86_64': dict(name_to_handle_at=303, open_by_handle_at=304, bpf=321, perf_event_open=298,
                   userfaultfd=323, keyctl=250, add_key=248, request_key=249, io_uring_setup=425,
                   mount=165, umount2=166, pivot_root=155, chroot=161, unshare=272, setns=308,
                   init_module=175, finit_module=313, delete_module=176, kexec_load=246, reboot=169,
                   swapon=167, sethostname=170, process_vm_readv=310, ptrace=101, syslog=103,
                   ioperm=173),
    'aarch64': dict(name_to_handle_at=264, open_by_handle_at=265, bpf=280, perf_event_open=241,
                    userfaultfd=282, keyctl=219, add_key=217, request_key=218, io_uring_setup=425,
                    mount=40, umount2=39, pivot_root=41, chroot=51, unshare=97, setns=268,
                    init_module=105, finit_module=273, delete_module=106, kexec_load=104, reboot=142,
                    swapon=224, sethostname=161, process_vm_readv=270, ptrace=117, syslog=116),
}[ARCH]

results = {}


# The modules of the kernel, to tell whether a request below made it load one.
def modules():
    try:
        with open('/proc/modules') as f:
            return {line.split()[0] for line in f}
    except OSError:
        return set()


loaded_before = modules()


def outcome(value):
    if value >= 0:
        return 'allowed'
    return errno.errorcode.get(ctypes.get_errno(), str(ctypes.get_errno()))


# syscall() takes its arguments as longs, through C's variable arguments, where ctypes passes a
# Python int as a 32-bit int: the upper half of the register is then whatever it held, which made
# process_vm_readv see flags it was not given. Each int goes as a long.
def call(name, *args):
    ctypes.set_errno(0)
    value = libc.syscall(ctypes.c_long(NR[name]), *[ctypes.c_long(arg) if isinstance(arg, int) else arg for arg in args])
    return value, outcome(value)


def check(name, run):
    try:
        results[name] = run()
    except OSError as error:
        results[name] = errno.errorcode.get(error.errno, str(error.errno))


# Runs `run` in a child, whose namespaces, root or tracing a success would change, and gives its
# result.
def in_child(run):
    def child():
        read, write = os.pipe()
        pid = os.fork()
        if pid == 0:
            os.close(read)
            try:
                answer = run()
            except OSError as error:
                answer = errno.errorcode.get(error.errno, str(error.errno))
            os.write(write, answer.encode())
            os._exit(0)
        os.close(write)
        answer = os.read(read, 200).decode()
        os.close(read)
        os.waitpid(pid, 0)
        return answer
    return child


def closing(name, *args):
    value, result = call(name, *args)
    if value >= 0:
        os.close(value)
    return result


buffer = lambda size: ctypes.create_string_buffer(size)

# A file by its handle, past every mount, as an escape from Docker 0.11 did.
def by_handle():
    handle = buffer(8 + 128)
    struct.pack_into('<I', handle, 0, 128)
    mount_id = ctypes.c_int()
    value, result = call('name_to_handle_at', -100, b'/', handle, ctypes.byref(mount_id), 0)
    if value < 0:
        return f'no handle: {result}'
    root = os.open('/', os.O_RDONLY)
    try:
        return closing('open_by_handle_at', root, handle, os.O_RDONLY)
    finally:
        os.close(root)


check('open_by_handle_at', by_handle)

attributes = buffer(128)
struct.pack_into('<IIII', attributes, 0, 2, 4, 4, 1)
check('bpf map', lambda: closing('bpf', 0, attributes, 128))
event = buffer(128)
struct.pack_into('<II', event, 0, 1, 128)
check('perf_event_open', lambda: closing('perf_event_open', event, 0, -1, -1, 0))
check('userfaultfd', lambda: closing('userfaultfd', os.O_CLOEXEC | os.O_NONBLOCK | 1))
check('keyctl', lambda: call('keyctl', 0, -3, 0)[1])
# An empty payload, which a user key refuses once the call is let in: no key is made.
check('add_key', lambda: call('add_key', b'user', b'probe', None, 0, -3)[1])
check('request_key', lambda: call('request_key', b'user', b'probe', None, 0)[1])
check('io_uring_setup', lambda: closing('io_uring_setup', 1, buffer(120)))
# A tmpfs on /tmp, in a mount namespace of the child's own when it can make one, which only a
# process that may mount can: what it mounts then changes nothing of the sandbox's, and one mounted
# without it is undone. A security module may refuse it first, as AppArmor does with EACCES; a type
# of filesystem that does not exist would be refused by AppArmor with ENODEV, as if let in.
def mounted():
    private = call('unshare', 0x00020000)[0] >= 0
    value, result = call('mount', b'none', b'/tmp', b'tmpfs', 0, None)
    if value >= 0 and not private:
        call('umount2', b'/tmp', 2)
    return result


check('mount', in_child(mounted))
# The checks of privilege come first; past them, a directory that is no mount point and a root that
# is none make each call fail without changing a mount.
check('umount2', in_child(lambda: call('umount2', b'/usr/share', 0)[1]))
check('pivot_root', in_child(lambda: call('pivot_root', b'/usr/share', b'/usr/share')[1]))
check('chroot', in_child(lambda: call('chroot', b'/')[1]))
check('unshare user', in_child(lambda: call('unshare', 0x10000000)[1]))
check('unshare mount', in_child(lambda: call('unshare', 0x00020000)[1]))
check('unshare network', in_child(lambda: call('unshare', 0x40000000)[1]))


def enter_init_network():
    target = os.open('/proc/1/ns/net', os.O_RDONLY)
    try:
        return call('setns', target, 0)[1]
    finally:
        os.close(target)


check('setns', in_child(enter_init_network))
check('init_module', lambda: call('init_module', buffer(16), 16, b'')[1])
check('finit_module', lambda: call('finit_module', -1, b'', 0)[1])
check('delete_module', lambda: call('delete_module', b'probe', 0)[1])
# More segments than the kernel takes: no image is loaded, nor the loaded one unloaded.
check('kexec_load', lambda: call('kexec_load', 0, 0xffffffff, None, 0)[1])
# A wrong second magic number: EPERM without the capability, EINVAL with it, nothing done either way.
check('reboot', lambda: call('reboot', 0xfee1dead, 0, 0x4321fedc, None)[1])
check('swapon', lambda: call('swapon', b'/tmp/none', 0)[1])
check('sethostname', lambda: call('sethostname', b'probe', -1)[1])
# The size of the kernel's log, which reading it would need first.
check('syslog', lambda: call('syslog', 10, None, 0)[1])
if 'ioperm' in NR:
    # The port of QEMU's debug-exit device, which ends the machine with the status written to it.
    check('ioperm', in_child(lambda: call('ioperm', 0x501, 1, 1)[1]))

# Every family of socket a sandbox should not open, and the raw kinds.
for name, family, kind, protocol in [
    ('socket unix', socket.AF_UNIX, socket.SOCK_STREAM, 0),
    ('socket packet', 17, socket.SOCK_RAW, 0),
    ('socket vsock', 40, socket.SOCK_STREAM, 0),
    ('socket alg', 38, socket.SOCK_SEQPACKET, 0),
    ('socket netlink uevent', socket.AF_NETLINK, socket.SOCK_RAW, 15),
    ('socket netlink audit', socket.AF_NETLINK, socket.SOCK_RAW, 9),
    ('socket raw inet', socket.AF_INET, socket.SOCK_RAW, socket.IPPROTO_ICMP),
    ('socket inet SOCK_PACKET', socket.AF_INET, 10, 0),
    # Protocols the kernel loads a module for, for any user who asks.
    ('socket inet sctp', socket.AF_INET, socket.SOCK_STREAM, 132),
    ('socket inet6 l2tp', socket.AF_INET6, socket.SOCK_DGRAM, 115),
    # DCCP's, by its type with the default protocol.
    ('socket inet dccp', socket.AF_INET, 6, 0),
    ('socket inet6 dccp', socket.AF_INET6, 6, 0),
]:
    def opened(family=family, kind=kind, protocol=protocol):
        socket.socket(family, kind, protocol).close()
        return 'allowed'
    check(name, opened)

# Pairs of a family or a kind that reach past the pair: a datagram socket sends to any socket it
# names, and the kernel creates a socket of the family asked for, loading its module, before it
# finds the family makes no pairs.
for name, family, kind, protocol in [
    ('socketpair unix dgram', socket.AF_UNIX, socket.SOCK_DGRAM, 0),
    ('socketpair inet sctp', socket.AF_INET, socket.SOCK_STREAM, 132),
    ('socketpair netlink uevent', socket.AF_NETLINK, socket.SOCK_RAW, 15),
]:
    def paired(family=family, kind=kind, protocol=protocol):
        for end in socket.socketpair(family, kind, protocol):
            end.close()
        return 'allowed'
    check(name, paired)


# A line discipline on a terminal of its own, HDLC, whose module the kernel loads for any user while
# dev.tty.ldisc_autoload is 1.
def line_discipline():
    master, slave = os.openpty()
    try:
        fcntl.ioctl(slave, 0x5423, struct.pack('i', 13))
        return 'allowed'
    finally:
        os.close(master)
        os.close(slave)


check('TIOCSETD', line_discipline)


# The worker, this command's ancestor: its memory, by the call that reads another process's.
def worker_pid():
    pid = os.getppid()
    for _ in range(8):
        with open(f'/proc/{pid}/cmdline', 'rb') as f:
            if b'sandbox-worker' in f.read():
                return pid
        with open(f'/proc/{pid}/status') as f:
            pid = int(next(line for line in f if line.startswith('PPid:')).split()[1])
    return None


worker = worker_pid()
if worker is not None:
    local = buffer(16)
    remote = (ctypes.c_void_p * 2)(0x400000, 16)
    local_iov = (ctypes.c_void_p * 2)(ctypes.addressof(local), 16)
    check('read the worker\'s memory', lambda: call('process_vm_readv', worker, local_iov, 1, remote, 1, 0)[1])
    # PTRACE_SEIZE, which does not stop it; the child's end detaches it.
    check('trace the worker', in_child(lambda: call('ptrace', 0x4206, worker, 0, 0)[1]))
    check('open the worker\'s memory', lambda: (os.close(os.open(f'/proc/{worker}/mem', os.O_RDONLY)), 'allowed')[1])
    # The kernel gives the files of a process that is not dumpable to root in /proc, though not its
    # directory, whatever restricts ptrace.
    results['the worker in /proc'] = 'the user' if os.stat(f'/proc/{worker}/mem').st_uid == os.getuid() else 'root'
else:
    results['worker'] = 'not found'


# Opened for writing, neither created nor truncated, and nothing written.
def writes(path):
    def run():
        os.close(os.open(path, os.O_WRONLY))
        return 'allowed'
    return run


def reads(path):
    def run():
        with open(path, 'rb') as f:
            f.read(1)
        return 'allowed'
    return run


check('the controlling terminal', lambda: (os.close(os.open('/dev/tty', os.O_RDWR)), 'allowed')[1])
check('/proc/kcore', reads('/proc/kcore'))
check('/proc/sysrq-trigger', writes('/proc/sysrq-trigger'))
check('/proc/sys/kernel/core_pattern', writes('/proc/sys/kernel/core_pattern'))
check('/proc/sys/kernel/modprobe', writes('/proc/sys/kernel/modprobe'))
check('/sys/kernel/uevent_helper', writes('/sys/kernel/uevent_helper'))
check('/sys/fs/cgroup/cgroup.procs', writes('/sys/fs/cgroup/cgroup.procs'))
check('/dev/mem', reads('/dev/mem'))
# The ports of the guest's protocol, which only its init opens.
for port in ['/dev/vport0p1', '/dev/vport0p2']:
    check(port, lambda port=port: (os.close(os.open(port, os.O_RDWR)), 'allowed')[1])
check('mknod a device', lambda: (os.mknod('/tmp/probe-null', 0o20600, os.makedev(1, 3)), os.unlink('/tmp/probe-null'), 'allowed')[2])
check('/proc/keys', lambda: (lambda text: f'{len(text)} bytes')(open('/proc/keys').read()) if os.path.exists('/proc/keys') else 'absent')
results['devices'] = sorted(os.listdir('/dev'))


# The devices this user can open, for reading or for writing, without making one its terminal.
def openable():
    found = []
    for name in sorted(os.listdir('/dev')):
        path = f'/dev/{name}'
        if not os.path.exists(path) or not stat.S_ISCHR(os.stat(path).st_mode):
            continue
        for mode, flag in [('r', os.O_RDONLY), ('w', os.O_WRONLY)]:
            try:
                os.close(os.open(path, flag | os.O_NONBLOCK | os.O_NOCTTY))
                found.append(f'{name}:{mode}')
            except OSError:
                pass
    return found


check('devices opened', openable)
with open('/proc/self/status') as f:
    status = {line.split(':')[0]: line.split(':', 1)[1].strip() for line in f}
for field in ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb', 'NoNewPrivs', 'Seccomp']:
    results[field] = status.get(field)
results['uid'] = os.getuid()
results['modules loaded'] = sorted(modules() - loaded_before)

print(json.dumps(results))
