---
title: Skills
description: Give the agent reusable instructions with standard skill folders.
---

Reuse instructions with `load_skill`. Add tools through [Extensions](/extensions/).

## Add a skill

Open **Skills** in the console, or find and add a skill from the CLI.

```sh
0security skills list
0security skills catalog --search handoff
0security skills add mattpocock~skills~handoff --yes   # --preview: review only
0security skills add ./my-skill --yes
```

Edit, copy, import, or export workspace skills.

```sh
0security skills edit code-review --file ./SKILL.md
0security skills copy code-review --name my-review
0security skills import ./code-review
0security skills export code-review -o code-review.skill.json
```

Link a shared folder or remove a skill you no longer need.

```sh
0security skills link ~/team-skills
0security skills unlink <link-id>                      # ids: skills list --json
0security skills remove handoff --yes                  # added from GitHub or the catalog
0security skills delete code-review --yes              # workspace skills
```

Supply a folder, Git repository, catalog ID or `owner/repo/path`. [Preview](/commands/) with `--preview` or install and enable with `--yes`.

## Use a skill in a scan

```sh
0security scan . --skill my-skill
```

Defaults to `scan`. Use full IDs (`extension/my-skill/my-skill`) for ambiguous names and [profile](/sentinels/) allowlists.

Review `SKILL.md` before installation. The model follows it. Scripts require approval and never run during installation.

## Built-in skills

Run `0security skills list`. Pass an ID to `--skill`, such as `pr-diff-review` for changed lines.

## Folder format

[Agent Skills format](https://agentskills.io/specification); only `SKILL.md` is required.

```markdown
---
name: code-review
description: Review application code for security issues. Use for source reviews.
---

Trace input through the application and verify each finding against its caller.
```

## Where skills come from

Use `.agents/skills` or `.claude/skills`. **Customize** copies read-only skills. **Link a folder** keeps files outside SmolVM. Import accepts `SKILL.md` up to 128 KB.

## Verification and teams

Built-in skills with `verify:` display **Verified by** or **Not verified** in the thread.

Editors edit shared skills. Viewers browse and export. Only owners mount host folders.

## Adding skills from GitHub

Skills inherit your permissions. **Browse** and **Add from GitHub repository** apply these checks.

- Pin the full commit and verify file IDs using your `gh` login.
- Preview files, licence and commit. Flag hidden Unicode, comments and long encoded blocks.
- Reject symlinks and submodules. Limits are 128 KiB per `SKILL.md`, 128 files and 4 MiB total.
- Preserve existing skills. Link skills without permissive licences.

Skills stay at their commit; changes are audit-logged.
