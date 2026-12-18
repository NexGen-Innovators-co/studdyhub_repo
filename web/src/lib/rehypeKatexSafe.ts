import rehypeKatex from 'rehype-katex';

// Math in chat messages, notes and posts can contain bad LaTeX (for example
// "\c" in math mode). KaTeX's default strict mode logs a warning for every
// such node on every render, which floods the console and can freeze the tab
// when a post re-renders. Ignore strict warnings, never throw on a bad formula,
// and cap macro expansion so one formula cannot block the main thread.
export const KATEX_OPTIONS = {
  strict: false,
  throwOnError: false,
  maxExpand: 100,
  maxSize: 500,
};

export const SAFE_KATEX_PLUGIN: any = [rehypeKatex, KATEX_OPTIONS];
