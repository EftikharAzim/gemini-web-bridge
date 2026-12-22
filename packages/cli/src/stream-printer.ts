// Trailing Markdown closing delimiters sit at the end of partial DOM snapshots while Gemini is
// still streaming tokens inside an open element (<code-block>, <strong>, <code>, KaTeX, etc.).
// Holding back only the trailing closer allows incremental stdout writes without premature fences.
const UNSTABLE_TRAILING_MD_CLOSERS = /(?:\n`{3,}|\n~{3,}|\n\$\$|[`*~_$]+)$/;

function longestCommonPrefix(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) {
    i += 1;
  }
  return i;
}

export interface StreamPrinter {
  onDelta(snapshot: string): void;
  onFinal(finalText: string): void;
}

export function createStreamPrinter(
  format: "markdown" | "text",
  write: (chunk: string) => void = (chunk) => {
    process.stdout.write(chunk);
  },
): StreamPrinter {
  let printed = "";

  const advanceTo = (target: string, isFinal: boolean): void => {
    if (target.startsWith(printed)) {
      const tail = target.slice(printed.length);
      if (tail) {
        write(tail);
        printed = target;
      }
      return;
    }

    const lcp = longestCommonPrefix(printed, target);
    const printedRemainder = printed.slice(lcp);

    // Realign when an earlier DOM node hydrated mid-stream (e.g. ``` -> ```ts) without repeating text.
    if (printedRemainder.length >= 3) {
      const realignIdx = target.indexOf(printedRemainder, lcp);
      if (realignIdx !== -1) {
        const tail = target.slice(realignIdx + printedRemainder.length);
        if (tail) {
          write(tail);
        }
        printed = target;
        return;
      }
    }

    if (isFinal) {
      const replacement = target.slice(lcp);
      if (replacement) {
        write(printed.length > 0 && !printed.endsWith("\n") ? `\n${replacement}` : replacement);
      }
      printed = target;
    }
  };

  return {
    onDelta(snapshot: string): void {
      const stable =
        format === "markdown" ? snapshot.replace(UNSTABLE_TRAILING_MD_CLOSERS, "") : snapshot;
      if (stable.length > 0) {
        advanceTo(stable, false);
      }
    },
    onFinal(finalText: string): void {
      advanceTo(finalText, true);
      write("\n");
    },
  };
}
