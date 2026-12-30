# Devin Adapter Setup

The Devin adapter compiles the shared behavioral contract from `core/contract.md` into two native Devin surfaces with zero runtime dependencies.

## Install into a repository

```sh
bun run scripts/install-devin.ts --repo /path/to/your-repo
```

Add `--with-global` to also write the global template at `~/.config/devin/AGENTS.md`:

```sh
bun run scripts/install-devin.ts --repo /path/to/your-repo --with-global
```

## Generated files

- `AGENTS.md`: Compiled directly from `core/contract.md` and checked to stay well under Devin's 16 KiB auto load cap.
- `.agents/skills/execution-rigor/SKILL.md`: Standalone repository skill (no plugin manifest needed) encoding recon first checks, failure pivot rules, verification postconditions, and forbidden handoff outputs.

## Pairing with Devin Review Auto Fix

Enable Devin Review with Auto Fix on the repository so Devin runs a separate review pass over each pull request diff and fixes missing edge cases or failing checks before human review.
