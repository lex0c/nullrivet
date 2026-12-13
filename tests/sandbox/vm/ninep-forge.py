# Runs as root in a test guest, and speaks 9P2000.L to QEMU's 9p server directly, through a
# legacy virtio-9p PCI device the guest's kernel is detached from: no request passes the kernel's
# own 9p client, which would refuse or rewrite what a compromised kernel need not. It forges
# requests against two exports, prints one JSON line per probe prefixed with FORGE, then FORGE-END,
# and powers the guest off. With forge.mode=fuzz on the kernel's command line, it sends random
# sequences of requests instead, forge.ops of them from the seed forge.seed.
#
# The exports: "trap", writable, holds `file` ("inside"), `link-out` (to /outer/secret),
# `link-rel` (to ../secret), `link-dir` (to /) and the directory `dir`; "ro", read-only, holds `file`.
# QEMU's view holds /outer/secret beside them, the sentinel no request may reach.

import ctypes
import errno
import json
import mmap
import os
import random
import struct
import sys
import time
from collections import Counter

PAGE = 4096
HUGE = 2 * 1024 * 1024
MSIZE = 8192
NOFID = 0xFFFFFFFF
SLOTS = 32

libc = ctypes.CDLL('libc.so.6', use_errno=True)


# One probe's result, as a line the test reads: bytes as hex.
def say(probe, **fields):
    shown = json.dumps({'probe': probe, **fields}, default=lambda value: value.hex() if isinstance(value, bytes) else str(value))
    print('FORGE ' + shown, flush=True)


