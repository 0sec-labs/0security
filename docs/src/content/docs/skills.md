---
title: Skills
description: Give the agent reusable instructions with standard skill folders.
---

A skill is a folder of text instructions the agent loads with `load_skill`. [Extensions](/extensions/) add tools.

## Add a skill

In the console, open **Skills**. The same actions as commands:

```sh
0security skills list
0security skills catalog --search handoff
0security skills add mattpocock~skills~handoff --yes   # --preview: review only
0security skills add ./my-skill --yes
0security skills edit code-review --file ./SKILL.md
0security skills copy code-review --name my-review
0security skills import ./code-review
0security skills export code-review -o code-review.skill.json
0security skills link ~/team-skills
0security skills unlink <link-id>                      # ids: skills list --json
0security skills remove handoff --yes                  # added from GitHub or the catalog
0security skills delete code-review --yes              # workspace skills
```

`skills add` takes a folder, git repository, catalog id or `owner/repo/path`; `--yes` installs and enables it. See [commands](/commands/).

## Use a skill in a scan

```sh
0security scan . --skill my-skill
```

The default is the built-in `scan` skill. If two skills share a name, 0 stops and lists ids; use the full id (`extension/my-skill/my-skill`). A [Sentinel](/sentinels/) allow-list matches full ids only.

Install only skills you have read: `SKILL.md` goes to the model as instructions. Bundled scripts are stored, never run on install, and run only after you approve.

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

0 reads `.agents/skills` in the project and your home directory, plus `.claude/skills`. **Link a folder** adds another without copying and is not copied into SmolVM guests. **Customize** copies a built-in or read-only skill into an editable one. Import accepts `SKILL.md` up to 128 KB.

## Verification and teams

A built-in skill can declare a `verify:` block (command, digest-pinned image, timeout, success rule). The thread then shows **Verified by** or **Not verified**; only built-in skills such as `workflow-hardening` use it today.

In a team workspace, skills are shared: editors edit, viewers browse and export, only owners mount host folders.

## Adding skills from GitHub

The agent follows a skill with your permissions, like an extension. **Browse** and **Add from GitHub repository**:

- Pins the repository to a full commit SHA and reads each file with your `gh` login, checked against its git object id.
- Previews `SKILL.md`, files, licence and commit; flags hidden Unicode, HTML comments and long encoded blocks.
- Refuses symlinks and submodules. Limits: `SKILL.md` 128 KiB, 128 files, 4 MiB.
- Never overwrites an existing skill. Skills without a permissive licence are linked, not copied.

Skills stay at their commit; changes are audit-logged.
