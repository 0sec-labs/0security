# 0security

Open-source security agents for your repositories. This package installs the `0security` command (also `0`).

```sh
npx 0security            # run it once, nothing to install
npm install -g 0security # or install it
```

It needs Node.js 24 or newer and runs on Linux, macOS and Windows. The package is the same file that is
published as `0security.tgz` on [GitHub Releases](https://github.com/0sec-labs/0security/releases) and listed
in that release's signed `checksums.txt`. There is no install script.

It also brings `foxguard`, the static analysis engine that `0security scan` runs first, through an optional
dependency for your machine (`@0security/foxguard-<platform>`: Linux x64 or arm64, macOS arm64, Windows x64).
foxguard is developed in [its own repository](https://github.com/0sec-labs/foxguard); these packages carry the
pinned release, byte for byte. Elsewhere, or with `--omit=optional`, 0security runs without it; set
`ZERO_FOXGUARD_PATH` to a foxguard you installed yourself.

It also carries a small programmatic API, with types:

```js
import { runEvals, runRedteam, judge, loadConfig } from "0security/api";
```

See [Programmatic API](https://docs.0.security/programmatic-api/). The API makes no network call of its own: requests go only to the
targets, judge and endpoints your config or code names.

Test matchers for Vitest, Jest and Chai come with it, graded by the judge and embeddings model you choose:

```js
import { matchers } from "0security/matchers";
expect.extend(matchers); // await expect(reply).toPassRubric("pii"), toMatchFactuality, toBeSimilarTo, toRefuse
```

See [Test matchers](https://docs.0.security/test-matchers/).

The install script installs this same package (and foxguard) after checking the release signature, into `~/.0/bin`:

```sh
curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/install.sh | bash
```

Without Node.js, use the Docker image (`ghcr.io/0sec-labs/0security`).

Docs: <https://docs.0.security/> · Source: <https://github.com/0sec-labs/0security>

The foxguard Linux builds need glibc; on Alpine (musl), use the Docker image.
