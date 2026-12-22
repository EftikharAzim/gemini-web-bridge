// Quill splits newlines into separate <p> elements whose concatenated textContent drops "\n".
// Verify execCommand insertion against the first non-empty line instead of a raw prefix slice.
export function extractComposerVerificationProbe(prompt: string): string {
  const firstLine = prompt
    .replace(/\r\n/g, "\n")
    .split("\n")
    .find((line) => line.trim().length > 0);
  if (!firstLine) {
    return "";
  }
  const trimmed = firstLine.trim();
  return trimmed.slice(0, Math.min(24, trimmed.length));
}

export function setComposerText(composer: Element, prompt: string): void {
  const doc = composer.ownerDocument;
  const view = doc.defaultView;
  const InputEventCtor = view?.InputEvent ?? InputEvent;
  const EventCtor = view?.Event ?? Event;
  const TextAreaCtor = view?.HTMLTextAreaElement;
  const InputCtor = view?.HTMLInputElement;

  if (
    (TextAreaCtor && composer instanceof TextAreaCtor) ||
    (InputCtor && composer instanceof InputCtor)
  ) {
    const field = composer as HTMLTextAreaElement | HTMLInputElement;
    field.focus();
    const proto =
      TextAreaCtor && composer instanceof TextAreaCtor
        ? TextAreaCtor.prototype
        : InputCtor!.prototype;
    const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (nativeSetter) {
      nativeSetter.call(field, prompt);
    } else {
      field.value = prompt;
    }
    field.dispatchEvent(
      new InputEventCtor("input", { bubbles: true, inputType: "insertText", data: prompt }),
    );
    field.dispatchEvent(new EventCtor("change", { bubbles: true }));
    return;
  }

  const el = composer as HTMLElement;
  el.focus();

  // Select existing draft content so execCommand/DOM replacement clears it cleanly.
  const selection = view?.getSelection?.() ?? doc.getSelection?.();
  if (selection) {
    const range = doc.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  let inserted = false;
  try {
    // Deprecated but still the most reliable path for Quill/Angular contenteditable editors.
    inserted = doc.execCommand("insertText", false, prompt);
  } catch {
    inserted = false;
  }

  const probe = extractComposerVerificationProbe(prompt);
  if (!inserted || (probe.length > 0 && !(el.textContent ?? "").includes(probe))) {
    el.innerHTML = "";
    const lines = prompt.replace(/\r\n/g, "\n").split("\n");
    const fragment = doc.createDocumentFragment();
    for (const line of lines) {
      const p = doc.createElement("p");
      if (line.length === 0) {
        p.appendChild(doc.createElement("br"));
      } else {
        p.textContent = line;
      }
      fragment.appendChild(p);
    }
    el.appendChild(fragment);
    el.dispatchEvent(
      new InputEventCtor("input", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: prompt,
      }),
    );
    el.dispatchEvent(new EventCtor("change", { bubbles: true }));
  }
}
