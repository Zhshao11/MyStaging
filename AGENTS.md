# Repository Instructions

- This repository is staging. Production remains read-only unless the user explicitly requests a production change.
- Never copy `.env`, `.env.upyun`, SQLite files, caches, uploaded images, algorithm outputs, or model weights into Git.
- Keep staging defaults isolated from production: API `3002`, Web `5174`, local `runtime/`, and a staging-only object-storage prefix.
- GPU algorithm repositories are external integrations. Do not point staging at production GPU workers without an explicit isolation plan.
- Before committing, run `npm run verify`, `npm run build`, and `npm audit --audit-level=moderate`.
- Do not add a GitHub remote or push changes until the user explicitly requests synchronization.
