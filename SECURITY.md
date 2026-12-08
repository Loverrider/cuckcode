# Security Policy

cuckCoDe runs a language model on your own machine and lets it read files and run commands in a workspace you choose. This page describes what is enforced in code, what is not, and how to report a problem.

## Local security model

- **Electron hardening (cuckCoDe).** The renderer window is created with `contextIsolation: true`, `nodeIntegration: false` and `sandbox: true` (`cuckCoDe/src/main/main.ts`). The renderer talks to the main process only through a preload bridge, and IPC handlers validate their arguments. A Content-Security-Policy restricts the renderer to local resources, navigation is blocked, and external links open only if they are `https:`.
- **Loopback only.** `llama-server` is started with `--host 127.0.0.1` (port 8080) and the web portal listens on `127.0.0.1` (port 8088) by default. Nothing is exposed to the network unless you change that yourself.
- **Command filter.** Commands run by the agent, and commands typed in the cuckCoDe terminal, go through the same `checkCommand` filter (`cuckCoDe/src/main/agent/security.ts`), which blocks destructive system commands. Approval prompts apply to file writes and commands unless you enable auto-approval.
- **Workspace confinement.** Agent file tools refuse paths outside the active workspace. The web portal checks workspace paths with `realpath`.
- **Untrusted framing.** Tool output, web pages fetched by the research tools, vault notes and text from the web AI used by `/communication` are wrapped and labelled as data, never as instructions. Web fetching blocks private and loopback IPv4/IPv6 targets (SSRF guard).
- **Vault scripts are opt-in.** Executing a vault's `vault-context.cjs` is off by default. It requires the setting `vaultUseContextScript` and only runs for the global vault you explicitly approved (stored in `vaultContextScriptApproved`). It never runs for vaults auto-discovered from a repository's `CLAUDE.md`, `AGENTS.md` or `GEMINI.md`.
- **Portal token.** Mutating web-portal endpoints require a per-process token that the portal injects into the HTML it serves on loopback (sent as `X-Portal-Token` or as a Bearer token). The browser extension is limited to `/communication/*`.
- **Privileges.** The portable `cuckCoDe.exe` runs `asInvoker` (no administrator rights). Beast Mode only terminates processes after explicit confirmation and tolerates `EPERM` instead of escalating.
- **Secrets.** Outgoing `/communication` messages pass a secret filter. Do not put credentials in prompts or workspaces you share with the model.

## Known limitations

- The release `cuckCoDe.exe` is **not code-signed**. Windows SmartScreen will warn on first run. Verify the file against `SHA256SUMS.txt` from the same release.
- The model can still produce wrong or unsafe code. The command filter is a safety net, not a sandbox: review diffs and approvals.
- Anything you run on the same machine as the loopback ports can reach them. Treat the local server as trusted-host only.

## Supported versions

Only the latest release and the `main` branch receive security fixes.

## Reporting a vulnerability

Please do not open a public issue for security problems. Use GitHub's private reporting: **Security** tab of https://github.com/Loverrider/cuckcode, then **Report a vulnerability** (Security Advisories). Include the affected component, version, reproduction steps and impact. You can expect a first answer within a few days; this is a volunteer project and there is no bounty.
