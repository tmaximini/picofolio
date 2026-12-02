/**
 * Centralized hotkey hook. Supports:
 *  - Single-key bindings ("n", "?", "/")
 *  - Linear-style `g`-prefix chords ("g j", "g h")
 *  - Modifier combos ("cmd+r", "ctrl+k")
 *
 * All mounted `useHotkeys()` calls share one document listener and chord
 * state, so chords (e.g. `g o`) always beat single-key bindings (`o`) across
 * components. Inputs/textareas, open modal dialogs, and focused interactive
 * controls (for Enter/Space) are skipped safely.
 */

import { useEffect } from "react";

type Handler = (e: KeyboardEvent) => void;

type BindingSpec = {
  /** Lowercased key sequence — single key "n", chord "g j", or combo "cmd+r". */
  combo: string;
  handler: Handler;
};

const CHORD_TIMEOUT = 1200;

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function isInteractiveControl(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  return Boolean(
    el.closest('button, a[href], summary, [role="button"], [role="tab"], [role="menuitem"], [role="option"]'),
  );
}

function isModalOpen(): boolean {
  return document.querySelector('[role="dialog"][aria-modal="true"]') != null;
}

function normalizeCombo(combo: string): string {
  return combo.toLowerCase().replace(/\s+/g, " ").trim();
}

function eventToCombo(e: KeyboardEvent): string {
  const parts: string[] = [];
  if (e.metaKey) parts.push("cmd");
  if (e.ctrlKey) parts.push("ctrl");
  if (e.altKey) parts.push("alt");
  if (e.shiftKey && e.key.length > 1) parts.push("shift");
  parts.push(e.key.toLowerCase());
  return parts.join("+");
}

// Single shared registry + chord state across all active useHotkeys() callers.
const registry = new Set<BindingSpec[]>();
let chordPrefix: string | null = null;
let chordTimer: number | null = null;
let listenerAttached = false;

function cancelChord() {
  chordPrefix = null;
  if (chordTimer != null) {
    window.clearTimeout(chordTimer);
    chordTimer = null;
  }
}

function allBindings(): BindingSpec[] {
  const out: BindingSpec[] = [];
  for (const list of registry) out.push(...list);
  return out;
}

function onGlobalKeyDown(e: KeyboardEvent) {
  if (e.defaultPrevented || e.isComposing || e.repeat) return;

  const combo = eventToCombo(e);
  const hasModifier = e.metaKey || e.ctrlKey || e.altKey;
  const inEditable = isEditableTarget(e.target);

  if (inEditable && !hasModifier) return;
  // Don't fire background page hotkeys (e.g. `x`, `n`, `1-9`, `g o`) while a
  // modal dialog is open; modifier combos (e.g. ⌘K) still pass through.
  if (!hasModifier && isModalOpen()) {
    cancelChord();
    return;
  }

  const key = e.key.toLowerCase();
  // Never hijack Enter/Space on focused buttons, links, tabs, or disclosures.
  if (!hasModifier && (key === "enter" || key === " ") && isInteractiveControl(e.target)) {
    cancelChord();
    return;
  }

  const bindings = allBindings();

  // Pending chord wins over single-key bindings — "g o" must beat a lone "o".
  if (chordPrefix && !hasModifier) {
    // Ignore bare modifier keys pressed mid-chord.
    if (key === "shift" || key === "control" || key === "meta" || key === "alt") return;
    const sequence = `${chordPrefix} ${key}`;
    cancelChord();
    for (const b of bindings) {
      if (normalizeCombo(b.combo) === sequence) {
        e.preventDefault();
        b.handler(e);
        return;
      }
    }
  }

  // Exact combo match
  for (const b of bindings) {
    if (normalizeCombo(b.combo) === combo) {
      e.preventDefault();
      b.handler(e);
      cancelChord();
      return;
    }
  }

  // Single-key chord starter?
  if (!hasModifier && bindings.some((b) => normalizeCombo(b.combo).startsWith(`${key} `))) {
    chordPrefix = key;
    chordTimer = window.setTimeout(cancelChord, CHORD_TIMEOUT);
  }
}

export function useHotkeys(bindings: BindingSpec[]) {
  useEffect(() => {
    if (bindings.length === 0) return;
    registry.add(bindings);
    if (!listenerAttached) {
      document.addEventListener("keydown", onGlobalKeyDown);
      listenerAttached = true;
    }
    return () => {
      registry.delete(bindings);
      if (registry.size === 0 && listenerAttached) {
        document.removeEventListener("keydown", onGlobalKeyDown);
        listenerAttached = false;
        cancelChord();
      }
    };
  }, [bindings]);
}
