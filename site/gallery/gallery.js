// The gallery's filters and search. The list works without them; the address keeps the choice, so it can be shared.
const $ = (id) => document.getElementById(id);
const rows = [...document.querySelectorAll(".study")];
const chips = [...document.querySelectorAll("[data-verdict-choice]")];
const plain = (text) => text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
const texts = rows.map((row) => plain(row.dataset.text));
const start = new URLSearchParams(location.search);
let verdict = chips.some((chip) => chip.dataset.verdictChoice === start.get("verdict")) ? start.get("verdict") : "";
$("q").value = start.get("q") ?? "";
if ([...$("model").options].some((option) => option.value === start.get("model"))) $("model").value = start.get("model");

function apply() {
  const terms = plain($("q").value).split(/\s+/).filter(Boolean);
  const model = $("model").value;
  let shown = 0;
  rows.forEach((row, i) => {
    const match =
      (!verdict || row.dataset.verdictFilter === verdict) && (!model || row.dataset.model === model) && terms.every((term) => texts[i].includes(term));
    row.hidden = !match;
    if (match) shown += 1;
  });
  for (const chip of chips) chip.setAttribute("aria-pressed", String(chip.dataset.verdictChoice === verdict));
  $("none").hidden = shown > 0;
  $("count").textContent = shown === rows.length ? `${shown} ${shown === 1 ? "study" : "studies"}` : `${shown} of ${rows.length} studies`;
  const query = new URLSearchParams(Object.entries({ q: $("q").value.trim(), verdict, model }).filter(([, value]) => value)).toString();
  history.replaceState(null, "", `${location.pathname}${query ? `?${query}` : ""}${location.hash}`);
}

$("controls").hidden = $("count").hidden = false;
$("controls").addEventListener("submit", (event) => event.preventDefault());
$("q").addEventListener("input", apply);
$("model").addEventListener("change", apply);
for (const chip of chips)
  chip.addEventListener("click", () => {
    verdict = chip.dataset.verdictChoice;
    apply();
  });
$("clear").addEventListener("click", () => {
  verdict = $("q").value = $("model").value = "";
  apply();
  $("q").focus();
});
apply();
