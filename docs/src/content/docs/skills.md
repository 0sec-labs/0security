---
title: Skills
description: Give the agent reusable instructions with standard skill folders.
---

A skill is a folder of instructions the agent loads (with `load_skill`) when a task calls for it. It is text, not code. [Extensions](/extensions/) connect 0 to tools and services, and can bundle a skill that explains them.

## Add a skill

Run `0security`, open **Skills** in the sidebar, then use **Browse** (GitHub), **New skill** or **Import**. **Installed** lists your skills first, then the bundled guides.

Every action also has a command. With the console running, commands go through it; otherwise they use the same files.

```sh
0security skills list
0security skills catalog --search handoff
0security skills add mattpocock~skills~handoff --yes   # --preview shows the review only
0security skills add ./my-skill --yes
0security skills show code-review
0security skills new ./SKILL.md
0security skills edit code-review --file ./SKILL.md
0security skills copy code-review --name my-review
0security skills import ./code-review
0security skills export code-review -o code-review.skill.json
0security skills link ~/team-skills
0security skills unlink <link-id>                      # ids: skills list --json
0security skills remove handoff --yes                  # added from GitHub or the catalog
0security skills delete code-review --yes              # workspace skills
```

- `skills add` takes a skill folder, a git repository, a catalog id or `owner/repo/path`. It shows what the skill can do first. `--yes` installs and enables it, then prints the id, files and bundled scripts.
- `skills import` takes a folder with `SKILL.md` or an exported bundle. `skills link` mounts a folder without copying it.

## Use a skill in a scan

```sh
0security scan . --skill my-skill
```

A bare name is looked up once, when the scan starts, among installed skills. A full id such as `extension/my-skill/my-skill` names exactly one. If two skills share a name, 0 stops and lists their ids. The default is the built-in `scan` skill.

The text of `SKILL.md` goes to the model as instructions, so install only skills you have read. Bundled scripts never run on install or load. The model can run one only after you approve it.

A skill allow-list on a [Sentinel](/sentinels/) matches full ids only: `scan` allows the built-in `scan` skill, not an installed skill also named `scan`.

## Folder format

0 reads the [Agent Skills format](https://agentskills.io/specification). Only `SKILL.md` is required; resource paths resolve inside the folder.

```text
code-review/
  SKILL.md
  scripts/
  references/
  assets/
```

```markdown
---
name: code-review
description: Review application code for security issues. Use for source reviews.
---

Trace input through the application and verify each finding against its caller.
```

## Where skills come from

0 reads `.agents/skills` in the project and in your home directory, and `.claude/skills` for compatibility. **Link a folder** (in the Installed tab's more-actions menu) adds another folder without copying it; changes to the original appear automatically. Mounting does not copy skills into SmolVM guests.

Local users and team owners edit mounted, personal and project skills in place. Team editors edit a workspace copy.

## Edit, import and export

- **New skill** creates a workspace skill; **Edit** changes it.
- **Customize** copies a built-in guide, or a folder you cannot write to, into an editable skill with its supporting files.
- **Import** takes a `SKILL.md`, a skill folder or an exported skill. `SKILL.md` must be under 128 KB.
- **Export** downloads `SKILL.md` or all files as a bundle another 0 workspace can import.

If someone changes a skill while you edit, the save is rejected and your draft stays open. Press **Reload latest** to load the current version.

## Skills that check their own work

A skill can declare a `verify:` block in its front matter with:

- the command to run
- a container image pinned by digest
- whether the network stays off
- a timeout
- what counts as success: exit 0, a pattern, or no worse than before
- optionally, a planted marker the check must flag

After the agent finishes, 0 runs the check and the thread shows **Verified by** or **Not verified** with the reason. Only built-in skills run a check today, for example `workflow-hardening` (pins GitHub Actions to commit SHAs, narrows permissions, moves untrusted expressions into `env`).

## Teams

In a team workspace, skills you create or import are shared. Editors create and edit them; viewers browse and export them; only owners mount host folders. Team workspaces do not use the host operator's personal skill folders.

## Adding skills from GitHub

A skill is text the agent follows with your permissions, so it carries the same risk as an extension. **Skills → Browse** and **Add from GitHub repository**:

- Resolve the repository to a full commit SHA and read the skill at that commit with your own `gh` login, checking every file against its git object id.
- Show the real `SKILL.md`, file list, licence and commit before you add. Hidden Unicode, HTML comments and long encoded blocks are flagged.
- Store scripts but never run them.
- Refuse symbolic links and submodules. Limits: `SKILL.md` 128 KiB, 128 files and 4 MiB per folder.
- Never overwrite an existing skill.

A skill stays at the commit you added until you preview and add a newer one. Provenance is stored next to the skill, and each add or removal goes to the audit log. Skills without a permissive licence are listed with **View on GitHub** and not copied.

## Next steps

- [Security model](/configuration/#security-model): protection from third-party code and text.
- [Sentinels](/sentinels/): choose the skills a Sentinel loads.
- [Extensions](/extensions/): add tools, not only instructions.
