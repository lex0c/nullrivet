#!/usr/bin/env bash
# Boots a distribution's cloud image under KVM, copies this repository and the Bun that runs this
# script into it, and runs a command there in the repository, as an unprivileged user with a login
# session: for the sandbox tests on the kernels, systemd, Bubblewrap, passt and security modules of
# distributions the CI's runners do not run.
#
# Of the repository it copies the files git tracks or would track, as the working tree has them:
# changes not committed are tested, and nothing git ignores leaves the host, such as .env, .claude
# or node_modules, nor .git. git selects the files and does not look for secrets: a file holding one
# that git tracks, or a new one it does not ignore, is copied. The machine, which reaches the
# network, installs the dependencies the lockfile pins itself.
#
#   scripts/distro-vm.sh [--kvm] fedora-45|debian-13|debian-12|arch <directory> <command>
#
# The directory keeps the downloaded image between runs. The images are pinned by their address
# and their checksum, as each distribution publishes them, and every boot starts from the image as
# it was downloaded. With --kvm the machine has KVM, QEMU, binutils and a kernel with 9p over virtio
# of its own, for the virtual machine tests in it; without, it has no KVM, and those tests are
# skipped.
set -euo pipefail

usage='usage: scripts/distro-vm.sh [--kvm] fedora-45|debian-13|debian-12|arch <directory> <command>'
kvm=false
if [[ "${1:-}" == --kvm ]]; then
  kvm=true
  shift
fi
distro="${1:?$usage}"
dir="${2:?$usage}"
command="${3:?$usage}"
repo="$(cd "$(dirname "$0")/.." && pwd)"
bun="$(command -v bun)"

upgrade=''
case "$distro" in
  fedora-45)
    url='https://dl.fedoraproject.org/pub/fedora/linux/releases/45/Cloud/x86_64/images/Fedora-Cloud-Base-Generic-45-1.4.x86_64.qcow2'
    sum='sha256 50bdc5e70f6a24f540932d15411c1c6ae9fcfa40fb990d876d83c5cc823b2ad0'
    packages='bubblewrap nftables passt openssl python3 git-core procps-ng bsdcpio'
    vm_packages='qemu-system-x86-core binutils kernel-modules'
    ;;
  debian-13)
    url='https://cloud.debian.org/images/cloud/trixie/20261130-2678/debian-13-genericcloud-amd64-20261130-2678.qcow2'
    sum='sha512 f5bb8e84eb2b99de53f38b2cfaad68364bdcebace3007235c367678f03b628d18b09fc20ee214c25c85a6f3e6eb4cdb68fce9978337e8939ca1f35d76ecf8407'
    packages='bubblewrap nftables passt openssl python3 git procps libarchive-tools dbus-user-session'
    vm_packages='qemu-system-x86 binutils linux-image-amd64'
    ;;
  debian-12)
    url='https://cloud.debian.org/images/cloud/bookworm/20261130-2678/debian-12-genericcloud-amd64-20261130-2678.qcow2'
    sum='sha512 2fc43c1c977c4e1d81aef0789b410e3d2b663aec32bc6b9340e102669b822311608aa93aa5fb9d98b585902134fb850a09e5aeaadfaf43be271d462b938c9397'
    packages='bubblewrap nftables passt openssl python3 git procps libarchive-tools dbus-user-session'
    vm_packages='qemu-system-x86 binutils linux-image-amd64'
    ;;
  # Arch's mirror keeps the images of about three months: the pin is moved to a newer one before
  # then.
  arch)
    url='https://geo.mirror.pkgbuild.com/images/v20261201.633489/Arch-Linux-x86_64-cloudimg-20261201.633489.qcow2'
    sum='sha256 5f4797b16fa8a3eb8a0fcb1bb14ba779e5f229122a23c605715ad43a4d57f361'
    packages='bubblewrap nftables passt openssl python git procps-ng libarchive'
    vm_packages='qemu-system-x86 binutils'
    # Arch supports installing a package only on a system upgraded to its repositories' state, and
    # an upgrade of the kernel removes the modules of the running one, which the machine then
    # cannot load until it restarts: everything but the kernel is upgraded before the packages are
    # installed, and the kernel stays the image's.
    upgrade='bootcmd:
  - sed -i "s/^#IgnorePkg *=.*/IgnorePkg = linux/" /etc/pacman.conf
package_upgrade: true'
    ;;
  *)
    echo "unknown distribution: $distro" >&2
    exit 2
    ;;
esac

mkdir -p "$dir"
dir="$(cd "$dir" && pwd)"
image="$dir/$(basename "$url")"
if [[ ! -f "$image" ]]; then
  curl -fsSL --retry 3 -o "$image.part" "$url"
  mv "$image.part" "$image"
fi
read -r algorithm expected <<< "$sum"
actual="$("${algorithm}sum" "$image" | cut -d ' ' -f 1)"
if [[ "$actual" != "$expected" ]]; then
  echo "$image does not have the pinned $algorithm checksum" >&2
  rm -f "$image"
  exit 1
fi

run="$(mktemp -d "$dir/run.XXXXXX")"
qemu_pid=''
seed_pid=''
cleanup() {
  if [[ -n "$qemu_pid" ]]; then kill "$qemu_pid" 2> /dev/null || true; fi
  if [[ -n "$seed_pid" ]]; then kill "$seed_pid" 2> /dev/null || true; fi
  rm -rf "$run"
}
trap cleanup EXIT

free_port() {
  python3 -I -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])'
}