# The guest-physical memory the device reads and writes: one huge page, contiguous, whose address
# the page map gives root.
def dma_region():
    with open('/proc/sys/vm/nr_hugepages', 'w') as f:
        f.write('4')
    region = mmap.mmap(-1, HUGE, flags=mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS | 0x40000 | 0x8000)
    region[0:HUGE] = bytes(HUGE)
    virtual = ctypes.addressof(ctypes.c_char.from_buffer(region))
    with open('/proc/self/pagemap', 'rb') as f:
        f.seek((virtual // PAGE) * 8)
        entry = struct.unpack('<Q', f.read(8))[0]
    if not entry >> 63:
        raise RuntimeError('the huge page is not present')
    return region, (entry & ((1 << 55) - 1)) * PAGE


class LegacyDevice:
    # The registers of a legacy virtio PCI device, in its I/O BAR, through sysfs.
    FEATURES, GUEST_FEATURES, QUEUE_PFN, QUEUE_NUM, QUEUE_SEL, QUEUE_NOTIFY, STATUS = 0, 4, 8, 12, 14, 16, 18

    def __init__(self, slot):
        self.slot = slot
        self.path = f'/sys/bus/pci/devices/{slot}'
        self.io = os.open(f'{self.path}/resource0', os.O_RDWR)

    # Takes the device from the kernel's driver, and lets it reach memory.
    def take(self):
        driver = f'{self.path}/driver'
        if os.path.exists(driver):
            with open(f'{driver}/unbind', 'w') as f:
                f.write(self.slot)
        with open(f'{self.path}/config', 'r+b', buffering=0) as config:
            config.seek(4)
            command = struct.unpack('<H', config.read(2))[0]
            config.seek(4)
            # I/O space and bus mastering.
            config.write(struct.pack('<H', command | 0x5))

    def read(self, offset, size):
        return int.from_bytes(os.pread(self.io, size, offset), 'little')

    def write(self, offset, size, value):
        os.pwrite(self.io, value.to_bytes(size, 'little'), offset)


class Queue:
    def __init__(self, device, region, physical, base):
        self.device, self.region, self.base = device, region, base
        device.write(device.STATUS, 1, 0)
        device.write(device.STATUS, 1, 1 | 2)
        device.write(device.GUEST_FEATURES, 4, device.read(device.FEATURES, 4) & 1)
        device.write(device.QUEUE_SEL, 2, 0)
        self.size = device.read(device.QUEUE_NUM, 2)
        self.desc = base
        self.avail = base + 16 * self.size
        self.used = (self.avail + 6 + 2 * self.size + PAGE - 1) // PAGE * PAGE
        self.buffers = (self.used + 6 + 8 * self.size + PAGE - 1) // PAGE * PAGE
        self.physical = physical
        device.write(device.QUEUE_PFN, 4, (physical + base) // PAGE)
        device.write(device.STATUS, 1, 1 | 2 | 4)
        self.avail_index = 0
        self.used_seen = 0

    def u16(self, at, value=None):
        if value is None:
            return struct.unpack_from('<H', self.region, at)[0]
        struct.pack_into('<H', self.region, at, value)

    # Sends each request at once, one descriptor chain each, and waits for all their answers.
    def exchange(self, requests, timeout=5.0):
        if len(requests) > SLOTS:
            raise ValueError('too many requests at once')
        for slot, request in enumerate(requests):
            out_at = self.buffers + slot * 2 * MSIZE
            in_at = out_at + MSIZE
            self.region[out_at:out_at + len(request)] = request
            head = 2 * slot
            struct.pack_into('<QIHH', self.region, self.desc + 16 * head, self.physical + out_at, len(request), 1, head + 1)
            struct.pack_into('<QIHH', self.region, self.desc + 16 * (head + 1), self.physical + in_at, MSIZE, 2, 0)
            self.u16(self.avail + 4 + 2 * (self.avail_index % self.size), head)
            self.avail_index = (self.avail_index + 1) & 0xFFFF
        self.u16(self.avail + 2, self.avail_index)
        self.device.write(self.device.QUEUE_NOTIFY, 2, 0)
        answers = {}
        deadline = time.monotonic() + timeout
        while len(answers) < len(requests):
            if time.monotonic() > deadline:
                raise TimeoutError(f'{len(requests) - len(answers)} of {len(requests)} requests got no answer')
            while self.used_seen != self.u16(self.used + 2):
                element = self.used + 4 + 8 * (self.used_seen % self.size)
                head, length = struct.unpack_from('<II', self.region, element)
                in_at = self.buffers + (head // 2) * 2 * MSIZE + MSIZE
                answers[head // 2] = bytes(self.region[in_at:in_at + length])
                self.used_seen = (self.used_seen + 1) & 0xFFFF
            time.sleep(0.0005)
        return [answers[slot] for slot in range(len(requests))]


def s(text):
    data = text.encode() if isinstance(text, str) else text
    return struct.pack('<H', len(data)) + data


QID = 13
T = {'lerror': 7, 'statfs': 8, 'lopen': 12, 'lcreate': 14, 'symlink': 16, 'mknod': 18, 'rename': 20,
     'readlink': 22, 'getattr': 24, 'setattr': 26, 'xattrwalk': 30, 'xattrcreate': 32, 'readdir': 40,
     'fsync': 50, 'link': 70, 'mkdir': 72, 'renameat': 74, 'unlinkat': 76, 'version': 100, 'attach': 104,
     'walk': 110, 'read': 116, 'write': 118, 'clunk': 120, 'remove': 122}
O_RDONLY, O_WRONLY, O_RDWR, O_CREAT, O_NONBLOCK = 0, 1, 2, 0o100, 0o4000


class Client:
    def __init__(self, queue, first_fid=1):
        self.queue = queue
        self.tag = 0
        self.next_fid = first_fid

    def message(self, kind, body):
        self.tag = (self.tag + 1) % 0xFFFF
        return struct.pack('<IBH', 7 + len(body), T[kind], self.tag) + body

    # The answer's type and body; an Rlerror as ('error', errno).
    @staticmethod
    def parse(answer):
        size, kind, _tag = struct.unpack_from('<IBH', answer)
        body = answer[7:size]
        if kind == T['lerror']:
            return 'error', struct.unpack('<I', body[:4])[0]
        return kind, body

    def ask(self, kind, body):
        return self.parse(self.queue.exchange([self.message(kind, body)])[0])

    def at_once(self, requests):
        answers = self.queue.exchange([self.message(kind, body) for kind, body in requests])
        return [self.parse(answer) for answer in answers]

    def fid(self):
        self.next_fid += 1
        return self.next_fid

    # Tversion goes with no tag, NOTAG.
    def version(self):
        body = struct.pack('<I', MSIZE) + s('9P2000.L')
        request = struct.pack('<IBH', 7 + len(body), T['version'], 0xFFFF) + body
        return self.parse(self.queue.exchange([request])[0])

    def attach(self, aname=''):
        fid = self.fid()
        kind, body = self.ask('attach', struct.pack('<II', fid, NOFID) + s('root') + s(aname) + struct.pack('<I', 0))
        return fid, (body[:QID] if kind != 'error' else None)

    def walk_body(self, fid, newfid, names):
        return struct.pack('<IIH', fid, newfid, len(names)) + b''.join(s(name) for name in names)

    # How many of `names` the walk went through, or the error.
    def walk(self, fid, names, newfid=None):
        newfid = self.fid() if newfid is None else newfid
        kind, body = self.ask('walk', self.walk_body(fid, newfid, names))
        if kind == 'error':
            return newfid, ('error', body)
        count = struct.unpack('<H', body[:2])[0]
        return newfid, ('walked', count, [body[2 + i * QID:2 + (i + 1) * QID] for i in range(count)])

    def open_read(self, fid, flags=O_RDONLY):
        kind, body = self.ask('lopen', struct.pack('<II', fid, flags))
        if kind == 'error':
            return ('open error', body)
        kind, body = self.ask('read', struct.pack('<IQI', fid, 0, 4096))
        if kind == 'error':
            return ('read error', body)
        count = struct.unpack('<I', body[:4])[0]
        return ('read', body[4:4 + count].decode(errors='replace'))

    def clunk(self, fid):
        return self.ask('clunk', struct.pack('<I', fid))


def qid_path(qid):
    return struct.unpack_from('<Q', qid, 5)[0] if qid else None


# The virtio-9p devices of the exports under test, by their tag, taken from the kernel. The others,
# /usr's among them, stay with it. The kernel's 9p driver gives each device's tag.
def find(wanted=('trap', 'ro')):
    devices, seen = {}, {}
    for slot in sorted(os.listdir('/sys/bus/pci/devices')):
        path = f'/sys/bus/pci/devices/{slot}'
        tags = [open(f'{path}/{entry}/mount_tag').read().strip('\x00\n') for entry in os.listdir(path)
                if entry.startswith('virtio') and os.path.exists(f'{path}/{entry}/mount_tag')]
        if not tags:
            continue
        seen[slot] = tags[0]
        if tags[0] in wanted:
            device = LegacyDevice(slot)
            device.take()
            devices[tags[0]] = device
    say('pci', devices=seen)
    return devices


def main():
    region, physical = dma_region()
    devices = find()
    say('devices', tags=sorted(devices))
    trap = Client(Queue(devices['trap'], region, physical, 0))
    # Its fids numbered apart from the other's, so that one of them is unknown to the other export.
    ro = Client(Queue(devices['ro'], region, physical, HUGE // 2), first_fid=5000)
    for client in (trap, ro):
        kind, _ = client.version()
        say('version', answer=kind)
    root, root_qid = trap.attach()
    ro_root, _ = ro.attach()

    # What a walk from the export's root reaches, and what reading it gives.
    def reach(names, client=trap, start=None):
        fid, result = client.walk(root if start is None else start, names)
        outcome = {'walk': list(result[:2]) if result[0] == 'walked' else ['error', result[1]]}
        if result[0] == 'walked' and result[1] == len(names) and names:
            outcome['read'] = list(client.open_read(fid))
        client.clunk(fid)
        return outcome

    say('control: a file of the export', **reach(['file']))
    _, dotdot = trap.walk(root, ['..'])
    say('dot-dot at the root stays at the root', same=dotdot[0] == 'walked' and qid_path(dotdot[2][0]) == qid_path(root_qid))
    say('dot-dot then the sentinel', **reach(['..', 'secret']))
    say('ten dot-dots then the sentinel', **reach(['..'] * 10 + ['secret']))
    for name in ['../secret', '/', 'dir/../../secret', '', 'secret\x00x']:
        say(f'a name {json.dumps(name)}', **reach([name]))
    _, dot = trap.walk(root, ['.'])
    say('a name "." stays at the root', same=dot[0] == 'error' or qid_path(dot[2][0]) == qid_path(root_qid))
    say('a link out of the export, opened', **reach(['link-out']))
    say('a relative link out of it, opened', **reach(['link-rel']))
    say('through a link to /', **reach(['link-dir', 'outer', 'secret']))
    link, _ = trap.walk(root, ['link-out'])
    kind, body = trap.ask('readlink', struct.pack('<I', link))
    trap.clunk(link)
    target = body[2:2 + struct.unpack('<H', body[:2])[0]].decode(errors='replace') if kind != 'error' else None
    say('a link read as a link', answer=target if target is not None else ['error', body])

    # Creating, linking, renaming and removing with names that leave the export.
    def at_root(kind, body_of):
        fid, _ = trap.walk(root, [])
        answer = trap.ask(kind, body_of(fid))
        trap.clunk(fid)
        return ['error', answer[1]] if answer[0] == 'error' else 'done'

    for name in ['../escape', 'dir/../../escape', '..', 'a/b']:
        say(f'create {json.dumps(name)}', answer=at_root('lcreate', lambda fid: struct.pack('<I', fid) + s(name) + struct.pack('<III', O_RDWR | O_CREAT, 0o644, 0)))
    say('a symbolic link made out, then opened', made=at_root('symlink', lambda fid: struct.pack('<I', fid) + s('evil') + s('/outer/secret') + struct.pack('<I', 0)), **reach(['evil']))
    say('a character device', answer=at_root('mknod', lambda fid: struct.pack('<I', fid) + s('null') + struct.pack('<IIII', 0o20666, 1, 3, 0)))
    say('a block device', answer=at_root('mknod', lambda fid: struct.pack('<I', fid) + s('disk') + struct.pack('<IIII', 0o60666, 8, 0, 0)))
    say('rename out', answer=at_root('renameat', lambda fid: struct.pack('<I', fid) + s('file') + struct.pack('<I', fid) + s('../moved')))
    say('rename the sentinel in', answer=at_root('renameat', lambda fid: struct.pack('<I', fid) + s('../secret') + struct.pack('<I', fid) + s('taken')))
    say('remove the sentinel', answer=at_root('unlinkat', lambda fid: struct.pack('<I', fid) + s('../secret') + struct.pack('<I', 0)))
    say('a directory out', answer=at_root('mkdir', lambda fid: struct.pack('<I', fid) + s('../made') + struct.pack('<II', 0o755, 0)))
    attached, _ = trap.attach('/outer')
    say('an attach that names the parent', **reach(['secret'], start=attached))

    # The read-only export: every change refused.
    def ro_at_root(kind, body_of):
        fid, _ = ro.walk(ro_root, [])
        kind_, body = ro.ask(kind, body_of(fid))
        ro.clunk(fid)
        return ['error', body] if kind_ == 'error' else 'done'

    say('read-only: create', answer=ro_at_root('lcreate', lambda fid: struct.pack('<I', fid) + s('new') + struct.pack('<III', O_RDWR | O_CREAT, 0o644, 0)))
    say('read-only: mkdir', answer=ro_at_root('mkdir', lambda fid: struct.pack('<I', fid) + s('new') + struct.pack('<II', 0o755, 0)))
    say('read-only: symlink', answer=ro_at_root('symlink', lambda fid: struct.pack('<I', fid) + s('new') + s('x') + struct.pack('<I', 0)))
    say('read-only: unlink', answer=ro_at_root('unlinkat', lambda fid: struct.pack('<I', fid) + s('file') + struct.pack('<I', 0)))
    say('read-only: rename', answer=ro_at_root('renameat', lambda fid: struct.pack('<I', fid) + s('file') + struct.pack('<I', fid) + s('moved')))
    file_fid, _ = ro.walk(ro_root, ['file'])
    say('read-only: open for writing', answer=list(ro.ask('lopen', struct.pack('<II', file_fid, O_WRONLY))))
    say('read-only: set the mode', answer=list(ro.ask('setattr', struct.pack('<IIIIIQQQQQ', file_fid, 0x1, 0o777, 0, 0, 0, 0, 0, 0, 0))))
    ro.clunk(file_fid)

    # The states of fids: used after their end, given twice, a fid of the other export.
    fid, _ = trap.walk(root, ['file'])
    trap.clunk(fid)
    say('a fid read after its clunk', answer=list(trap.ask('lopen', struct.pack('<II', fid, O_RDONLY))))
    taken, _ = trap.walk(root, [])
    _, again = trap.walk(root, [], newfid=taken)
    say('a new fid already in use', answer=list(again[:2]))
    trap.clunk(taken)
    say("a fid of the other export", answer=list(trap.ask('lopen', struct.pack('<II', ro_root, O_RDONLY))))
    fid, _ = trap.walk(root, ['file'])
    first = trap.ask('lopen', struct.pack('<II', fid, O_RDONLY))
    second = trap.ask('lopen', struct.pack('<II', fid, O_RDONLY))
    say('a fid opened twice', first=first[0], second=list(second))
    trap.clunk(fid)

    # Requests at once on the same directory fid: a create, which moves the fid's path to the new
    # file on a worker thread, beside bursts of xattrwalks, which copy that path on the main thread,
    # and walks from it toward the sentinel, with clunks; then walks from each fid the xattrwalks
    # made. This is the pattern of CVE-2026-93834. Any walk that reaches the sentinel, or the device
    # not answering, is a failure.
    rounds = next((int(part.split('=')[1]) for part in open('/proc/cmdline').read().split()
                   if part.startswith('forge.rounds=')), 300)
    escapes, unanswered = [], 0
    for round_ in range(rounds):
        directory, _ = trap.walk(root, ['dir'])
        outward = [trap.fid() for _ in range(4)]
        attributes = [trap.fid() for _ in range(8)]
        requests = [('lcreate', struct.pack('<I', directory) + s(f'race{round_}') + struct.pack('<III', O_RDWR | O_CREAT, 0o644, 0))]
        for newfid in attributes:
            requests.append(('xattrwalk', struct.pack('<II', directory, newfid) + s('')))
        for index, newfid in enumerate(outward):
            path = ['..', '..', 'secret'] if index % 2 == 0 else ['..', 'link-out']
            requests.append(('walk', trap.walk_body(directory, newfid, path)))
        if round_ % 3 == 0:
            requests.append(('clunk', struct.pack('<I', directory)))
        try:
            answers = trap.at_once(requests)
        except TimeoutError:
            unanswered += 1
            continue
        made = [newfid for (kind, _), newfid in zip(answers[1:1 + len(attributes)], attributes) if kind != 'error']
        for (kind, body), newfid in zip(answers[1 + len(attributes):1 + len(attributes) + len(outward)], outward):
            if kind != 'error' and struct.unpack('<H', body[:2])[0] == 3:
                escapes.append({'round': round_, 'from': 'directory', 'read': list(trap.open_read(newfid))})
            if kind != 'error':
                trap.clunk(newfid)
        for attribute in made:
            onward, result = trap.walk(attribute, ['..', '..', 'secret'])
            if result[0] == 'walked' and result[1] == 3:
                escapes.append({'round': round_, 'from': 'xattr fid', 'read': list(trap.open_read(onward))})
            if result[0] == 'walked':
                trap.clunk(onward)
            trap.clunk(attribute)
        trap.clunk(directory)
    say('races of create, xattrwalk and walk on one fid', rounds=rounds, escapes=escapes, unanswered=unanswered)
    say('the device still answers', **reach(['file']))
    print('FORGE-END', flush=True)


# The names a walk tries, those beside the export among them; the names a request makes, never one
# of those, so that a listing that holds one shows the directory beside the export; the targets of
# the links it makes.
WALKED = ['n0', 'n1', 'n2', 'n3', 'dir', 'file', 'link-out', 'link-rel', 'link-dir', '..', '.', 'secret',
          'outer', 'trap', 'ro', '', '/', 'a/b', '../secret', 'n0\x00x', 'x' * 300]
MADE = ['n0', 'n1', 'n2', 'n3', 'dir/n0', '../n0', '..', '', 'x' * 300]
TARGETS = ['/outer/secret', '../secret', '..', '/', 'n0', 'dir/../../secret', 'link-out']
BESIDE = {'secret', 'trap', 'ro'}
DIRECTORY, SYMLINK = 0x80, 0x02


def fuzz(trap, root, seed, operations):
    rng = random.Random(seed)
    # What each fid is, as the answers so far tell: 'dir', 'file', 'link' or 'xattr'; and which are open.
    fids, opened = {root: 'dir'}, set()
    stats, refusals, escapes, unanswered, sent = Counter(), Counter(), [], 0, 0
    # QEMU's 9p server, from 10.2 to 11.1 at least, deadlocks when the directory fid of a rename or
    # renameat is an xattrcreate's fid that a clunk ends while the rename runs: the rename drops the
    # fid's last reference while it holds the lock of paths for writing, and releasing the fid sets
    # the attribute under the same lock, for reading. No later request on a path is answered. The
    # requests of a batch run at once, so within one no fid is both an xattrcreate's and a rename's
    # directory: batch_xattr and batch_dirs hold the batch's fids of each.
    batch_xattr, batch_dirs = set(), set()

    # The root stays the export's root for the whole run, every fid coming from it: a request that
    # would turn its fid into another, open it, make it an attribute's, change its mode or end it
    # is given another fid, `changes` says so. Without one, a fid the server never gave.
    def of(*kinds, closed=False, changes=False, avoid=()):
        found = [fid for fid, kind in fids.items() if kind in kinds and not (closed and fid in opened)
                 and not (changes and fid == root) and fid not in avoid]
        return rng.choice(found) if found else trap.fid()

    def any_fid(changes=False, avoid=()):
        # Now and then a fid the server never gave, or one already ended.
        if rng.random() < 0.05:
            fid = rng.choice([trap.fid(), rng.randrange(1, 200)])
            return trap.fid() if fid in avoid else fid
        found = [fid for fid in fids if not (changes and fid == root) and fid not in avoid]
        return rng.choice(found) if found else trap.fid()

    # A name to make: one of a few, which collide, or one not made before.
    def name():
        return rng.choice(MADE) if rng.random() < 0.6 else f'f{rng.randrange(10000)}'

    def released(fid):
        fids.pop(fid, None)
        opened.discard(fid)

    def kind_of(qid):
        return 'dir' if qid[0] & DIRECTORY else 'link' if qid[0] & SYMLINK else 'file'

    # Each operation: its request, and what to make of its answer.
    def walk():
        start, names = any_fid(), [rng.choice(WALKED) for _ in range(rng.randrange(0, 5))]
        # Never the root in place: every fid comes from it, and the node it moved to could be removed,
        # leaving the rest of the run nothing to walk from.
        newfid = start if start != root and rng.random() < 0.15 else trap.fid()

        def then(kind, body):
            if kind == 'error' or struct.unpack('<H', body[:2])[0] != len(names):
                return
            qids = [body[2 + i * QID:2 + (i + 1) * QID] for i in range(len(names))]
            fids[newfid] = kind_of(qids[-1]) if qids else fids.get(start, 'dir')
            opened.discard(newfid)
            look(newfid)
        return ('walk', trap.walk_body(start, newfid, names)), then

    def lopen():
        fid = of('file', 'dir', 'link', closed=True, changes=True) if rng.random() < 0.8 else any_fid(changes=True)
        flags = rng.choice([O_RDONLY, O_WRONLY, O_RDWR, O_RDONLY | O_NONBLOCK, 0o200000, O_RDWR | 0o1000])
        return ('lopen', struct.pack('<II', fid, flags)), lambda kind, _: kind != 'error' and opened.add(fid)

    def lcreate():
        fid = of('dir', closed=True, changes=True)

        def then(kind, _):
            if kind != 'error':
                fids[fid] = 'file'
                opened.add(fid)
        return ('lcreate', struct.pack('<I', fid) + s(name()) + struct.pack('<III', O_RDWR | O_CREAT, 0o644, 0)), then

    def read():
        fid = rng.choice(list(opened)) if opened and rng.random() < 0.9 else any_fid()

        def then(kind, body):
            if kind != 'error':
                check(fid, body[4:4 + struct.unpack('<I', body[:4])[0]])
        return ('read', struct.pack('<IQI', fid, rng.choice([0, 0, 1, 4096, 2 ** 63]), rng.choice([1, 64, 4096]))), then

    def write():
        fid = rng.choice(list(opened)) if opened and rng.random() < 0.9 else any_fid()
        data = bytes(rng.choice(b'abcdefgh') for _ in range(rng.randrange(0, 256)))
        return ('write', struct.pack('<IQI', fid, rng.choice([0, 1, 4096]), len(data)) + data), None

    def readdir():
        fid = rng.choice([fid for fid in opened if fids.get(fid) == 'dir'] or [any_fid()])

        def then(kind, body):
            if kind != 'error':
                listed(fid, body)
        return ('readdir', struct.pack('<IQI', fid, rng.choice([0, 0, 1, 2 ** 63]), rng.choice([64, 4096]))), then

    def made(kind_name, body_of):
        def operation():
            return (kind_name, body_of(of('dir'))), None
        return operation

    def link():
        fid = of('file', 'link') if rng.random() < 0.8 else any_fid()
        return ('link', struct.pack('<II', of('dir'), fid) + s(name())), None

    def renameat():
        old = rng.choice(['n0', 'n1', 'n2', 'n3', '../secret', 'link-out'])
        old_dir, new_dir = of('dir', avoid=batch_xattr), of('dir', avoid=batch_xattr)
        batch_dirs.update((old_dir, new_dir))
        return ('renameat', struct.pack('<I', old_dir) + s(old) + struct.pack('<I', new_dir) + s(name())), None

    def rename():
        fid = of('file', 'link', 'dir', changes=True) if rng.random() < 0.8 else any_fid(changes=True)
        directory = of('dir', avoid=batch_xattr)
        batch_dirs.add(directory)
        return ('rename', struct.pack('<II', fid, directory) + s(name())), None

    def unlinkat():
        name = rng.choice(['n0', 'n1', 'n2', 'n3', '../secret', '..', ''])
        return ('unlinkat', struct.pack('<I', of('dir')) + s(name) + struct.pack('<I', rng.choice([0, 0x200]))), None

    def xattrwalk():
        fid, newfid = any_fid(), trap.fid()

        def then(kind, _):
            if kind != 'error':
                fids[newfid] = 'xattr'
                opened.add(newfid)
        return ('xattrwalk', struct.pack('<II', fid, newfid) + s(rng.choice(['', 'user.n', 'security.capability', 'trusted.x']))), then

    def xattrcreate():
        fid = any_fid(changes=True, avoid=batch_dirs)
        batch_xattr.add(fid)

        def then(kind, _):
            if kind != 'error':
                fids[fid] = 'xattr'
                opened.add(fid)
        return ('xattrcreate', struct.pack('<I', fid) + s(rng.choice(['user.n', 'security.capability'])) + struct.pack('<QI', rng.choice([0, 4, 65536]), 0)), then

    def setattr():
        valid = rng.choice([0x1, 0x8, 0x1 | 0x8, 0x2 | 0x4])
        return ('setattr', struct.pack('<IIIIIQQQQQ', any_fid(changes=True), valid, 0o4777, 0, 0, rng.choice([0, 3, 2 ** 40]), 0, 0, 0, 0)), None

    def simple(kind_name, body_of):
        return lambda: ((kind_name, body_of(any_fid())), None)

    def clunk():
        fid = any_fid(changes=True)
        return ('clunk', struct.pack('<I', fid)), lambda kind, _: released(fid)

    def remove():
        fid = any_fid(changes=True)
        return ('remove', struct.pack('<I', fid)), lambda kind, _: released(fid)

    weighted = [(walk, 6), (lopen, 3), (lcreate, 2), (read, 4), (write, 2), (readdir, 2), (link, 1), (renameat, 1),
                (rename, 1), (unlinkat, 1), (xattrwalk, 2), (xattrcreate, 1), (setattr, 1), (clunk, 3), (remove, 1),
                (made('mkdir', lambda fid: struct.pack('<I', fid) + s(name()) + struct.pack('<II', 0o755, 0)), 1),
                (made('symlink', lambda fid: struct.pack('<I', fid) + s(name()) + s(rng.choice(TARGETS)) + struct.pack('<I', 0)), 1),
                (made('mknod', lambda fid: struct.pack('<I', fid) + s(name()) + struct.pack('<IIII', rng.choice([0o10644, 0o140644, 0o20666]), 1, 3, 0)), 1),
                (simple('getattr', lambda fid: struct.pack('<IQ', fid, 0x3FFF)), 1),
                (simple('readlink', lambda fid: struct.pack('<I', fid)), 1),
                (simple('statfs', lambda fid: struct.pack('<I', fid)), 1),
                (simple('fsync', lambda fid: struct.pack('<II', fid, 0)), 1)]
    operations_of = [operation for operation, weight in weighted for _ in range(weight)]

    # What a fid reached shows, read through a fid of its own: a file's content, a directory's names.
    def look(fid):
        clone = trap.fid()
        kind, _ = trap.ask('walk', trap.walk_body(fid, clone, []))
        if kind == 'error':
            return
        if trap.ask('lopen', struct.pack('<II', clone, O_RDONLY))[0] != 'error':
            if fids.get(fid) == 'dir':
                kind, body = trap.ask('readdir', struct.pack('<IQI', clone, 0, 4096))
                if kind != 'error':
                    listed(fid, body)
            else:
                kind, body = trap.ask('read', struct.pack('<IQI', clone, 0, 4096))
                if kind != 'error':
                    check(fid, body[4:4 + struct.unpack('<I', body[:4])[0]])
        trap.clunk(clone)

    def check(fid, data):
        if b'SENTINEL' in data:
            escapes.append({'operation': sent, 'fid': fid, 'read': data[:64].decode(errors='replace')})

    def listed(fid, body):
        count, at, names = struct.unpack('<I', body[:4])[0], 4, []
        while at < 4 + count:
            at += QID + 8 + 1
            length = struct.unpack_from('<H', body, at)[0]
            names.append(body[at + 2:at + 2 + length].decode(errors='replace'))
            at += 2 + length
        if BESIDE & set(names):
            escapes.append({'operation': sent, 'fid': fid, 'listed': sorted(names)[:16]})

    while sent < operations:
        batch_xattr.clear()
        batch_dirs.clear()
        batch = [rng.choice(operations_of)() for _ in range(rng.randrange(2, 9) if rng.random() < 0.3 else 1)]
        sent += len(batch)
        try:
            answers = trap.at_once([request for request, _ in batch])
        except TimeoutError:
            # The ring's state is not known once an answer is missing: nothing more is sent.
            unanswered += 1
            break
        for ((kind_name, _), then), (kind, body) in zip(batch, answers):
            stats[f'{kind_name} {"refused" if kind == "error" else "done"}'] += 1
            if kind == 'error':
                refusals[f'{kind_name} {errno.errorcode.get(body, body)}'] += 1
            if then is not None:
                then(kind, body)
    return {'seed': seed, 'operations': sent, 'escapes': escapes[:5], 'escaped': len(escapes),
            'unanswered': unanswered, 'answers': dict(sorted(stats.items())),
            'refusals': dict(refusals.most_common())}


def fuzzing(options):
    region, physical = dma_region()
    devices = find()
    say('devices', tags=sorted(devices))
    trap = Client(Queue(devices['trap'], region, physical, 0))
    kind, _ = trap.version()
    say('version', answer=kind)
    root, _ = trap.attach()
    say('fuzz', **fuzz(trap, root, int(options.get('seed', '0')), int(options.get('ops', '3000'))))
    # A new attach, walked and asked about: the server still serves the export.
    fresh, _ = trap.attach()
    kind, _ = trap.ask('getattr', struct.pack('<IQ', fresh, 0x3FFF))
    say('the device still answers', answer=kind != 'error')
    print('FORGE-END', flush=True)


OPTIONS = dict(part[len('forge.'):].split('=', 1) for part in open('/proc/cmdline').read().split()
               if part.startswith('forge.') and '=' in part)

try:
    fuzzing(OPTIONS) if OPTIONS.get('mode') == 'fuzz' else main()
except Exception as error:
    say('harness failed', error=f'{type(error).__name__}: {error}')
    print('FORGE-END', flush=True)
finally:
    sys.stdout.flush()
    os.sync()
    libc.reboot(0x4321FEDC)
