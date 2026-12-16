# Contributing

deployed has no npm dependencies and no build step. Keep changes within Node.js 22+ built-ins (`node:*`) and plain browser ES modules.

## Local setup

```sh
git clone https://github.com/Bellusfennec/deployed.git
cd deployed
npm test
```

Check syntax across all files:

```sh
for f in bin/*.mjs src/*.mjs web/*.js test/*.mjs; do node --check "$f"; done
```

## Rules for pull requests

- Do not add runtime npm dependencies.
- Never pass user-controlled strings to `innerHTML`, and keep the CSP in `src/server.mjs` intact.
- Validate any new config fields in `src/config.mjs` and add tests under `test/`.
- Update `README.md` if behavior or config options change.
