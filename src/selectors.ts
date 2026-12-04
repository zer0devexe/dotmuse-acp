// All ChatGPT DOM selectors live here. ChatGPT's UI changes often: fix them here.
// See notes/selectors.md (researched separately) if present.
/** Which web chat to drive: "chatgpt" (ChatGPT Dots) or "meta" (muse.ai). */
export type Backend = "chatgpt" | "meta";
/** Default backend for this process (DOTS_BACKEND); the agent can switch per session. */
export const BACKEND: Backend = process.env.DOTS_BACKEND === "meta" ? "meta" : "chatgpt";
export const IS_META = BACKEND === "meta";
export const urlFor = (b: Backend) => process.env.DOTS_URL ?? (b === "meta" ? "https://muse.ai/" : "https://chatgpt.com/");
export const CHATGPT_URL = urlFor(BACKEND);

/** Quote text for Playwright's :has-text("...") (escapes backslashes, quotes and newlines). */
export const quoteSelectorText = (s: string) => JSON.stringify(s);

const chatgptSelectors = {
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
  /** Loading/typing indicators shown while the Dot is still working on a turn. */
  busyIndicator: '.typing-indicator[data-visible="true"], .working-indicator[data-visible="true"], .typing-bubble[data-active="true"]',
  /** Markdown body inside an assistant message (fallback to the container). */
  assistantMarkdown: '.message-text, .markdown, .prose',
  /** Screen-reader surrogate inside an assistant message (skipped if code blocks only live in the visual DOM). */
  assistantSurrogate: '',
  /** Login markers (shown when logged out). */
  loginButton: 'button[data-testid="login-button"], a[href*="/auth/login"]',
  /**
   * Button/link to open a new isolated chat per ACP session.
   * Empty for ChatGPT Dots: each Dot has a single continuous conversation (chatgpt.com/dots/home).
   */
  newChatButton: "",
  /** Optional button to reveal the sidebar/menu if `newChatButton` lives inside it. */
  sidebarToggle: 'button[aria-label*="Open sidebar" i]:visible, button[aria-label*="Toggle sidebar" i]:visible',
  /** Sidebar entry for the Dot, found by visible name. */
  sidebarEntry: (name: string) => {
    const q = quoteSelectorText(name);
    return `nav a:has-text(${q}), nav [role="link"]:has-text(${q}), aside a:has-text(${q})`;
  },
};

/** muse.ai (Meta). Core selectors checked against the live page on 2026-12-04; new-chat selectors proposed. */
const metaSelectors: typeof chatgptSelectors = {
  composer: 'textarea[aria-label="Message"]:visible, [contenteditable="true"][aria-label="Message"]:visible',
  sendButton: 'button[aria-label="Send" i], button[aria-label*="Send message" i]',
  stopButton: 'button[aria-label*="Stop" i]',
  assistantMessage: '[data-message-item="true"][data-message-role="assistant"]',
  userMessage: '[data-message-item="true"][data-message-role="user"]',
  busyIndicator: '[role="log"][aria-label="Chat messages"] [aria-busy="true"]',
  // Plain-text copy of each message (screen-reader surrogate), prefixed with "Assistant message: ".
  // When code blocks exist only in the visual sibling DOM, browser.ts skips this surrogate and serializes the rendered nodes.
  assistantMarkdown: '[data-message-accessibility-surrogate="true"]',
  assistantSurrogate: '[data-message-accessibility-surrogate="true"]',
  loginButton: 'a[href*="login" i]:visible, button:has-text("Log in"):visible',
  // Proposed selectors for Muse's side chats / new chat control (falls back to shared chat if absent).
  newChatButton: [
    'button[aria-label*="New side chat" i]:visible',
    'button[aria-label*="New chat" i]:visible',
    'button[aria-label*="Side chat" i]:visible',
    'button[aria-label*="New conversation" i]:visible',
    'button[aria-label*="New thread" i]:visible',
    'a[aria-label*="New side chat" i]:visible',
    'a[aria-label*="New chat" i]:visible',
    'button:has-text("New side chat"):visible',
    'button:has-text("New chat"):visible',
    'a:has-text("New side chat"):visible',
    'a:has-text("New chat"):visible',
  ].join(", "),
  sidebarToggle: [
    'button[aria-label*="Menu" i]:visible',
    'button[aria-label*="Open sidebar" i]:visible',
    'button[aria-label*="Toggle sidebar" i]:visible',
    'button[aria-label*="Sidebar" i]:visible',
    'button[aria-label*="Chats" i]:visible',
  ].join(", "),
  sidebarEntry: chatgptSelectors.sidebarEntry,
};

export const selectorsFor = (b: Backend) => (b === "meta" ? metaSelectors : chatgptSelectors);
export const selectors = selectorsFor(BACKEND);
