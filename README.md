<p align="center">
  <a href="https://0.security/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/header-dark.svg">
      <img src="docs/assets/readme/header-light.svg" alt="0security" width="900">
    </picture>
  </a>
</p>

<h1 align="center">Open-source AI security agents</h1>

<p align="center">
  <sub>By the Swiss Applied AI &amp; Cybersecurity Research Lab</sub>
</p>

<p align="center">
  <sub>Backed by</sub>
  <a href="https://www.ycombinator.com/companies/0security"><img src="docs/assets/readme/y-combinator.png" alt="Y Combinator" width="116" height="24" align="middle"></a>
</p>

<p align="center">
  <a href="https://github.com/0sec-labs/0security/releases/latest"><img src="https://img.shields.io/github/v/release/0sec-labs/0security" alt="Latest release"></a>
  <a href="LICENSE-MIT"><img src="https://img.shields.io/badge/license-MIT%20%7C%20Apache--2.0-blue" alt="MIT or Apache-2.0 license"></a>
  <a href="https://github.com/0sec-labs/0security/stargazers"><img src="https://img.shields.io/github/stars/0sec-labs/0security?style=flat" alt="GitHub stars"></a>
</p>

<p align="center">
  0security is open-source software to deploy persistent AI security agents that find and fix security risks across any tech stack, work with any model, and run anywhere.
</p>

<p align="center">
  <a href="https://docs.0.security/"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/nav-docs-dark.svg"><img src="docs/assets/readme/nav-docs-light.svg" alt="Documentation" height="48"></picture></a>
  <a href="https://0.security/research/"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/nav-research-dark.svg"><img src="docs/assets/readme/nav-research-light.svg" alt="Security research" height="48"></picture></a>
  <a href="#quick-start"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/nav-install-dark.svg"><img src="docs/assets/readme/nav-install-light.svg" alt="Install locally" height="48"></picture></a>
  <a href="https://0.security/enterprise/"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/enterprise-button-dark.svg"><img src="docs/assets/readme/enterprise-button-light.svg" alt="Enterprise" height="48"></picture></a>
</p>

<p align="center">
  <img src="docs/assets/readme-cli-demo.gif" alt="Terminal recording: 0security scans a small vulnerable Express app, lists three findings, then fixes the SQL injection on a branch and runs the tests" width="100%">
</p>

<p align="center">
  <a href="docs/assets/readme-ui-demo.mp4">
    <picture>
      <img src="docs/assets/readme-ui-demo.gif" alt="0 web UI: review a demo API, watch the investigation, then open findings with suggested fixes and verification" width="100%">
    </picture>
  </a>
</p>

## Quick start

```bash
curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/install.sh | bash
export OPENAI_API_KEY="your-api-key"
0security scan ./your-repo
```

The installer does not edit your shell startup files. It prints the `export PATH=...` line to run or add yourself. To have it add the line to `~/.profile` and your shell's rc file, run `curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/install.sh | bash -s -- --modify-path`. Set `INSTALL_DIR` to install somewhere else.

The installer adds the command as `0security` and as the short alias `0`. Both run the same program. It also installs `foxguard`, the static analysis engine that `0 scan` runs first; it is built from [`packages/foxguard`](packages/foxguard) in this repository and verified against the same `checksums.txt`. Set `INSTALL_FOXGUARD=0` to skip it.

Supported Linux baseline: glibc 2.34 or newer on x86_64 and arm64, which covers Ubuntu 22.04 and later, Debian 12 and later, and Amazon Linux 2023. The installer starts `foxguard --version` after installing it and fails, naming the cause, when it cannot run. On an older or non-glibc system (Alpine, Amazon Linux 2) run the official container image, `docker run ghcr.io/0sec-labs/0security:<version>`, or set `INSTALL_FOXGUARD=0` and bring your own scanner.

That scans the folder, prints a report and stops at a $5 budget. Any model provider works: set its key instead (see [Models](https://docs.0.security/models/)).

Windows, Docker and source installs are in the [docs](https://docs.0.security/). Only scan code you own or are authorized to test.

## Where you use it

| | For | Start |
|---|---|---|
| **CLI** | Scan, fix, SBOM and evidence from a terminal or a script | `0security scan .` |
| **Web console** | Threads, findings and fixes in a browser, on your machine | `0security` |
| **GitHub Action** | Scan each pull request and show the findings in GitHub's Security tab | [Pull request checks](https://docs.0.security/ci/) |

## What it does

- **Reviews code.** A fast scanner pass, then a model reads the code. Large repositories are reviewed in batches you can resume.
- **Keeps one list of findings.** Import SARIF or GitHub alerts from other scanners, then triage, accept a risk with an expiry, and export.
- **Fixes findings as pull requests.** One branch and PR per finding, with your tests run first. It never pushes to your base branch.
- **Audits dependencies.** Generate an SBOM, then check it for advisories, malicious packages, newer versions and license problems. See [Dependency audit](https://docs.0.security/dependency-audit/).
- **Produces evidence.** One folder of findings, SARIF and SBOM, optionally signed with your own key (enterprise license), and CRA report drafts.
- **Checks AI apps and agent files.** LLM apps, MCP servers, model files, AI coding tool configuration and live model endpoints. See [AI security](https://docs.0.security/ai-security/).
- **Checks pull requests.** A GitHub Action, plus templates for GitLab, Bitbucket, Jenkins and Azure Pipelines. Sentinels run standing jobs on a schedule or webhook.
- **Runs for teams.** A server mode with OIDC, and an enterprise license for shared findings, SAML, SCIM and audit logs. It can run with no outbound network except your model.

See [everything 0 can do](https://docs.0.security/features/).

It is one binary and uses your own model keys. Run `0security` for an optional web console.

## Learn more

[Documentation](https://docs.0.security/) · [What 0 can do](https://docs.0.security/features/) · [Command reference](https://docs.0.security/commands/) · [Models](https://docs.0.security/models/) · [Extensions](https://docs.0.security/extensions/) · [Security research](https://0.security/research/) · [Enterprise](https://0.security/enterprise/)

## Contributing

Report bugs in [issues](https://github.com/0sec-labs/0security/issues), improve the docs, or write a skill or extension. Start with the [contributing guide](.github/CONTRIBUTING.md), and open an issue before large changes. To report a vulnerability in 0 itself, see [SECURITY.md](.github/SECURITY.md).

<a href="https://github.com/0sec-labs/0security/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=0sec-labs/0security" alt="Contributors to 0sec-labs/0security" />
</a>

## License

[MIT](LICENSE-MIT) OR [Apache-2.0](LICENSE-APACHE). The `enterprise/` folder is source-available under the 0security Enterprise License ([enterprise/LICENSE](enterprise/LICENSE)): you can read and change it, and production use needs a license key. See [enterprise/README.md](enterprise/README.md).
