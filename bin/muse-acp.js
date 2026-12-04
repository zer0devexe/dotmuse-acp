#!/usr/bin/env node
// The same ACP agent with Muse (muse.ai) as the default assistant.
process.env.DOTS_BACKEND ??= "meta";
await import("../dist/index.js");
