// All ChatGPT DOM selectors live here. ChatGPT's UI changes often: fix them here.
// See notes/selectors.md (researched separately) if present.
export const CHATGPT_URL = process.env.DOTS_URL ?? "https://chatgpt.com/";

export const selectors = {
  /** Present only when logged in (the composer). */
  composer: 'div[role="textbox"][aria-label="Message"]:visible, .ProseMirror[contenteditable="true"]:visible, #prompt-textarea, div[contenteditable="true"][id="prompt-textarea"], textarea[data-testid="prompt-textarea"]',
  /** Send button. */
  sendButton: 'button[aria-label="Send"], button[data-testid="send-button"], button#composer-submit-button, button[aria-label*="Send" i]',
  /** Stop button visible while streaming. */
  stopButton: 'button[data-testid="stop-button"], button[aria-label*="Stop" i]',
  /** Assistant message containers (last one = latest reply). */
  // Dots page: .message-body containing assistant-styled markdown; regular chats: author role.
  // Dots page: rows from the Dot carry data-dot-message (the user's own rows have class "self").
  assistantMessage: 'article.message-row[data-dot-message="true"], [data-message-author-role="assistant"]',
  /** The user's own message rows (Dots page / regular chats). */
  userMessage: 'article.message-row.self, [data-message-author-role="user"]',
  /** Markdown body inside an assistant message (fallback to the container). */
  assistantMarkdown: '.message-text, .markdown, .prose',
  /** Login markers (shown when logged out). */
  loginButton: 'button[data-testid="login-button"], a[href*="/auth/login"]',
  /** Sidebar entry for the Dot, found by visible name. */
  sidebarEntry: (name: string) =>
    `nav a:has-text("${name.replace(/"/g, '\\"')}"), nav [role="link"]:has-text("${name.replace(/"/g, '\\"')}"), aside a:has-text("${name.replace(/"/g, '\\"')}")`,
};
