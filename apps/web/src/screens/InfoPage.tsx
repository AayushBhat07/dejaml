import { useEffect, type ReactNode } from "react";

import { LINKS } from "../lib/site-links";

export type InfoPageId = "privacy" | "terms" | "missing";

const PAGES: Record<InfoPageId, { title: string; intro: ReactNode; sections: Array<{ title: string; body: ReactNode }> }> = {
  privacy: {
    title: "Privacy",
    intro: (
      <>
        <p>This page describes what the DéjàML software does with what you give it. Last updated 30 December 2026.</p>
      </>
    ),
    sections: [
      {
        title: "What you give us",
        body: (
          <>
            <p>
              A paper as a PDF or an arXiv link, and a repository address if you type one. There are no accounts, so we don't ask for your
              name, email or a password.
            </p>
          </>
        ),
      },
      {
        title: "Where it goes",
        body: (
          <>
            <ul>
              <li>
                <strong>The model provider you pick in the form.</strong> The agents send it text from your paper and from the code
                repository. Its own terms decide how long it keeps that text. Some providers keep it.
              </li>
              <li>
                <strong>GitHub, package sites and data sites.</strong> The server downloads the code, packages and data the study needs.
                Your paper is not sent to them.
              </li>
              <li>
                <strong>arXiv, if you give a link.</strong> The server asks arXiv for that paper.
              </li>
            </ul>
            <p>Nothing is sold, and nothing goes to advertisers.</p>
          </>
        ),
      },
      {
        title: "What is kept on this server",
        body: (
          <>
            <p>
              The file's name and size, the paper's arXiv title and number if it came from a link, what the agents read and wrote (which
              includes passages from your paper), the experiment's logs, and the report. These records stay until the person who runs this
              server deletes them. There is no delete button yet, so ask them. The lab is deleted when the study ends. If the study measured
              its result, a zip with the authors' code and the data is kept so that you can download it; the oldest of these are deleted
              when they take more than 10 GB.
            </p>
          </>
        ),
      },
      {
        title: "Who can see a study",
        body: (
          <>
            <p>
              Anyone who can reach this server and has the study's address can open it. Don't share the address if the study should stay
              private.
            </p>
            <p>
              If the menu shows "Past studies", this server also lists every study, so anyone who can reach it can find yours. That list is
              meant for a server only you use, and is off by default on a shared one.
            </p>
          </>
        ),
      },
      {
        title: "Your browser",
        body: (
          <>
            <p>
              The site sets no cookies and has no tracking. Your browser remembers two things: which study view you last used, and whether
              you asked for a notification when a study ends. Neither leaves your computer.
            </p>
          </>
        ),
      },
      {
        title: "Questions",
        body: (
          <>
            <p>
              Ask the person who runs this server, or <a href={LINKS.problems}>open an issue on GitHub</a>. Issues are public, so leave
              private details out.
            </p>
          </>
        ),
      },
    ],
  },
  terms: {
    title: "Terms",
    intro: (
      <>
        <p>Plain rules for using DéjàML. Last updated 30 December 2026.</p>
      </>
    ),
    sections: [
      {
        title: "What you may upload",
        body: (
          <>
            <p>
              Upload papers you have the right to use and to share with the model provider you pick. Name only public repositories, and
              follow the licences of the code and data they contain.
            </p>
          </>
        ),
      },
      {
        title: "What a verdict is",
        body: (
          <>
            <p>
              A verdict describes one run of one claim, with one version of the code, data and libraries. It is not a judgement of the whole
              paper or of its authors. Don't present it as proof of misconduct. Read the evidence, and talk to the authors before you
              publish a disagreement.
            </p>
          </>
        ),
      },
      {
        title: "Agents make mistakes",
        body: (
          <>
            <p>
              The agents are language models. They can misread a paper or choose the wrong command. The checks around them catch many
              errors, not all. Check anything that matters yourself.
            </p>
          </>
        ),
      },
      {
        title: "Fair use of the server",
        body: (
          <>
            <p>
              Don't use it to attack other systems, to try to escape the lab, or to mine or resell computing time. The person who runs this
              server may stop a study or block access.
            </p>
          </>
        ),
      },
      {
        title: "No warranty",
        body: (
          <>
            <p>
              DéjàML is free, open-source software under the <a href={LINKS.licence}>MIT licence</a>. It comes as it is, without a warranty,
              and its authors are not liable for losses from using it.
            </p>
          </>
        ),
      },
    ],
  },
  missing: {
    title: "Page not found",
    intro: (
      <>
        <p>There is nothing at this address. A study's address looks like /?run= followed by its ID.</p>
        <p>
          <a className="button" href="/">
            Go to the start page
          </a>
        </p>
      </>
    ),
    sections: [],
  },
};

export function InfoPage({ page }: { page: InfoPageId }) {
  const { title, intro, sections } = PAGES[page];
  useEffect(() => {
    const before = document.title;
    document.title = `${title} · DéjàML`;
    return () => {
      document.title = before;
    };
  }, [title]);
  return (
    <article className="info-page">
      <h1>{title}</h1>
      <div className="info-intro">{intro}</div>
      {sections.length > 0 && (
        <div className="cells" data-count={sections.length}>
          {sections.map((section) => (
            <section key={section.title}>
              <h2>{section.title}</h2>
              {section.body}
            </section>
          ))}
        </div>
      )}
    </article>
  );
}
