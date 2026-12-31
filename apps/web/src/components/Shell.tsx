import type { ReactNode } from "react";

import type { ReplaySource } from "../lib/run-client";
import { LINKS } from "../lib/site-links";
import { SiteFooter } from "./SiteFooter";

export function Shell({
  replay,
  wide = false,
  studies = false,
  children,
}: {
  replay: ReplaySource | null;
  wide?: boolean;
  /** Offer the past studies page. */ studies?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="shell">
      <a className="skip-link" href="#content">
        Skip to the content
      </a>
      <header className="topbar">
        <a className="brand" href="/">
          <span className="brand-name">DéjàML</span>
          <span className="brand-tagline">Same claim. One more run.</span>
        </a>
        {/* A running study keeps the whole width and nothing that leads away from it by accident. */}
        {wide ? null : (
          <nav className="site-nav" aria-label="Main">
            <a href="/#how-it-works">How it works</a>
            <a href="/#results">Results</a>
            <a href="/#papers">Which papers work</a>
            <a href="/#questions">Questions</a>
            <a href={LINKS.gallery}>Gallery</a>
            {studies ? <a href="/studies">Past studies</a> : null}
          </nav>
        )}
      </header>
      {replay ? (
        <div className="banner" role="note">
          {replay.kind === "recorded"
            ? `Recorded replay: no backend is connected, so studies replay a real run of the curated paper recorded on ${replay.recordedAt.slice(0, 10)}. Nothing is executed now.`
            : "Example replay: no backend is connected, so studies replay a prepared run of the curated paper built from the verified Phase 3 results. Nothing is executed."}
        </div>
      ) : null}
      <main className="content" id="content" tabIndex={-1} data-wide={wide}>
        {children}
      </main>
      {wide ? null : <SiteFooter />}
    </div>
  );
}
