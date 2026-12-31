import { useState, type FormEvent } from "react";

/** Fetches a paper by its arXiv link and hands it on exactly like a dropped PDF. */
export function ArxivField({
  onFetch,
  onPaper,
  disabled,
}: {
  onFetch: (link: string) => Promise<File>;
  onPaper: (file: File) => Promise<void>;
  disabled: boolean;
}) {
  const [link, setLink] = useState("");
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!link.trim() || fetching) return;
    setFetching(true);
    setError(null);
    try {
      await onPaper(await onFetch(link.trim()));
      setLink("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The paper could not be fetched.");
    } finally {
      setFetching(false);
    }
  };

  return (
    <form className="stack-tight" onSubmit={(event) => void submit(event)}>
      <div className="arxiv-field">
        <label className="field">
          <span>Or paste an arXiv link</span>
          <input
            type="text"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://arxiv.org/abs/2207.07048"
            value={link}
            disabled={disabled || fetching}
            onChange={(event) => setLink(event.target.value)}
          />
        </label>
        <button className="button secondary" type="submit" disabled={disabled || fetching || !link.trim()}>
          {fetching ? "Getting it…" : "Get paper"}
        </button>
      </div>
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
