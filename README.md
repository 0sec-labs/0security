<p align="center">
  <a href="https://0.security/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/header-dark.svg">
      <img src="docs/assets/readme/header-light.svg" alt="0security" width="900">
    </picture>
  </a>
</p>

<h1 align="center">Open-source code security and AI testing</h1>

<p align="center">
  <sub>By the Swiss Applied AI &amp; Cybersecurity Research Lab</sub>
</p>

<p align="center">
  <sub>Backed by</sub>
  <a href="https://www.ycombinator.com/companies/0security"><img src="docs/assets/readme/y-combinator.png" alt="Y Combinator" width="116" height="24" align="middle"></a>
</p>

<p align="center">
  <a href="https://github.com/0sec-labs/0security/releases/latest"><img src="https://img.shields.io/github/v/release/0sec-labs/0security" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="Apache-2.0 license"></a>
  <a href="https://github.com/0sec-labs/0security/stargazers"><img src="https://img.shields.io/github/stars/0sec-labs/0security?style=flat" alt="GitHub stars"></a>
</p>

<p align="center">
  Review code changes, compare prompts and models, and red team AI applications and agents. Run 0security locally or in CI.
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

## Quick start

```bash
curl -fsSL https://raw.githubusercontent.com/0sec-labs/0security/main/install.sh | bash
```

The installer adds `0security` and its short alias `0`. [Windows, Docker and source installs](https://docs.0.security/)

### Use the CLI

```bash
0security scan ./your-repo   # Review code in the terminal
0security                    # Open the web console
```

Without a model, the local scanner reports unverified leads. For model review, connect a provider or use an existing Codex login.

```bash
0security models connect
```

You can also set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. [Model setup](https://docs.0.security/models/) · [CLI reference](https://docs.0.security/commands/)

To add checks to every pull request, run the following command in your repository. It opens a setup PR on GitHub.

```bash
0security ci init --pr
```

Only scan code you own or are authorized to test.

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

### Compare prompts in the console

Run `0security` and select **AI Evaluations → Evaluations → View example**. Edit a response or select **Changed verdicts only** to see which cases improved or regressed. The example runs without an API key.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/evaluations-dark.png">
    <img src="docs/assets/readme/evaluations-light.png" alt="Support ticket evaluation. The candidate passes three cases instead of two, but now misroutes password resets." width="900">
  </picture>
  <br>
  <sub>The new prompt scores higher. It also misroutes password reset requests. See both before you ship.</sub>
</p>

## Choose a workspace

| Workspace | What you can do |
| --- | --- |
| **AppSec** | [Review code](https://docs.0.security/findings/) written by developers or coding agents, verify fixes, [audit dependencies](https://docs.0.security/dependency-audit/) and review [post-quantum readiness](packages/foxguard/README.md#security-modes) with Foxguard. |
| **AI Evaluations** | [Compare prompts and models](https://docs.0.security/prompt-evals/) on the same cases. Review quality, latency and cost where available. [Generate prompt variants](https://docs.0.security/prompt-evals/#suggesting-prompt-variants-with-your-own-model), inspect regressions and promote or roll back a version. |
| **AI Security** | [Red team](https://docs.0.security/ai-security/#red-team-from-a-config-file) a model directly, an application through its API or an agent that uses tools. [Inspect model files](https://docs.0.security/ai-security/#check-model-files) and review agent permissions. |

## Review code in the console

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

## License

[Apache-2.0](LICENSE). The `enterprise/` folder is source-available under the 0security Enterprise License ([enterprise/LICENSE](enterprise/LICENSE)): you can read and change it, and production use needs a license key. See [enterprise/README.md](enterprise/README.md).
