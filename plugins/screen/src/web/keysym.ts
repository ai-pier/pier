/**
 * Maps browser KeyboardEvent keys to X11 KeySym values used by RFB KeyEvent (RFC 6143 §7.5.4).
 */

const NAMED_KEYSYMS: Readonly<Record<string, number>> = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Pause: 0xff13,
  ScrollLock: 0xff14,
  Escape: 0xff1b,
  Delete: 0xffff,
  Home: 0xff50,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  PageUp: 0xff55,
  PageDown: 0xff56,
  End: 0xff57,
  Insert: 0xff63,
  ContextMenu: 0xff67,
  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
  Shift: 0xffe1,
  Control: 0xffe3,
  CapsLock: 0xffe5,
  Meta: 0xffe7,
  Alt: 0xffe9,
  AltGraph: 0xfe03,
};

const RIGHT_MODIFIER_KEYSYMS: Readonly<Record<string, number>> = {
  ShiftRight: 0xffe2,
  ControlRight: 0xffe4,
  MetaRight: 0xffe8,
  AltRight: 0xffea,
};

export function keyboardEventToKeysym(ev: Pick<KeyboardEvent, 'key' | 'code'>): number | undefined {
  if (ev.code && ev.code in RIGHT_MODIFIER_KEYSYMS) {
    return RIGHT_MODIFIER_KEYSYMS[ev.code];
  }
  if (ev.key in NAMED_KEYSYMS) {
    return NAMED_KEYSYMS[ev.key];
  }
  if (ev.key.length === 1) {
    const cp = ev.key.codePointAt(0);
    if (cp === undefined) return undefined;
    // Standard Latin-1 printable range maps directly to X11 KeySym.
    if (cp >= 0x20 && cp <= 0xff) {
      return cp;
    }
    // Unicode KeySym convention: 0x01000000 | Unicode code point.
    if (cp > 0xff && cp <= 0x10ffff) {
      return 0x01000000 | cp;
    }
  }
  return undefined;
}
