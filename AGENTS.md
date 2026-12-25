# Agent Instructions

Before making any changes in this repository, read and follow the project rules in:

- [docs/PROJECT_RULES.md](docs/PROJECT_RULES.md)

## Quick Reference

1. **UX & errors:** Do not surface raw OS errors (`EACCES`, `EPERM`, sudo password prompts) in the UI without context. Return structured `{ code, fixCommand }` fields and show either a 1-click remediation button or a copyable command block.
2. **i18n parity:** Add every new UI string to both `en` and `ru` in `web/i18n.js`.
3. **Permission matrix:** Keep `src/doctor.mjs` (`repairConfigPermissions`), `scripts/install.sh`, `bin/deployed.mjs`, `src/add.mjs`, and `docs/install.md` in sync. Never `chown`/`chmod` directories in `UNSAFE_CHOWN_DIRS`.
4. **Doctor pre-flight:** Every writable path and privileged 1-click UI action must have a check in `src/doctor.mjs`.
5. **Security & zero deps:** No runtime npm dependencies; atomic writes with `.tmp` cleanup; web repair only runs `--fix-perms`; validate sudoers with `visudo -cf`.
6. **Verify:** Run `node --test --test-concurrency=1 "test/*.test.mjs"` before finishing.
