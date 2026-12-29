import { useEffect, type ReactNode } from "react";

import { LINKS } from "../lib/site-links";

export type InfoPageId = "privacy" | "terms" | "missing";

const PAGES: Record<InfoPageId, { title: string; body: ReactNode }> = {
  privacy: {
    title: "Privacy",
    body: (
      <>
        <p>This page describes what the DéjàML software does with what you give it. Last updated 30 December 2026.</p>
        <h2>What you give us</h2>
        <p>
          A paper as a PDF, and a repository address if you type one. There are no accounts, so we don't ask for your name, email or a
          password.
        </p>
        <h2>Where it goes</h2>
        <ul>
          <li>
            <strong>The model provider you pick in the form.</strong> The agents send it text from your paper and from the code repository.
            Its own terms decide how long it keeps that text. Some providers keep it.
          </li>
          <li>
            <strong>GitHub, package sites and data sites.</strong> The server downloads the code, packages and data the study needs. Your
            paper is not sent to them.
          </li>
        </ul>
        <p>Nothing is sold, and nothing goes to advertisers.</p>
        <h2>What is kept on this server</h2>
        <p>
          The file's name and size, what the agents read and wrote (which includes passages from your paper), the experiment's logs, and the
          report. These records stay until the person who runs this server deletes them. There is no delete button yet, so ask them. The
          lab, and its copies of the code and data, are deleted when the study ends.
        </p>
        <h2>Who can see a study</h2>
        <p>
          Anyone who can reach this server and has the study's address can open it. Don't share the address if the study should stay
          private.
        </p>
        <h2>Your browser</h2>
        <p>
          The site sets no cookies and has no tracking. Your browser remembers one thing, which study view you last used, and that never
          leaves your computer.
        </p>
        <h2>Questions</h2>
        <p>
          Ask the person who runs this server, or <a href={LINKS.problems}>open an issue on GitHub</a>. Issues are public, so leave private
          details out.
        </p>
      </>
    ),
  },
  terms: {
    title: "Terms",
    body: (
      <>
        <p>Plain rules for using DéjàML. Last updated 30 December 2026.</p>
        <h2>What you may upload</h2>
        <p>
          Upload papers you have the right to use and to share with the model provider you pick. Name only public repositories, and follow
          the licences of the code and data they contain.
        </p>
        <h2>What a verdict is</h2>
        <p>
          A verdict describes one run of one claim, with one version of the code, data and libraries. It is not a judgement of the whole
          paper or of its authors. Don't present it as proof of misconduct. Read the evidence, and talk to the authors before you publish a
          disagreement.
        </p>
        <h2>Agents make mistakes</h2>
        <p>
          The agents are language models. They can misread a paper or choose the wrong command. The checks around them catch many errors,
          not all. Check anything that matters yourself.
        </p>
        <h2>Fair use of the server</h2>
        <p>
          Don't use it to attack other systems, to try to escape the lab, or to mine or resell computing time. The person who runs this
          server may stop a study or block access.
        </p>
        <h2>No warranty</h2>
        <p>
          DéjàML is free, open-source software under the <a href={LINKS.licence}>MIT licence</a>. It comes as it is, without a warranty, and
          its authors are not liable for losses from using it.
        </p>
      </>
    ),
  },
  missing: {
    title: "Page not found",
    body: (
      <>
        <p>There is nothing at this address. A study's address looks like /?run= followed by its ID.</p>
        <p>
          <a className="button" href="/">
            Go to the start page
          </a>
        </p>
      </>
    ),
  },
};

export function InfoPage({ page }: { page: InfoPageId }) {
  const { title, body } = PAGES[page];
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
      {body}
    </article>
  );
}
