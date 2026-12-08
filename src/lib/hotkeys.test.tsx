import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "@/components/primitives";
import { colorByOutcome } from "@/features/trades/useTradeChartData";
import type { Trade } from "./trades";
import { useHotkeys } from "./hotkeys";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  return {
    container,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function keydown(key: string, target: EventTarget = document.body, init: KeyboardEventInit = {}) {
  const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(ev);
  return ev;
}

describe("useHotkeys", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("lets a shared chord (g o) beat a sibling component's single-key binding (o)", () => {
    const goOverview = vi.fn();
    const openTrade = vi.fn();
    function AppBindings() {
      useHotkeys([{ combo: "g o", handler: goOverview }]);
      return null;
    }
    function PageBindings() {
      useHotkeys([{ combo: "o", handler: openTrade }]);
      return null;
    }
    const { unmount } = mount(
      <>
        <AppBindings />
        <PageBindings />
      </>,
    );
    keydown("g");
    keydown("o");
    expect(goOverview).toHaveBeenCalledTimes(1);
    expect(openTrade).not.toHaveBeenCalled();
    unmount();
  });

  it("suppresses non-modifier hotkeys while a modal dialog is open", () => {
    const del = vi.fn();
    const openPalette = vi.fn();
    function Bindings() {
      useHotkeys([
        { combo: "x", handler: del },
        { combo: "cmd+k", handler: openPalette },
      ]);
      return <div role="dialog" aria-modal="true" />;
    }
    const { unmount } = mount(<Bindings />);
    keydown("x");
    expect(del).not.toHaveBeenCalled();
    keydown("k", document.body, { metaKey: true });
    expect(openPalette).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("does not hijack Enter when focus is on a button or link", () => {
    const onEnter = vi.fn();
    function Bindings() {
      useHotkeys([{ combo: "enter", handler: onEnter }]);
      return (
        <div>
          <button type="button" id="b">Click</button>
          <a href="#x" id="a">Link</a>
        </div>
      );
    }
    const { unmount } = mount(<Bindings />);
    keydown("Enter", document.getElementById("b")!);
    keydown("Enter", document.getElementById("a")!);
    expect(onEnter).not.toHaveBeenCalled();
    keydown("Enter", document.body);
    expect(onEnter).toHaveBeenCalledTimes(1);
    unmount();
  });
});

describe("frontend fixes", () => {
  it("colorByOutcome paints winning SHORT trades green and losing SHORT trades red", () => {
    const base: Omit<Trade, "executions" | "side"> = {
      id: "t1",
      accountId: "a",
      symbol: "TSLA",
      market: "STOCK",
      tags: [],
    };
    const winningShort: Trade = {
      ...base,
      side: "SHORT",
      executions: [
        { id: "e1", action: "SELL", at: "2026-01-01T15:00:00Z", qty: 10, priceCents: 20000, feeCents: 0 },
        { id: "e2", action: "BUY", at: "2026-01-02T15:00:00Z", qty: 10, priceCents: 18000, feeCents: 0 },
      ],
    };
    const losingShort: Trade = {
      ...base,
      side: "SHORT",
      executions: [
        { id: "e1", action: "SELL", at: "2026-01-01T15:00:00Z", qty: 10, priceCents: 20000, feeCents: 0 },
        { id: "e2", action: "BUY", at: "2026-01-02T15:00:00Z", qty: 10, priceCents: 22000, feeCents: 0 },
      ],
    };
    expect(colorByOutcome(winningShort)).toBe("gain");
    expect(colorByOutcome(losingShort)).toBe("loss");
  });

  it("ErrorBoundary catches render errors and displays the recovery screen", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    function Boom(): ReactNode {
      throw new Error("boom");
    }
    const { container, unmount } = mount(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );
    expect(container.textContent).toContain("This view couldn't be rendered.");
    unmount();
    spy.mockRestore();
  });
});
