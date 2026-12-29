import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// jsdom has no canvas; the campus scene skips drawing when getContext returns null.
HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;

// A tree left mounted can still have React work queued when jsdom goes away, which fails the whole run.
afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
});
