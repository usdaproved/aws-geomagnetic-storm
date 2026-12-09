# Third-Party Licenses

This repository includes third-party source code subject to the licenses listed below. All other code in this repository is licensed under the MIT License (see [LICENSE](LICENSE)).

| Component | Path(s) | License |
| --- | --- | --- |
| RAD Debugger base/utility layers & `radsort` | `src/base/`, `src/linux/`, `src/mdesk/`, `src/lib_raddbg_markup/`, `src/x64/`, `src/third_party/radsort/` | MIT |
| Mbed TLS | `src/third_party/mbedtls/` | Apache-2.0 OR GPL-2.0-or-later (used under Apache-2.0) |
| xxHash | `src/third_party/xxHash/xxhash.h` | BSD-2-Clause |
| stb_sprintf | `src/third_party/stb/stb_sprintf.h` | MIT OR Unlicense (Public Domain) |
| SQLite | `src/third_party/sqlite/` | Public Domain |
| martins_memfun & martins_hash | `src/third_party/martins_memfun/`, `src/third_party/martins_hash/` | Unlicense / Public Domain (also distributed via RAD Debugger under MIT) |

---

## RAD Debugger (`src/base/`, `src/linux/`, `src/mdesk/`, `src/lib_raddbg_markup/`, `src/x64/`, `src/third_party/radsort/`)

Source: https://github.com/EpicGamesExt/raddebugger

```text
MIT License

Copyright (c) Epic Games Tools

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Mbed TLS (`src/third_party/mbedtls/`)

Source: https://github.com/Mbed-TLS/mbedtls

Mbed TLS is dual-licensed under **Apache-2.0 OR GPL-2.0-or-later**. This project uses Mbed TLS under the **Apache License, Version 2.0**.

The full license text is included at [`src/third_party/mbedtls/LICENSE`](src/third_party/mbedtls/LICENSE).

---

## xxHash (`src/third_party/xxHash/xxhash.h`)

Source: https://github.com/Cyan4973/xxHash

```text
xxHash - Extremely Fast Hash algorithm
Header File
Copyright (C) 2012-2023 Yann Collet

BSD 2-Clause License (https://www.opensource.org/licenses/bsd-license.php)

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
     notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
     copyright notice, this list of conditions and the following disclaimer
     in the documentation and/or other materials provided with the
     distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

---

## stb_sprintf (`src/third_party/stb/stb_sprintf.h`)

Source: https://github.com/nothings/stb (with modifications from RAD Debugger)

Dual-licensed under the MIT License (`Copyright (c) 2017 Sean Barrett`) or Public Domain (The Unlicense). The full license text is embedded at the end of [`src/third_party/stb/stb_sprintf.h`](src/third_party/stb/stb_sprintf.h).

---

## SQLite (`src/third_party/sqlite/`)

Source: https://www.sqlite.org/

SQLite source code is dedicated to the **Public Domain**:

```text
The author disclaims copyright to this source code. In place of
a legal notice, here is a blessing:

   May you do good and not evil.
   May you find forgiveness for yourself and forgive others.
   May you share freely, never taking more than you give.
```

---

## martins_memfun & martins_hash (`src/third_party/martins_memfun/`, `src/third_party/martins_hash/`)

Source: https://github.com/mmozeiko/overflow/tree/main/memfun (and hash headers bundled via RAD Debugger)

Released by Martins Mozeiko under **The Unlicense** (public domain):

```text
This is free and unencumbered software released into the public domain.

Anyone is free to copy, modify, publish, use, compile, sell, or
distribute this software, either in source code form or as a compiled
binary, for any purpose, commercial or non-commercial, and by any
means.

In jurisdictions that recognize copyright laws, the author or authors
of this software dedicate any and all copyright interest in the
software to the public domain. We make this dedication for the benefit
of the public at large and to the detriment of our heirs and
successors. We intend this dedication to be an overt act of
relinquishment in perpetuity of all present and future rights to this
software under copyright law.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR
OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.
```
