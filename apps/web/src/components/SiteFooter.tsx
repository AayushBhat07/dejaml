import { LINKS } from "../lib/site-links";

export function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="site-footer-inner">
        <div className="site-footer-lead">
          <p className="brand-name">DéjàML</p>
          <p className="muted">Same claim. One more run.</p>
          <a className="button secondary" href="/#new-study">
            Upload a paper
          </a>
        </div>
        <nav aria-label="This site">
          <h2>This site</h2>
          <a href="/#how-it-works">How it works</a>
          <a href="/#results">Results</a>
          <a href="/#papers">Which papers work</a>
          <a href="/#questions">Questions</a>
        </nav>
        <nav aria-label="The project">
          <h2>The project</h2>
          <a href={LINKS.explainer}>3D walkthrough</a>
          <a href={LINKS.preprint}>Research preprint</a>
          <a href={LINKS.source}>Source code</a>
          <a href={LINKS.changes}>What changed</a>
        </nav>
        <nav aria-label="Help and contact">
          <h2>Help and contact</h2>
          <a href={LINKS.problems}>Report a problem</a>
          <a href={LINKS.author}>About the author</a>
          <a href={LINKS.linkedin}>LinkedIn</a>
          <a href={LINKS.instagram}>Instagram</a>
        </nav>
        <p className="site-footer-end">
          <span>
            © 2026 Aayush Bhat. Free to use under the <a href={LINKS.licence}>MIT licence</a>.
          </span>
          <span>
            <a href="/privacy">Privacy</a>
            <a href="/terms">Terms</a>
          </span>
        </p>
      </div>
    </footer>
  );
}
