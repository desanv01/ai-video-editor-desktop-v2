import { useState } from "react";
import type { SemanticRenderSlide } from "../types/api";
import { useSlidePreview } from "./useSlidePreview";

function Thumbnail({ slide }: { slide?: SemanticRenderSlide }) {
  const preview = useSlidePreview(null, slide?.image_url);
  return preview.url
    ? <img className="aspect-video w-full object-contain" alt="" src={preview.url} />
    : <span className="line-clamp-2">{slide?.title || "Slide"}</span>;
}

export function SlideGallery({ slides, count, index, choose }: {
  slides: SemanticRenderSlide[];
  count: number;
  index: number | null;
  choose: (index: number) => void;
}) {
  const [filter, setFilter] = useState("");
  const [deck, setDeck] = useState("");
  const [page, setPage] = useState(0);
  const decks = Array.from(new Set(slides.map(s => s.source_filename).filter(Boolean)));
  const matches = Array.from({length: count}, (_, i) => i).filter(i => {
    const slide = slides[i];
    return (!deck || slide?.source_filename === deck) &&
      (!filter || String(i + 1) === filter || slide?.title?.toLowerCase().includes(filter.toLowerCase()));
  });
  const position = matches.indexOf(index ?? -1);
  if (!count) return <p>No slide pages available. Add course slides or choose lecturer only.</p>;
  return <div className="space-y-2" onKeyDown={event => {
    if (!(event.target instanceof HTMLButtonElement)) return;
    const direction = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (direction && matches[position + direction] != null) {
      event.preventDefault();
      choose(matches[position + direction]);
      setPage(Math.floor((position + direction) / 6));
    }
  }}>
    {decks.length > 1 && <select className="w-full rounded bg-surface-raised p-2" aria-label="Slide deck" value={deck} onChange={e => { setDeck(e.target.value); setPage(0); }}>
      <option value="">All decks</option>{decks.map(name => <option key={name} value={name!}>{name}</option>)}
    </select>}
    <input type="search" className="w-full rounded bg-surface-raised p-2" value={filter} onChange={e => {setFilter(e.target.value); setPage(0);}} aria-label="Find slides" placeholder="Page number or slide title" />
    <div className="flex justify-between">
      <button type="button" disabled={position <= 0} className="underline disabled:opacity-50" onClick={() => {choose(matches[position-1]); setPage(Math.floor((position-1)/6));}}>Previous slide</button>
      <button type="button" disabled={position + 1 >= matches.length} className="underline disabled:opacity-50" onClick={() => {choose(matches[position+1]); setPage(Math.floor((position+1)/6));}}>Next slide</button>
    </div>
    <div className="grid grid-cols-3 gap-1">
      {matches.slice(page*6, page*6+6).map(i => <button type="button" key={i} className="rounded border border-surface-border p-1 aria-pressed:border-accent" title={slides[i]?.title} aria-label={"Slide " + (i+1)} aria-pressed={i === index} onClick={() => choose(i)}>
        <Thumbnail slide={slides[i]} />{i+1}
      </button>)}
    </div>
    {!matches.length && <p>No matching slides</p>}
    {matches.length > 6 && <div className="flex items-center justify-between">
      <button type="button" className="underline disabled:opacity-50" disabled={!page} onClick={() => setPage(page-1)}>Back six</button>
      {page+1} / {Math.ceil(matches.length/6)}
      <button type="button" className="underline disabled:opacity-50" disabled={(page+1)*6 >= matches.length} onClick={() => setPage(page+1)}>Next six</button>
    </div>}
  </div>;
}
