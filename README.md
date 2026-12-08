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
```

Connect a model, either way:

```bash
export ANTHROPIC_API_KEY="your-api-key"   # or OPENAI_API_KEY, or another provider's key
0security models connect                  # lists providers; or run 0security and use Settings → Models
```

Signed in to ChatGPT through the Codex CLI? `codex login` works too ([models](https://docs.0.security/models/)). With no model connected, `scan` returns the free pattern-scanner leads, marked as not verified, and tells you how to connect one.

Then pick one:

```bash
0security scan ./your-repo   # scan from the terminal
0security                    # open the web console in your browser
0security ci init --pr       # scan every pull request: opens a setup PR on GitHub
```

The installer adds the command as `0security` and as the short alias `0`. Windows, Docker and source installs, and other CI systems, are in the [docs](https://docs.0.security/). Only scan code you own or are authorized to test.

## What it does

- **Reviews code.** A fast scanner pass, then a model reads the code. Large repositories are reviewed in resumable batches.
- **Checks AI apps and agents.** LLM apps, MCP servers, model files, AI coding tool configuration and live model endpoints. See [AI security](https://docs.0.security/ai-security/).
- **Audits dependencies.** Generate an SBOM, then check it for advisories, malicious packages and license problems. See [Dependency audit](https://docs.0.security/dependency-audit/).
- **Fixes findings as pull requests.** One branch and PR per finding, with your tests run first. It never pushes to your base branch.
- **Runs in CI and for teams.** GitHub Action and templates for GitLab, Bitbucket, Jenkins and Azure Pipelines, plus a server mode with OIDC and an enterprise license for SAML, SCIM and audit logs.

See [everything 0 can do](https://docs.0.security/features/), the [command reference](https://docs.0.security/commands/) and [models](https://docs.0.security/models/).

[0verse](packages/0verse/README.md) is the research-stage analysis engine for compiled programs with no source. It is a separate install.

## Contributing

Report bugs in [issues](https://github.com/0sec-labs/0security/issues), improve the docs, or write a skill or extension. Start with the [contributing guide](.github/CONTRIBUTING.md), and open an issue before large changes. To report a vulnerability in 0 itself, see [SECURITY.md](.github/SECURITY.md).

<a href="https://github.com/0sec-labs/0security/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=0sec-labs/0security" alt="Contributors to 0sec-labs/0security" />
</a>

## License

[MIT](LICENSE-MIT) OR [Apache-2.0](LICENSE-APACHE). The `enterprise/` folder is source-available under the 0security Enterprise License ([enterprise/LICENSE](enterprise/LICENSE)): you can read and change it, and production use needs a license key. See [enterprise/README.md](enterprise/README.md).
