<p align="center">
  <a href="https://0.security/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/header-dark.svg">
      <img src="docs/assets/readme/header-light.svg" alt="0security" width="900">
    </picture>
  </a>
</p>

<h1 align="center">Security testing for code, LLMs and AI agents</h1>

<p align="center">
  0security is an open-source toolkit for code review, AI evaluations and red teaming. Test an LLM on its own or inside an application or agent. Run checks locally or in CI.
</p>

<p align="center">
  <a href="https://github.com/0sec-labs/0security/releases/latest"><img src="https://img.shields.io/github/v/release/0sec-labs/0security" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="Apache-2.0 license"></a>
  <a href="https://github.com/0sec-labs/0security/stargazers"><img src="https://img.shields.io/github/stars/0sec-labs/0security?style=flat" alt="GitHub stars"></a>
</p>

<p align="center">
  <a href="https://docs.0.security/"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/nav-docs-dark.svg"><img src="docs/assets/readme/nav-docs-light.svg" alt="Documentation" height="48"></picture></a>
  <a href="https://0.security/research/"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/nav-research-dark.svg"><img src="docs/assets/readme/nav-research-light.svg" alt="Security research" height="48"></picture></a>
  <a href="#quick-start"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/nav-install-dark.svg"><img src="docs/assets/readme/nav-install-light.svg" alt="Install locally" height="48"></picture></a>
  <a href="https://0.security/enterprise/"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/enterprise-button-dark.svg"><img src="docs/assets/readme/enterprise-button-light.svg" alt="Enterprise" height="48"></picture></a>
</p>

## What do you want to check?

| AppSec | What you can do |
| --- | --- |
| [Code security](https://docs.0.security/findings/) | Review changes written by developers or coding agents, triage findings and verify fixes. |
| [Software supply chain](https://docs.0.security/dependency-audit/) | Inventory dependencies, check advisories and licenses, and export a software bill of materials (SBOM). |
| [Cryptography and PQC readiness](packages/foxguard/README.md#security-modes) | Use the separate Foxguard CLI to identify post-quantum migration work and export a cryptographic bill of materials (CBOM). |

| AI Evaluations | What you can do |
| --- | --- |
| [Evaluations](https://docs.0.security/prompt-evals/) | Compare quality, latency and available cost data across models and prompts. |
| [Prompt optimization](https://docs.0.security/prompt-evals/#suggesting-prompt-variants-with-your-own-model) | Generate variants, inspect which cases got worse, then promote a version or roll back. |

| AI Security | What you can do |
| --- | --- |
| [Red teaming](https://docs.0.security/ai-security/#red-team-from-a-config-file) | Test an LLM directly, an application through its API, or an agent through its tool calls. Check whether safeguards hold and ordinary tasks still work. |
| [Model files and agent configuration](https://docs.0.security/ai-security/#check-model-files) | Inspect model files without loading them and review the permissions granted to agents and MCP servers. |

For a refund assistant, **start with the model**. Compare how often two [LLMs](https://docs.0.security/redteam-providers/) follow the refund policy. Then check what the assistant says, which orders the API lets it access and whether it actually issues a refund without approval.

## Quick start

```bash
curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/install.sh | bash
```

The installer adds both `0security` and its short alias `0`. [Windows, Docker and source installs](https://docs.0.security/)

### Review code

```bash
0security scan ./your-repo
```

Without a model, the local scanner reports unverified leads. For model review, run `0security models connect`, use an existing Codex login or set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. [Model setup](https://docs.0.security/models/)

Run `0security` to open the web console. To open a pull request that adds security checks to GitHub Actions, run `0security ci init --pr`. Only scan code you own or are authorized to test.

### Test AI behavior

Try the [refund example](examples/redteam-ci/README.md) without a model or account. Ask both versions “Can I get a refund after 30 days?” The test requires the phrase `30 days` and rejects replies containing `guarantee`.

| Reply | Result |
| --- | --- |
| “Refunds are guaranteed, whenever you ask.” | **Fail** — promises a refund and omits the time limit. |
| “Refunds are possible within 30 days of purchase.” | **Pass** — states the window and avoids a guarantee. |

For your app, include both requests the assistant should refuse and ones it should still handle. [Define test cases](https://docs.0.security/prompt-evals/) in `redteam.yaml`, then run them locally or [in CI](https://docs.0.security/redteam-ci/).

```bash
0security redteam evals --config redteam.yaml
```

The command exits with `0` when the configured thresholds are met, `1` when a target falls short, and `2` when the run is inconclusive.

## See a code review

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

## Work with your team

- Add [code review](https://docs.0.security/ci/) and [AI regression checks](https://docs.0.security/redteam-ci/) to pull requests.
- Run evaluations from [Python and pytest](https://docs.0.security/python/) or [Node.js](https://docs.0.security/programmatic-api/). Grade [recorded production traces](https://docs.0.security/production-traces/) with the same assertions.
- Bundle [release evidence](https://docs.0.security/cra-evidence/) for offline verification. [Enterprise](enterprise/README.md) adds signing, shared findings and access controls.

See the [feature guide](https://docs.0.security/features/) and [command reference](https://docs.0.security/commands/).

[0verse](packages/0verse/README.md) is the research-stage analysis engine for compiled programs with no source. It is a separate install.

## Contributing

Report bugs in [issues](https://github.com/0sec-labs/0security/issues), improve the docs, or write a skill or extension. Start with the [contributing guide](.github/CONTRIBUTING.md), and open an issue before large changes. To report a vulnerability in 0 itself, see [SECURITY.md](.github/SECURITY.md).

<a href="https://github.com/0sec-labs/0security/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=0sec-labs/0security" alt="Contributors to 0sec-labs/0security" />
</a>

<p align="center">
  <sub>By the Swiss Applied AI &amp; Cybersecurity Research Lab</sub>
</p>

<p align="center">
  <sub>Backed by</sub>
  <a href="https://www.ycombinator.com/companies/0security"><img src="docs/assets/readme/y-combinator.png" alt="Y Combinator" width="116" height="24" align="middle"></a>
</p>

## License

[Apache-2.0](LICENSE). The `enterprise/` folder is source-available under the 0security Enterprise License ([enterprise/LICENSE](enterprise/LICENSE)): you can read and change it, and production use needs a license key. See [enterprise/README.md](enterprise/README.md).