ssh-keygen -q -t ed25519 -N '' -f "$run/key"
if $kvm; then
  packages="$packages $vm_packages"
  cpu=host
else
  cpu=host,-vmx,-svm
fi

# QEMU's user network, off the one it uses by default, whose address of the guest, 10.0.2.15, the
# tests give the sandbox: the machine's own would be the sandbox's. cloud-init reads the machine's
# configuration from a server of the host, which that network gives the guest at its .2.
network=10.0.3
mkdir "$run/seed"
printf 'instance-id: nullrivet-%s\nlocal-hostname: %s\n' "$distro" "$distro" > "$run/seed/meta-data"
cat > "$run/seed/user-data" << EOF
#cloud-config
users:
  - name: tester
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
      - $(cat "$run/key.pub")
package_update: true
$upgrade
packages: [$(echo "$packages" | sed 's/ /, /g')]
write_files:
  # pasta relays ICMP echo with echo sockets of the host, which this range allows.
  - path: /etc/sysctl.d/90-nullrivet-tests.conf
    content: "net.ipv4.ping_group_range = 0 2147483647\n"
runcmd:
  - sysctl --system
  - loginctl enable-linger tester
  - if getent group kvm > /dev/null; then usermod -aG kvm tester; fi
EOF
seed_port="$(free_port)"
python3 -I -m http.server --bind 127.0.0.1 --directory "$run/seed" "$seed_port" > /dev/null 2>&1 &
seed_pid=$!

qemu-img create -q -f qcow2 -F qcow2 -b "$image" "$run/disk.qcow2" 20G
ssh_port="$(free_port)"
qemu-system-x86_64 \
  -machine q35,accel=kvm -cpu "$cpu" -smp "$(nproc)" -m 6G \
  -drive "file=$run/disk.qcow2,if=virtio" \
  -nic "user,model=virtio-net-pci,net=$network.0/24,hostfwd=tcp:127.0.0.1:$ssh_port-:22" \
  -smbios "type=1,serial=ds=nocloud-net;s=http://$network.2:$seed_port/" \
  -display none -serial "file:$dir/console-$distro.log" \
  -pidfile "$run/qemu.pid" -daemonize
qemu_pid="$(cat "$run/qemu.pid")"

ssh_options=(
  -i "$run/key" -p "$ssh_port"
  -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR
  -o ConnectTimeout=5 -o ServerAliveInterval=30
)
guest() { ssh "${ssh_options[@]}" tester@127.0.0.1 "$@"; }

for attempt in $(seq 120); do
  if guest true 2> /dev/null; then break; fi
  if [[ "$attempt" == 120 ]]; then
    echo "the machine did not answer on ssh within ten minutes; its console: $dir/console-$distro.log" >&2
    exit 1
  fi
  sleep 5
done
# Its packages are installed when cloud-init has ended; a package it could not install fails the
# check of the programs below.
guest 'cloud-init status --wait > /dev/null || true'
# Debian leaves the system directories out of a user's PATH.
guest 'PATH=$PATH:/usr/sbin:/sbin; for program in bwrap nft pasta openssl python3 git pgrep; do command -v "$program" > /dev/null || { echo "missing: $program" >&2; exit 1; }; done'
guest 'PATH=$PATH:/usr/sbin:/sbin; echo "$(. /etc/os-release && echo "$PRETTY_NAME"), Linux $(uname -r), $(bwrap --version), $(rpm -q passt 2> /dev/null || dpkg-query -W -f="passt \${Version}" passt 2> /dev/null || pacman -Q passt), $(systemctl --version | head -n 1), SELinux $(getenforce 2>/dev/null || echo absent)"'

guest 'mkdir -p .bun/bin nullrivet && cat > .bun/bin/bun && chmod 0755 .bun/bin/bun' < "$bun"
# The virtual machine tests boot a kernel of the machine's with 9p over virtio, which Debian's cloud
# kernel leaves out: the newest release whose modules have it.
if $kvm; then
  kernel="$(guest 'for release in $(ls /lib/modules | sort -V -r); do
    grep -qs 9pnet_virtio "/lib/modules/$release/modules.dep" "/lib/modules/$release/modules.builtin" || continue
    for image in "/lib/modules/$release/vmlinuz" "/boot/vmlinuz-$release"; do
      if [ -r "$image" ]; then echo "$image"; exit 0; fi
    done
  done')"
  if [[ -z "$kernel" ]]; then
    echo "the machine has no kernel with 9p over virtio for the virtual machine tests" >&2
    exit 1
  fi
  command="export NULLRIVET_TEST_VM_KERNEL=$kernel && $command"
fi
git -C "$repo" ls-files -z --cached --others --exclude-standard |
  while IFS= read -r -d '' file; do
    # A tracked file deleted in the working tree is not copied.
    if [[ -e "$repo/$file" || -L "$repo/$file" ]]; then printf '%s\0' "$file"; fi
  done |
  # Without recursion: a tracked path that is a directory in the working tree, as a submodule or a
  # file replaced by one, is copied without what it holds, which git did not list.
  tar -C "$repo" --no-recursion --null --verbatim-files-from -T - -cf - |
  guest 'tar -C nullrivet -xf -'
guest 'cd nullrivet && export PATH=$HOME/.bun/bin:$PATH && bun install --frozen-lockfile --production'
# A new login, which holds the groups cloud-init gave the user. The tests write their files under
# umask 022, a runner's: Debian gives a user with a group of its own 002, under which the
# configuration and session files they write are writable by the group, and refused as such.
guest "cd nullrivet && umask 022 && export PATH=\$HOME/.bun/bin:\$PATH && $command"
