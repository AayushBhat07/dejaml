import { useState } from "react";

import { drawFits, drawStopped } from "../lab/fit-scenes";
import { Model } from "../lab/Model";
import { Icon } from "./Icon";

/** One side of the panel. Each line of its list has one object in the drawing, and pointing at either marks both. */
export function Fit({ good = false, title, items }: { good?: boolean; title: string; items: string[] }) {
  const [picked, setPicked] = useState<number | null>(null);
  return (
    <div data-good={good || undefined}>
      <Model draw={good ? drawFits : drawStopped} playMs={2400} picked={picked} onPick={setPicked} />
      <h3>
        <Icon name={good ? "done" : "alert"} /> {title}
      </h3>
      <ul data-picking={picked !== null}>
        {items.map((item, index) => (
          <li
            key={item}
            tabIndex={0}
            data-picked={picked === index}
            onPointerEnter={(event) => event.pointerType === "mouse" && setPicked(index)}
            onPointerLeave={(event) => event.pointerType === "mouse" && setPicked(null)}
            onFocus={() => setPicked(index)}
            onBlur={() => setPicked(null)}
            onClick={() => setPicked(index)}
          >
            <Icon name={good ? "check" : "minus"} />
            {item}
          </li>
        ))}
      </ul>
    </div>
  );
}
