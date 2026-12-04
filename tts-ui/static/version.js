// ── version.js — build identity for the running PWA ─────────────────────────
// BUILD is rewritten at image build time to a short content hash of the
// shipped static UI (see unified/Containerfile). The committed value "dev" is
// what you see when serving the source tree directly (dev-run.sh, a plain
// podman build without the hash step, or a volume mount over this file), so
// the module graph is complete even before the build step has run.
export const BUILD = 'dev';
