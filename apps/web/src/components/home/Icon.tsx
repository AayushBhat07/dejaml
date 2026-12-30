const CIRCLE = "M14.5 8a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0Z";
const PATHS = {
  alert: `${CIRCLE}M8 4.8v3.7M8 11v.1`,
  done: `${CIRCLE}M5.2 8.2l2 2 3.6-4.2`,
  minus: "M3.5 8h9",
  check: "m3 8.5 3.2 3.2L13 4.8",
  arrow: "M3 8h10M9 4l4 4-4 4",
};

/** A small line icon; the text beside it says the same thing. */
export function Icon({ name }: { name: keyof typeof PATHS }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
