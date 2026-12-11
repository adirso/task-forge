type ClipboardWriter = { writeText: (value: string) => Promise<void> };

/** Copy text. `navigator.clipboard` is missing on plain-HTTP origins, such as TaskForge on a LAN address. */
export async function copyText(
  value: string,
  clipboard: ClipboardWriter | undefined = globalThis.navigator?.clipboard,
  fallback: (value: string) => boolean = copyWithSelection,
) {
  if (clipboard) return clipboard.writeText(value);
  if (!fallback(value)) throw new Error("Could not access the clipboard");
}

function copyWithSelection(value: string) {
  const focused = document.activeElement;
  const field = document.createElement("textarea");
  field.value = value;
  field.style.position = "fixed";
  field.style.opacity = "0";
  document.body.append(field);
  field.select();
  try { return document.execCommand("copy"); }
  finally { field.remove(); if (focused instanceof HTMLElement) focused.focus(); }
}
