// navigator.clipboard is missing when the page isn't on https or localhost, so
// fall back to copying out of a throwaway textarea.
export async function copyText(text, root) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* try the old way */ }
  const focused = root.activeElement;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.cssText = "position:fixed;opacity:0";
  try {
    root.appendChild(ta);
    ta.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
    focused?.focus?.();
  }
}
