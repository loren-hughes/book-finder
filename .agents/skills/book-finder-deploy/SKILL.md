---
name: book-finder-deploy
description: >-
  Deploy Book Finder changes to production (Supabase Edge Functions and Ample
  Computer static hosting) and push to GitHub. Use whenever finishing code
  changes or deploying in the Book_Search workspace.
---

# Book Finder Deploy

Book Finder has three deployment/sync targets: Supabase Edge Functions, Ample Computer (static frontend), and GitHub.

## 1. Pre-Deploy Checks
- If `index.html` was edited, verify inline `<script>` syntax with `node` (`new Function(...)`).
- Update `README.md`, `PRD.md`, and `TECH_DESIGN.md` if user-facing features, requirements, architecture, or setup changed.

## 2. Supabase Edge Functions (when `supabase/functions/*` changed)
- Deploy each modified function using the `supabase` MCP `deploy_edge_function` tool:
  - `project_id`: `yvsjixhwfjdwivhodjpv`
  - `entrypoint_path`: `index.ts`
  - `verify_jwt`: `false` (required — functions validate `APP_ACCESS_KEY` directly)
- Confirm the returned object has `"status": "ACTIVE"` and an incremented `version`.

## 3. Ample Computer Frontend (when `index.html` changed)
- The `ample` CLI is installed at `/Users/lorenhughes/.local/bin/ample` (not visible inside the default terminal sandbox). Run with `BypassSandbox: true`:
  ```bash
  /Users/lorenhughes/.local/bin/ample deploy "/Users/lorenhughes/Downloads/Claude/Antigravity (AGY)/Book_Search" --name t2bmat2mabcj --runtime static --kind static
  ```
- Confirm the JSON output reports `"status": "live"` at `https://8jdy5vhpx47w.ample.run`.

## 4. GitHub (`loren-hughes/book-finder`, `main`)
- Plain `git push` over HTTPS prompts for credentials in non-interactive shells. Push modified tracked files using the `github` MCP `push_files` tool (`owner: "loren-hughes"`, `repo: "book-finder"`, `branch: "main"`).
- Then sync local `main` (with `BypassSandbox: true`):
  ```bash
  git fetch origin main && git reset --hard origin/main
  ```
