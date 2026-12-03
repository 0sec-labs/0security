# 0security

Open-source security agents for your repositories. This package installs the `0security` command (also `0`).

```sh
npx 0security            # run it once, nothing to install
npm install -g 0security # or install it
```

It is a thin wrapper. The program is the same signed binary published on
[GitHub Releases](https://github.com/0sec-labs/0security/releases); npm installs the one for your machine
(Linux x64 or arm64, macOS arm64, Windows x64) through an optional dependency. There is no install script
and no network call when it runs. It also carries `foxguard`, the static analysis engine that `0 scan` runs first.

Without Node, use the install script instead:

```sh
curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/install.sh | bash
```

Docs: <https://docs.0.security/> · Source: <https://github.com/0sec-labs/0security>

Optional dependencies must stay on (`--omit=optional` breaks the install). The Linux binaries are built
for glibc; on Alpine (musl), use the Docker image.
