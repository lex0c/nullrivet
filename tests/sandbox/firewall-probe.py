# Runs as root of new user and network namespaces, for the firewall's differential test. A dummy
# interface holds the default routes, so that every packet to an address off the namespace reaches
# the output hook and then vanishes. A table after the scope's, at a later priority, records each
# packet the scope let through in sets, and drops it: what the sets hold after a probe is what the
# scope accepted.
#
# It reads one JSON request per line: {"install": [scripts]} applies each with nft -f;
# {"probe": [[family, address, protocol, port], ...]} sends one packet to each and answers with what
# the sets hold.

import json
import os
import socket
import subprocess
import sys
import tempfile
import time

NFT, IP = sys.argv[1], sys.argv[2]
SETS = ['tcp4', 'udp4', 'echo4', 'tcp6', 'udp6', 'echo6']

OBSERVE = """table inet observe {
  set tcp4 { type ipv4_addr . inet_service; flags dynamic; size 65536; }
  set udp4 { type ipv4_addr . inet_service; flags dynamic; size 65536; }
  set echo4 { type ipv4_addr; flags dynamic; size 65536; }
  set tcp6 { type ipv6_addr . inet_service; flags dynamic; size 65536; }
  set udp6 { type ipv6_addr . inet_service; flags dynamic; size 65536; }
  set echo6 { type ipv6_addr; flags dynamic; size 65536; }
  chain output {
    type filter hook output priority 100; policy accept;
    oif "lo" accept
    meta nfproto ipv4 meta l4proto tcp add @tcp4 { ip daddr . tcp dport } drop
    meta nfproto ipv4 meta l4proto udp add @udp4 { ip daddr . udp dport } drop
    icmp type echo-request add @echo4 { ip daddr } drop
    meta nfproto ipv6 meta l4proto tcp add @tcp6 { ip6 daddr . tcp dport } drop
    meta nfproto ipv6 meta l4proto udp add @udp6 { ip6 daddr . udp dport } drop
    icmpv6 type echo-request add @echo6 { ip6 daddr } drop
    drop
  }
}
"""


def run(*args):
    subprocess.run(args, check=True, capture_output=True)


def nft(text):
    with tempfile.NamedTemporaryFile('w', suffix='.nft', delete=False) as script:
        script.write(text)
    try:
        return subprocess.run([NFT, '-f', script.name], capture_output=True, text=True)
    finally:
        os.unlink(script.name)


def elements(name):
    listed = json.loads(subprocess.run([NFT, '-j', 'list', 'set', 'inet', 'observe', name],
                                       capture_output=True, text=True, check=True).stdout)
    found = []
    for item in listed['nftables']:
        for element in item.get('set', {}).get('elem', []):
            value = element['elem']['val'] if isinstance(element, dict) and 'elem' in element else element
            found.append(value['concat'] if isinstance(value, dict) else [value])
    return found


def send(family, address, protocol, port):
    domain = socket.AF_INET if family == 4 else socket.AF_INET6
    try:
        if protocol == 'tcp':
            connection = socket.socket(domain, socket.SOCK_STREAM)
            connection.setblocking(False)
            connection.connect_ex((address, port))
            return connection
        if protocol == 'udp':
            with socket.socket(domain, socket.SOCK_DGRAM) as datagram:
                datagram.sendto(b'x', (address, port))
            return None
        kind = socket.IPPROTO_ICMP if family == 4 else socket.IPPROTO_ICMPV6
        with socket.socket(domain, socket.SOCK_DGRAM, kind) as echo:
            echo.sendto(bytes([8 if family == 4 else 128, 0, 0, 0, 0, 0, 0, 1]) + b'probe', (address, 0))
    except OSError:
        # Refused on its way out, as the scope's rejection makes it.
        pass
    return None


run(IP, 'link', 'set', 'lo', 'up')
run(IP, 'link', 'add', 'd0', 'type', 'dummy')
run(IP, 'link', 'set', 'd0', 'up')
run(IP, 'addr', 'add', '10.99.0.1/32', 'dev', 'd0')
run(IP, 'route', 'add', 'default', 'dev', 'd0')
run(IP, '-6', 'addr', 'add', 'fd99::1/128', 'dev', 'd0', 'nodad')
run(IP, '-6', 'route', 'add', 'default', 'dev', 'd0')
with open('/proc/sys/net/ipv4/ping_group_range', 'w') as range_:
    # Only the namespace's mapped group: a range past it is refused.
    range_.write('0 0')
made = nft(OBSERVE)
print(json.dumps({'ready': made.returncode == 0, 'error': made.stderr}), flush=True)

for line in sys.stdin:
    request = json.loads(line)
    if 'install' in request:
        errors = [result.stderr for result in (nft(script) for script in request['install']) if result.returncode != 0]
        print(json.dumps({'errors': errors}), flush=True)
    elif 'probe' in request:
        for name in SETS:
            subprocess.run([NFT, 'flush', 'set', 'inet', 'observe', name], check=True)
        open_ = [send(*destination) for destination in request['probe']]
        time.sleep(0.2)
        for connection in open_:
            if connection is not None:
                connection.close()
        print(json.dumps({'seen': {name: elements(name) for name in SETS}}), flush=True)
