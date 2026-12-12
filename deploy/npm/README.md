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

It also carries a small programmatic API for Node.js 24 or newer, with types:

```js
import { runEvals, runRedteam, judge, loadConfig } from "0security/api";
```

See [Programmatic API](https://docs.0.security/programmatic-api/). It makes no network call of its own either: requests go only to the
targets, judge and endpoints your config or code names.

Test matchers for Vitest, Jest and Chai come with it, graded by the judge and embeddings model you choose:

```js
import { matchers } from "0security/matchers";
expect.extend(matchers); // await expect(reply).toPassRubric("pii"), toMatchFactuality, toBeSimilarTo, toRefuse
```

See [Test matchers](https://docs.0.security/test-matchers/).

Without Node, use the install script instead:

```sh
curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/install.sh | bash
```

Docs: <https://docs.0.security/> · Source: <https://github.com/0sec-labs/0security>

Optional dependencies must stay on (`--omit=optional` breaks the install). The Linux binaries are built
for glibc; on Alpine (musl), use the Docker image.
