// A chosen theme, before anything is painted, so that the other one does not flash (src/theme.ts). A file and not a
// script in the page: the console is served with a policy that runs no script written into a page.
try {
  const theme = localStorage.getItem("theme")
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme
} catch {}
