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

const STOP_BUTTON_EXCLUDE =
  ':not([aria-label*="audio" i]):not([aria-label*="video" i]):not([aria-label*="recording" i]):not([aria-label*="grabación" i]):not([aria-label*="screen" i]):not([aria-label*="pantalla" i]):not([aria-label*="task" i]):not([aria-label*="tarea" i])';

const chatgptSelectors = {
  /** Present only when logged in (the composer). */
  composer: 'div[role="textbox"][contenteditable="true"][aria-label="Message"]:visible, div[role="textbox"][contenteditable="true"][aria-label="Mensaje"]:visible, .ProseMirror[contenteditable="true"]:visible, #prompt-textarea, div[contenteditable="true"][id="prompt-textarea"], textarea[data-testid="prompt-textarea"]',
  /** Send button. */
  sendButton: 'button[aria-label="Send"], button[data-testid="send-button"], button#composer-submit-button, button[aria-label*="Send" i], button[aria-label*="Enviar" i]',
  /** Stop button visible while streaming. */
  stopButton: `button[data-testid="stop-button"], button[aria-label*="Stop" i]${STOP_BUTTON_EXCLUDE}, button[aria-label*="Detener" i]${STOP_BUTTON_EXCLUDE}`,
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
  /**
   * Exact, verified new-chat control, tried on its own before `newChatButton` (a comma list matches in
   * DOM order, not in list order, so it cannot express priority).
   */
  newChatButtonExact: "",
  /** Optional menu entry to pick when `newChatButton` opens a "create" menu instead of a chat. */
  newChatMenuItem: "",
  /** Optional keyboard shortcut that opens a new chat, tried when no `newChatButton` is visible. */
  newChatShortcut: "",
  /** Optional button to reveal the sidebar/menu if `newChatButton` lives inside it. */
  sidebarToggle: 'button[aria-label*="Open sidebar" i]:visible, button[aria-label*="Toggle sidebar" i]:visible, button[aria-label*="Abrir barra lateral" i]:visible, button[aria-label*="Alternar barra lateral" i]:visible',
  /** Sidebar entry for the Dot, found by visible name. */
  sidebarEntry: (name: string) => {
    const q = quoteSelectorText(name);
    return `nav a:has-text(${q}), nav [role="link"]:has-text(${q}), aside a:has-text(${q})`;
  },
};

