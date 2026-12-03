#!/usr/bin/env bash
# Run from the parent checkout on native x86-64 Ubuntu 22.04. Only the two
# resulting files are needed on the desktop build machine.
set -euo pipefail
export LC_ALL=C
out=${1:?usage: bash scripts/package-linux-guest.sh OUTPUT_DIR}
[[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || { echo 'Linux x86-64 builder required' >&2; exit 1; }
# On Jammy the pinned Keystone CMake appends -std=c++11; with GCC 11
# CMake omits the restoring C++17 flag because that is GCC's default.
# With distro Clang 14 it emits an explicit, final -std=gnu++17.
export CC=/usr/bin/clang-14 CXX=/usr/bin/clang++-14
cargo build --locked --release --manifest-path external/joybug-core/Cargo.toml --bin jlua

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
elf=$work/jlua
strip -o "$elf" "${CARGO_TARGET_DIR:-external/joybug-core/target}/release/jlua"
chmod 0755 "$elf"
headers=$(readelf -hlW "$elf")
grep -Eq 'Class: +ELF64' <<<"$headers"
grep -Eq 'Machine: +Advanced Micro Devices X86-64' <<<"$headers"
grep -Fq '[Requesting program interpreter: /lib64/ld-linux-x86-64.so.2]' <<<"$headers"
dynamic=$(readelf -dW "$elf")
printf '%s\n' "$dynamic"
if grep -Eq '\((RPATH|RUNPATH)\)' <<<"$dynamic"; then
    echo 'Guest helper must not depend on a build-machine library path' >&2; exit 1
fi
while read -r lib; do
    case "$lib" in
        ld-linux-x86-64.so.2|libc.so.6|libm.so.6|libdl.so.2|libpthread.so.0|librt.so.1|libgcc_s.so.1|libstdc++.so.6) ;;
        *) echo "Unexpected guest dependency: $lib (link non-system libraries statically)" >&2; exit 1 ;;
    esac
done < <(awk '$2 == "(NEEDED)" {gsub(/[][]/, "", $NF); print $NF}' <<<"$dynamic")
# Resolve transitive libraries and symbol versions in a clean userspace with no
# compiler or Joybug installation. Do not borrow any running container.
docker run --rm --read-only --network none --user 65534:65534 \
    --mount "type=bind,source=$elf,target=/opt/jlua,readonly" ubuntu:22.04 /opt/jlua --version

mkdir -p "$out"
(cd "$work" && sha256sum jlua) > "$out/jlua.sha256"
gzip -n -9 -c "$elf" > "$out/jlua.gz"
