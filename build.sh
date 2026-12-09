#!/bin/bash
set -eu
cd "$(dirname "$0")"

# --- Unpack Arguments --------------------------------------------------------
auto_compile_flags=""
for arg in "$@"; do declare "$arg=1"; done
if [[ "$#" == "0" ]]; then bootstrap='1'; fi
if [[ "$#" == "1" && ("${release:-0}" == "1" || "${debug:-0}" == "1" || "${no_tls:-0}" == "1") ]]; then bootstrap='1'; fi
if [[ "${zip:-0}" == "1" ]]; then bootstrap='1'; fi
if [[ "${asan:-0}" == "1" ]]; then
  echo "[asan enabled]"
  glibc='1'
  auto_compile_flags="$auto_compile_flags -fsanitize=address"
fi
if [[ "${glibc:-0}" == "0" ]]; then musl='1'; fi

# --- Mix Git Commit ID -------------------------------------------------------
if git rev-parse --verify HEAD >/dev/null 2>&1; then
  auto_compile_flags="$auto_compile_flags -DBUILD_GIT_HASH=\"$(git describe --always --dirty)\""
fi

# --- Prep Directories & Musl Kernel Headers ----------------------------------
mkdir -p build/lambda local
kernel_inc_flags=""
if [[ "${musl:-0}" == "1" ]]; then
  mkdir -p local/musl-kernel-inc
  [[ -e local/musl-kernel-inc/linux       || ! -d /usr/include/linux ]]               || ln -s /usr/include/linux               local/musl-kernel-inc/linux
  [[ -e local/musl-kernel-inc/asm-generic || ! -d /usr/include/asm-generic ]]         || ln -s /usr/include/asm-generic         local/musl-kernel-inc/asm-generic
  [[ -e local/musl-kernel-inc/asm         || ! -d /usr/include/x86_64-linux-gnu/asm ]] || ln -s /usr/include/x86_64-linux-gnu/asm local/musl-kernel-inc/asm
  kernel_inc_flags="-I$PWD/local/musl-kernel-inc"
fi

# --- Compile/Link Line Definitions -------------------------------------------
cc_cflags_gcc=""
cc_cflags_clang="-fdiagnostics-absolute-paths -Wno-for-loop-analysis -Wno-incompatible-pointer-types-discards-qualifiers -Wno-initializer-overrides -Wno-compare-distinct-pointer-types -Wno-single-bit-bitfield-constant-conversion -Wno-deprecated-declarations -Wno-writable-strings -Wno-unknown-warning-option -Wno-unused-local-typedef -msse2"
cc_common="${auto_compile_flags} -mcx16 -I../src/ -I../local/ -D_GNU_SOURCE -g -Wall -Wno-missing-braces -Wno-unused-function -Wno-unused-variable -Wno-unused-but-set-variable -Wno-unused-value -D_USE_MATH_DEFINES"
cc_debug="-g -O0 -DBUILD_DEBUG=1 ${cc_common}"
cc_release="-O2 -DBUILD_DEBUG=0 ${cc_common}"
cc_link="-lpthread -lm"

# --- Choose Compile/Link Lines -----------------------------------------------
if   [[ "${musl:-0}"  == "1" ]]; then compiler="${CC:-musl-gcc} $cc_cflags_gcc -static $kernel_inc_flags"; ar="${AR:-ar}";      echo "[musl-gcc static compile]";
elif [[ "${clang:-0}" == "1" ]]; then compiler="${CC:-clang}    $cc_cflags_clang";                        ar="${AR:-llvm-ar}"; echo "[clang compile]"; cc_link="$cc_link -lrt -ldl";
else                                  compiler="${CC:-gcc}      $cc_cflags_gcc";                          ar="${AR:-ar}";      echo "[gcc compile]";   cc_link="$cc_link -lrt -ldl";
fi

if   [[ "${release:-0}" == "1" ]]; then echo "[release mode]"; compile="$compiler $cc_release";
else                                    echo "[debug mode]";   compile="$compiler $cc_debug";
fi

# --- Build Static mbedTLS Archive (direct gcc + ar, vendored) ----------------
tls_flags=""
tls_lib=""
if [[ "${no_tls:-0}" == "1" ]]; then
  echo "[TLS disabled (HTTP only)]"
  tls_flags="-DHTTP_NO_TLS=1"
else
  mbedtls_dir="$PWD/src/third_party/mbedtls"
  mbedtls_lib_name="mbedtls_$( [[ "${musl:-0}" == "1" ]] && echo musl || echo glibc ).a"
  tls_flags="-I${mbedtls_dir}/include"
  tls_lib="$mbedtls_lib_name"

  if [[ ! -f "build/${mbedtls_lib_name}" ]]; then
    echo "[compiling ${mbedtls_lib_name}]"
    obj_dir="build/mbedtls_obj_$( [[ "${musl:-0}" == "1" ]] && echo musl || echo glibc )"
    mkdir -p "$obj_dir"
    jobs="$(nproc 2>/dev/null || echo 4)"
    active=0
    for src in "$mbedtls_dir"/library/*.c; do
      obj="${obj_dir}/$(basename "${src%.c}").o"
      $compiler -O2 -I"$mbedtls_dir/include" -I"$mbedtls_dir/library" -c "$src" -o "$obj" &
      active=$((active + 1))
      if [[ "$active" -ge "$jobs" ]]; then
        wait
        active=0
      fi
    done
    wait
    $ar rcs "build/${mbedtls_lib_name}" "$obj_dir"/*.o
  fi
fi

# --- Build Static SQLite Object (vendored amalgamation, cached) --------------
sqlite_dir="$PWD/src/third_party/sqlite"
sqlite_obj_name="sqlite3_$( [[ "${musl:-0}" == "1" ]] && echo musl || echo glibc ).o"
sqlite_flags="-I${sqlite_dir}"
sqlite_obj="$sqlite_obj_name"
if [[ ! -f "build/${sqlite_obj_name}" ]]; then
  echo "[compiling ${sqlite_obj_name}]"
  $compiler -O2 -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION=1 -DSQLITE_DEFAULT_MEMSTATUS=0 -DSQLITE_DQS=0 \
    -I"$sqlite_dir" -c "$sqlite_dir/sqlite3.c" -o "build/${sqlite_obj_name}"
fi

# --- Build Everything (@build_targets) ---------------------------------------
didbuild=0
cd build
if [[ "${bootstrap:-0}" == "1" ]]; then
  didbuild=1
  $compile $tls_flags $sqlite_flags ../src/app/main.c $sqlite_obj $tls_lib $cc_link -o lambda/bootstrap
  if [[ "${release:-0}" == "1" && "${musl:-0}" == "1" ]] && command -v strip >/dev/null 2>&1; then
    strip lambda/bootstrap
  fi
  chmod +x lambda/bootstrap
  echo "[built build/lambda/bootstrap]"
  if command -v file >/dev/null 2>&1; then
    file lambda/bootstrap
  fi
fi
if [[ "${zip:-0}" == "1" ]]; then
  (cd lambda && zip -q -r ../bootstrap.zip bootstrap)
  echo "[packaged build/bootstrap.zip]"
fi
cd ..

# --- Warn On No Builds -------------------------------------------------------
if [[ "${didbuild:-0}" == "0" ]]; then
  echo "[WARNING] no valid build target specified; use e.g. './build.sh', './build.sh release', or './build.sh release zip'."
  exit 1
fi
