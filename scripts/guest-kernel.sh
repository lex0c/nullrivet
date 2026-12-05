#!/usr/bin/env bash
# Writes the current kernel of a distribution, with its modules, to a directory laid out as that
# distribution's /lib/modules/<release>: the kernel at vmlinuz, its configuration at config, and
# the index of its modules, built by the distribution's own depmod. For the virtual machine tests
# of the guest kernels of other distributions.
#
#   scripts/guest-kernel.sh fedora|arch|debian-13|debian-12 <directory>
#
# The directory receives <release>/ and a file release naming it. The packages come from each
# distribution's repositories through its own package manager, in its container, which checks
# their signatures; no initramfs is built, which the guest does not use. The containers are pinned
# to digests, because a tag can be moved to different images.
set -euo pipefail

usage='usage: scripts/guest-kernel.sh fedora|arch|debian-13|debian-12 <directory>'
distro="${1:?$usage}"
out="${2:?$usage}"

case "$distro" in
  fedora)
    image='docker.io/library/fedora@sha256:a7d72ba2745b100a3351087472e5ee7b2450af7cf331e7673007e3817612839c'
    root=/
    fetch='
      dnf -y -q install --setopt=install_weak_deps=False --setopt=tsflags=noscripts \
        kmod kernel-core kernel-modules-core kernel-modules > /dev/null
    '
    ;;
  arch)
    image='docker.io/library/archlinux@sha256:2c5ac1ad1892a11f26b77c0de62d15556ab4b11e97c166db9706f13e35ab77a7'
    root=/
    # Without an initramfs generator, which the kernel depends on and the guest does not need.
    fetch='
      pacman-key --init > /dev/null 2>&1
      pacman-key --populate archlinux > /dev/null 2>&1
      pacman -Sy --noconfirm --needed archlinux-keyring > /dev/null
      pacman -S --noconfirm --needed --assume-installed initramfs kmod linux > /dev/null
    '
    ;;
  debian-13 | debian-12)
    if [[ "$distro" == debian-13 ]]; then
      image='docker.io/library/debian@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0'
    else
      image='docker.io/library/debian@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e'
    fi
    # The package is unpacked apart from the container's own files: its installation would build
    # an initramfs. apt checks what it downloads against the repository's signed index.
    root=/root/kernel
    fetch='
      export DEBIAN_FRONTEND=noninteractive
      apt-get -qq update
      apt-get -qq install -y --no-install-recommends kmod > /dev/null
      package=$(apt-cache depends linux-image-amd64 | sed -n "s/^ *Depends: \(linux-image-[0-9].*\)$/\1/p" | head -n 1)
      mkdir -p /tmp/debs /root/kernel
      chown _apt /tmp/debs
      (cd /tmp/debs && apt-get -qq download "$package")
      dpkg-deb -x /tmp/debs/*.deb /root/kernel
      # The package installs to /lib or to /usr/lib, and depmod reads either: both name one.
      if [ -d /root/kernel/lib/modules ]; then
        mkdir -p /root/kernel/usr/lib
        ln -s ../../lib/modules /root/kernel/usr/lib/modules
      else
        ln -s usr/lib /root/kernel/lib
      fi
    '
    ;;
  *)
    echo "unknown distribution: $distro" >&2
    exit 2
    ;;
esac

# Run in the container after the fetch, with $root where the packages' files are.
place='
  release=$(ls "$root/usr/lib/modules")
  if [ "$(printf "%s\n" "$release" | wc -l)" != 1 ]; then echo "not one release: $release" >&2; exit 1; fi
  depmod -b "$root" "$release"
  cp -a "$root/usr/lib/modules/$release" /out/
  if [ ! -f "/out/$release/vmlinuz" ]; then cp "$root/boot/vmlinuz-$release" "/out/$release/vmlinuz"; fi
  # Arch keeps the configuration in the kernel alone, and compresses its modules as the host can
  # decompress them, so that it is not needed.
  if [ ! -f "/out/$release/config" ] && [ -f "$root/boot/config-$release" ]; then
    cp "$root/boot/config-$release" "/out/$release/config"
  fi
  printf "%s\n" "$release" > /out/release
  chown -R "$owner" "/out/$release" /out/release
'

mkdir -p "$out"
docker run --rm -v "$(realpath "$out"):/out" -e root="$root" -e owner="$(id -u):$(id -g)" \
  "$image" sh -euc "$fetch$place"
echo "$distro: $(cat "$out/release")"
