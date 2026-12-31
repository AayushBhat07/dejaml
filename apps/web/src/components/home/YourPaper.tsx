import { useState, type ReactNode } from "react";

import { Model } from "../lab/Model";
import { drawDeleted, drawKept, drawSent, type DrawScene } from "../lab/scenes";
import { Icon } from "./Icon";

/** One stop on the paper's way: its model, which opens a little under the pointer, then the words. */
function Stop({ draw, children }: { draw: DrawScene; children: ReactNode }) {
  const [near, setNear] = useState(false);
  return (
    <div onPointerEnter={(event) => event.pointerType === "mouse" && setNear(true)} onPointerLeave={() => setNear(false)}>
      <Model draw={draw} playMs={2600} open={near} />
      {children}
    </div>
  );
}

/** What becomes of an upload, in the order it happens. The privacy page says the same at more length. */
export function YourPaper() {
  return (
    <>
      <div className="cells keeping">
        <Stop draw={drawSent}>
          <p className="keeping-fate">Sent</p>
          <h3>The text of your paper</h3>
          <p>It goes to the model provider you choose in the form. That provider's own rules decide how long it keeps it.</p>
          <p className="keeping-warning">
            <Icon name="alert" />
            Don't upload a paper you are not allowed to share.
          </p>
        </Stop>
        <Stop draw={drawKept}>
          <p className="keeping-fate">Kept</p>
          <h3>The study's record</h3>
          <p>It stays on this server until the person who runs the server deletes it.</p>
          <ul>
            {[
              "The file's name and size",
              "What the agents read and wrote, with passages from your paper",
              "The experiment's logs",
              "The report",
              "A zip of the paper's code and data to download, if there was a result",
            ].map((item) => (
              <li key={item}>
                <Icon name="check" />
                {item}
              </li>
            ))}
          </ul>
        </Stop>
        <Stop draw={drawDeleted}>
          <p className="keeping-fate">Deleted</p>
          <h3>The lab</h3>
          <p>The place your paper's experiment ran in is taken down when the study ends.</p>
          <ul>
            {["The lab itself", "The code and data inside it", "Everything the run left behind"].map((item) => (
              <li key={item}>
                <Icon name="minus" />
                {item}
              </li>
            ))}
          </ul>
        </Stop>
      </div>
      <div className="fit-foot">
        <dl>
          {["adverts", "trackers", "cookies"].map((item) => (
            <div key={item}>
              <dt>{item}</dt>
              <dd>0</dd>
            </div>
          ))}
        </dl>
        <a className="button secondary" href="/privacy">
          Read the privacy page <Icon name="arrow" />
        </a>
      </div>
    </>
  );
}