/** muse.ai (Meta). Core selectors checked against the live page on 2026-12-04; new-chat button verified live on 2026-12-09. */
const metaSelectors: typeof chatgptSelectors = {
  composer: 'textarea[aria-label="Message"]:visible, textarea[aria-label="Mensaje"]:visible, [contenteditable="true"][aria-label="Message"]:visible, [contenteditable="true"][aria-label="Mensaje"]:visible',
  sendButton: 'button[aria-label="Send" i], button[aria-label*="Send message" i], button[aria-label="Enviar" i], button[aria-label*="Enviar mensaje" i]',
  stopButton: `button[data-testid="hatch-composer-stop-button"], button[aria-label*="Stop" i]${STOP_BUTTON_EXCLUDE}, button[aria-label*="Detener" i]${STOP_BUTTON_EXCLUDE}`,
  assistantMessage: '[data-message-item="true"][data-message-role="assistant"]',
  userMessage: '[data-message-item="true"][data-message-role="user"]',
  busyIndicator: '[role="log"][aria-label="Chat messages"] [aria-busy="true"], [role="log"][aria-label="Mensajes de chat"] [aria-busy="true"], [role="log"] [aria-busy="true"]',
  // Plain-text copy of each message (screen-reader surrogate), prefixed with "Assistant message: ".
  // When code blocks exist only in the visual sibling DOM, browser.ts skips this surrogate and serializes the rendered nodes.
  assistantMarkdown: '[data-message-accessibility-surrogate="true"]',
  assistantSurrogate: '[data-message-accessibility-surrogate="true"]',
  loginButton: 'a[href*="login" i]:visible, button:has-text("Log in"):visible, button:has-text("Iniciar sesión"):visible',
  // New chat. The first entry was verified live; the rest are fallbacks: candidates for the "+" in a
  // square in the left icon rail (under chats / search / notes / ideas / tasks / apps), most specific
  // first. Playwright picks the first visible match in page order. If none matches, openSessionConversation
  // logs "no_button" and falls back to the shared conversation (turns run one at a time). See notes/selectors.md.
  newChatButtonExact: 'button[data-testid="hatch-chat-compose"]:visible',
  newChatButton: [
    // Verified live 2026-12-09: the "+" next to "Side chats" in the left panel is
    // <button data-testid="hatch-chat-compose" aria-label="New side chat" title="New side chat">.
    // There is no stable new-chat URL (/new and /chat/new just render the main chat).
    'button[data-testid="hatch-chat-compose"]:visible',
    // Accessible name of the "+" (English / Spanish UI).
    ...["New chat", "New side chat", "New conversation", "Start a new chat", "Start new chat", "Nuevo chat", "Nueva conversación", "Nuevo chat lateral"]
      .flatMap((n) => [`button[aria-label*="${n}" i]:visible`, `a[aria-label*="${n}" i]:visible`, `[role="button"][aria-label*="${n}" i]:visible`, `[title*="${n}" i]:visible`]),
    // Bare "New" / "Create" only inside the side navigation, where they can only mean a new item.
    ...["New", "Create", "Nuevo", "Nueva", "Crear"]
      .map((n) => `:is(nav, aside, [role="navigation"]) :is(button, a, [role="button"])[aria-label="${n}" i]:visible`),
    // Test ids and links commonly used for the same control.
    '[data-testid*="new-chat" i]:visible', '[data-testid*="new_chat" i]:visible', '[data-testid*="newchat" i]:visible',
    'a[href="/new"]:visible', 'a[href*="/chat/new"]:visible', 'a[href*="/chats/new"]:visible',
    // Icon-only "+" button in the side navigation.
    ':is(nav, aside, [role="navigation"]) :is(button, a, [role="button"]):has(svg[aria-label*="plus" i], svg[data-icon*="plus" i], [data-icon-name*="plus" i], svg[class*="plus" i], svg[class*="add" i]):visible',
    // Visible text.
    'button:has-text("New side chat"):visible',
    'button:has-text("New chat"):visible',
    'button:has-text("Nuevo chat"):visible',
    'a:has-text("New side chat"):visible',
    'a:has-text("New chat"):visible',
    'a:has-text("Nuevo chat"):visible',
  ].join(", "),
  // If the "+" opens a create menu (chat / note / idea / task...), the chat entry.
  newChatMenuItem: [
    ...["New chat", "Nuevo chat", "Chat"].flatMap((n) => [
      `[role="menu"] [role="menuitem"]:has-text("${n}"):visible`,
      `[role="menu"] :is(button, a):has-text("${n}"):visible`,
      `[role="dialog"] :is(button, a, [role="menuitem"]):has-text("${n}"):visible`,
    ]),
  ].join(", "),
  // Common "new chat" shortcut in Meta/ChatGPT-style UIs; only accepted if the page visibly changes.
  newChatShortcut: "ControlOrMeta+Shift+O",
  sidebarToggle: [
    'button[aria-label*="Menu" i]:visible',
    'button[aria-label*="Open sidebar" i]:visible',
    'button[aria-label*="Toggle sidebar" i]:visible',
    'button[aria-label*="Sidebar" i]:visible',
    'button[aria-label*="Chats" i]:visible',
    // The "Chats" button at the top of the sidebar opens the chat list, which may hold "New chat".
    'button[data-testid="hatch-chat-switcher-trigger"]:visible',
    'button:has-text("Chats"):visible',
  ].join(", "),
  sidebarEntry: chatgptSelectors.sidebarEntry,
};

export const selectorsFor = (b: Backend) => (b === "meta" ? metaSelectors : chatgptSelectors);
export const selectors = selectorsFor(BACKEND);
