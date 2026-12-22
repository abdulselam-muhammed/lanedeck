// The header's claude CLI chip (src/components/common/CliAuth.tsx), as data: which dot and which short label for a sign-in
// state (server/session/cli-auth.mjs). Kept apart so the tests can check every state.
//   ok                  green dot, "CLI"
//   logged_out/missing  red dot, a two-or-three-word title of the problem ("CLI: not signed in", "CLI: not installed")
//   checking/unknown    grey dot, "CLI" (an older CLI without `auth status`, or the check failed: New session still tries)

/** @param {{ state?: string } | null | undefined} auth -> { tone: "ok" | "error" | "idle", label: i18n key, title: i18n key } */
export function cliChip(auth) {
  const s = auth?.state;
  if (s === "ok") return { tone: "ok", label: "layout.cli.chip", title: "layout.cli.state.ok" };
  if (s === "logged_out") return { tone: "error", label: "layout.cli.chipLoggedOut", title: "layout.cli.chipLoggedOut" };
  if (s === "missing") return { tone: "error", label: "layout.cli.chipMissing", title: "layout.cli.chipMissing" };
  return { tone: "idle", label: "layout.cli.chip", title: s === "unknown" ? "layout.cli.state.unknown" : "layout.cli.state.checking" };
}
