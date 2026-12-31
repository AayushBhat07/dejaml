import { describe, expect, it } from "vitest";

import { parseArxivId, readAbstractPage } from "./arxiv.js";

describe("parseArxivId", () => {
  it.each([
    ["https://arxiv.org/abs/2207.07048", "2207.07048"],
    ["https://arxiv.org/pdf/2207.07048v2.pdf", "2207.07048v2"],
    ["http://www.arxiv.org/html/2207.07048v1/", "2207.07048v1"],
    ["arxiv.org/abs/2207.07048?context=cs#top", "2207.07048"],
    ["arXiv: 2207.07048v3", "2207.07048v3"],
    [" 0704.0001 ", "0704.0001"],
    ["https://arxiv.org/abs/math.GT/0309136", "math.GT/0309136"],
    ["hep-th/9901001v1", "hep-th/9901001v1"],
  ])("reads %s", (input, id) => expect(parseArxivId(input)).toBe(id));

  it.each([
    "",
    "2207.070",
    "https://example.com/abs/2207.07048",
    "https://arxiv.org.evil.example/abs/2207.07048",
    "https://evil.arxiv.org/abs/2207.07048",
    "https://arxiv.org/list/cs.LG/recent",
    "https://arxiv.org/abs/../../api/query",
    "https://arxiv.org/abs/2207.07048/../../x",
    "2207.07048&id_list=1",
    "file:///etc/passwd",
  ])("refuses %s", (input) => expect(parseArxivId(input)).toBeNull());
});

describe("readAbstractPage", () => {
  const page = (id: string, title: string, history = "") =>
    `<head><meta name="citation_title" content="${title}" /><meta name="citation_arxiv_id" content="${id}" /></head>${history}`;

  it("reads the title and the version the page is about", () => {
    const history = '<a href="/abs/2207.07048v1">[v1]</a> <strong>[v2]</strong>';
    expect(readAbstractPage(page("2207.07048", "Leakage &amp; the\n Crisis: it&#39;s &#x3b1; &#0;", history), "2207.07048")).toEqual({
      id: "2207.07048v2",
      title: "Leakage & the Crisis: it's \u03b1 &#0;",
    });
  });

  it("keeps the version that was asked for", () => {
    expect(readAbstractPage(page("2207.07048", "T", "<strong>[v1]</strong>"), "2207.07048v1")?.id).toBe("2207.07048v1");
    expect(readAbstractPage(page("2207.07048", "T"), "2207.07048")?.id).toBe("2207.07048");
  });

  it("ignores a page about another paper and a page without a title", () => {
    expect(readAbstractPage(page("1111.11111", "Other"), "2207.07048")).toBeNull();
    expect(readAbstractPage("<html>Rate exceeded.</html>", "2207.07048")).toBeNull();
  });
});
