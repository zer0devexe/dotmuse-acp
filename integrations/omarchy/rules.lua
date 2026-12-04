-- Hardened Omarchy (Hyprland Lua) window rules for dotmuse-acp.
-- Matches ONLY by exact window class (never by title, which web pages control).
-- Keeps Chromium sessions (chatgpt.com / muse.ai) hidden in special:dots,
-- prevents focus stealing / activation / fullscreen requests, and blocks screen sharing.

o.window("^dots-acp$", {
  workspace = "special:dots silent",
  no_initial_focus = true,
  focus_on_activate = false,
  suppress_event = "activate activatefocus maximize fullscreen",
  no_screen_share = true,
})

o.window("^jarvis-acp$", {
  workspace = "special:dots silent",
  no_initial_focus = true,
  focus_on_activate = false,
  suppress_event = "activate activatefocus maximize fullscreen",
  no_screen_share = true,
})
