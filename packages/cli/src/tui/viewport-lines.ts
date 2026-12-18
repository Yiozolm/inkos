const ANSI_CSI_RE = /^\x1b\[[0-9;]*[a-zA-Z]/;
const ANSI_SGR_RE = /^\x1b\[([0-9;]*)m/;
const RESET_CODE = "\x1b[0m";

/**
 * Compute terminal cell width of a single Unicode code point.
 * Handles East Asian Wide / Fullwidth CJK characters, emoji, and zero-width combining marks.
 */
export function codePointDisplayWidth(codePoint: number): number {
  if (codePoint === 0) return 0;
  // Control chars
  if (codePoint < 32 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
  // Zero-width joiners, variation selectors, combining marks
  if (
    codePoint === 0x200b
    || codePoint === 0x200c
    || codePoint === 0x200d
    || codePoint === 0xfeff
    || (codePoint >= 0x0300 && codePoint <= 0x036f)
    || (codePoint >= 0x1ab0 && codePoint <= 0x1aff)
    || (codePoint >= 0x1dc0 && codePoint <= 0x1dff)
    || (codePoint >= 0x20d0 && codePoint <= 0x20ff)
    || (codePoint >= 0xfe00 && codePoint <= 0xfe0f)
    || (codePoint >= 0xfe20 && codePoint <= 0xfe2f)
    || (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  ) {
    return 0;
  }
  // East Asian Wide & Fullwidth ranges + common emoji blocks
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f)
    || codePoint === 0x2329
    || codePoint === 0x232a
    || (codePoint >= 0x2e80 && codePoint <= 0x303e)
    || (codePoint >= 0x3040 && codePoint <= 0xa4cf)
    || (codePoint >= 0xac00 && codePoint <= 0xd7a3)
    || (codePoint >= 0xf900 && codePoint <= 0xfaff)
    || (codePoint >= 0xfe10 && codePoint <= 0xfe19)
    || (codePoint >= 0xfe30 && codePoint <= 0xfe6f)
    || (codePoint >= 0xff00 && codePoint <= 0xff60)
    || (codePoint >= 0xffe0 && codePoint <= 0xffe6)
    || (codePoint >= 0x1f300 && codePoint <= 0x1faf8)
    || (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Measure visible terminal columns of a string, ignoring ANSI CSI escapes. */
export function displayWidth(text: string): number {
  let width = 0;
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b) {
      const match = ANSI_CSI_RE.exec(text.slice(i));
      if (match) {
        i += match[0].length;
        continue;
      }
    }
    const cp = text.codePointAt(i)!;
    width += codePointDisplayWidth(cp);
    i += cp > 0xffff ? 2 : 1;
  }
  return width;
}

/**
 * Hard-wrap text to fit strictly within `maxWidth` terminal cells per line,
 * preserving ANSI SGR sequences (such as bold) across wrapped line breaks.
 */
export function wrapTerminalLines(text: string, maxWidth: number): string[] {
  const limit = Math.max(1, Math.floor(maxWidth));
  const rawLines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const result: string[] = [];

  for (const rawLine of rawLines) {
    if (rawLine.length === 0) {
      result.push("");
      continue;
    }

    let current = "";
    let currentWidth = 0;
    let activeBold = false;
    let i = 0;

    while (i < rawLine.length) {
      if (rawLine.charCodeAt(i) === 0x1b) {
        const sgr = ANSI_SGR_RE.exec(rawLine.slice(i));
        if (sgr) {
          const seq = sgr[0];
          const params = sgr[1] ?? "";
          if (params === "" || params === "0") activeBold = false;
          else if (params.split(";").includes("1")) activeBold = true;
          else if (params.split(";").includes("22")) activeBold = false;
          current += seq;
          i += seq.length;
          continue;
        }
        const csi = ANSI_CSI_RE.exec(rawLine.slice(i));
        if (csi) {
          i += csi[0].length;
          continue;
        }
      }

      const cp = rawLine.codePointAt(i)!;
      const charLen = cp > 0xffff ? 2 : 1;
      const ch = rawLine.slice(i, i + charLen);
      const chWidth = codePointDisplayWidth(cp);

      if (currentWidth > 0 && currentWidth + chWidth > limit) {
        result.push(activeBold ? `${current}\x1b[22m` : current);
        current = activeBold ? `\x1b[1m${ch}` : ch;
        currentWidth = chWidth;
      } else {
        current += ch;
        currentWidth += chWidth;
      }
      i += charLen;
    }

    // Close unclosed bold at end of line without emitting full \x1b[0m reset
    // so Ink's parent <Text color={...}> remains intact.
    const finalized = activeBold && !current.endsWith("\x1b[22m") && !current.endsWith(RESET_CODE)
      ? `${current}\x1b[22m`
      : current;
    result.push(finalized);
  }

  return result;
}
