import { Fragment, useId, useState, type ReactNode } from "react";

export type AccordionGroup = { about: string; items: ReadonlyArray<{ ask: string; answer: ReactNode }> };

/** Numbered questions in named groups. One answer is open at a time across all groups, and the first starts open. */
export function Accordion({ groups }: { groups: readonly AccordionGroup[] }) {
  const id = useId();
  const [open, setOpen] = useState<number | null>(1);
  let count = 0;
  return (
    <div className="accordion">
      {groups.map((group) => (
        <Fragment key={group.about}>
          <h3>{group.about}</h3>
          <div>
            {group.items.map((item) => {
              const number = ++count;
              const isOpen = open === number;
              return (
                <div className="accordion-item" data-open={isOpen} key={item.ask}>
                  <h4>
                    <button
                      type="button"
                      id={`${id}-ask-${number}`}
                      aria-expanded={isOpen}
                      aria-controls={`${id}-answer-${number}`}
                      onClick={() => setOpen(isOpen ? null : number)}
                    >
                      <span className="accordion-number" aria-hidden="true">
                        {String(number).padStart(2, "0")}
                      </span>
                      <span className="accordion-title">{item.ask}</span>
                      <span className="accordion-mark" aria-hidden="true">
                        <svg
                          viewBox="0 0 16 16"
                          width="16"
                          height="16"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                        >
                          <path d="M8 3v10M3 8h10" />
                        </svg>
                      </span>
                    </button>
                  </h4>
                  <div className="accordion-answer" id={`${id}-answer-${number}`} role="group" aria-labelledby={`${id}-ask-${number}`}>
                    <div>
                      <p>{item.answer}</p>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </Fragment>
      ))}
    </div>
  );
}
