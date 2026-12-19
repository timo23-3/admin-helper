# Profile: what Admin Helper knows about you

This folder (`profile/`, next to `profile-template/`) is Admin Helper's own memory about **you**. It replaces Claude Code's
auto-memory: every chat loads `index.md` and `about.md`, reads other files when a task needs them, and writes new facts
here (one topic per `.md` file, one line per file in `index.md`). The real `profile/` is **git-ignored**, so it is never
published; only this template is.

Setup: run `bin/profile-setup`. It copies this template to `profile/` and, if you use Claude Code, offers to import
what Claude already learned about you from its memory (`~/.claude/projects/*/memory/`). You can also just edit the files by hand.

File format (frontmatter, then short facts; link related files with `[[name]]`):

    ---
    name: topic-name
    description: one line, used to decide whether to read the file
    metadata:
      type: user | feedback | project | reference
    ---
    - Fact. **Why:** … **How to apply:** …

Rules for what goes in: durable facts and preferences, no passwords or full card/ID numbers (say where the document is instead).
