#!/usr/bin/env node
// J.A.R.V.I.S: the same ACP agent, driving muse.ai instead of ChatGPT Dots.
process.env.DOTS_BACKEND ??= "meta";
await import("../dist/index.js");
