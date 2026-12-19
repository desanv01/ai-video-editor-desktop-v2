import { useEffect, useRef, useState } from "react";
import * as api from "../lib/api";
import type { SemanticRenderPlan } from "../types/api";

type SlideEntry = {
  state: "loading" | "ready" | "failed";
  url?: string;
  timer?: number;
};

// Keep only the displayed slide and its immediate neighbours. Fetch through
// the same engine transport as private video resources, including in Electron.
export function useSlidePreview(plan: SemanticRenderPlan | null, imageUrl?: string | null) {
  const cache = useRef(new Map<string, SlideEntry>());
  const [, redraw] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const entries = cache.current;
  function release(key: string, entry: SlideEntry) {
    entries.delete(key);
    window.clearTimeout(entry.timer);
    if (entry.url) URL.revokeObjectURL(entry.url);
  }
  useEffect(() => () => {
    entries.forEach((entry, key) => release(key, entry));
  }, [entries, plan]);

  useEffect(() => {
    const slides = plan?.slides ?? [];
    const index = slides.findIndex(slide => slide.image_url === imageUrl);
    const wanted = new Set([imageUrl, slides[index + 1]?.image_url, slides[index - 1]?.image_url]);
    entries.forEach((entry, key) => {
      if (!imageUrl || !wanted.has(key)) release(key, entry);
    });
    if (!imageUrl) return;
    for (const key of wanted) {
      if (!key || entries.has(key)) continue;
      const entry: SlideEntry = { state: "loading" };
      entries.set(key, entry);
      const current = () => entries.get(key) === entry && entry.state === "loading";
      const fail = () => {
        if (!current()) return;
        window.clearTimeout(entry.timer);
        entry.state = "failed";
        redraw(value => value + 1);
      };
      entry.timer = window.setTimeout(fail, 12000);
      void (async () => {
        if (!key.startsWith("/api/v1/videos/")) throw new Error("Unexpected slide location");
        const blob = await api.fetchEngineResource(key.slice("/api/v1".length), 10000);
        if (!current()) return;
        const image = new Image();
        entry.url = URL.createObjectURL(blob);
        image.src = entry.url;
        await image.decode();
        if (!current()) return;
        if (!image.naturalWidth || !image.naturalHeight) return fail();
        window.clearTimeout(entry.timer);
        entry.state = "ready";
        redraw(value => value + 1);
      })().catch(fail);
    }
    redraw(value => value + 1);
  }, [entries, plan, imageUrl, attempt]);

  const entry = imageUrl ? entries.get(imageUrl) : undefined;
  return {
    url: entry?.state === "ready" ? entry.url : undefined,
    failed: entry?.state === "failed",
    retry() {
      if (entry && imageUrl) release(imageUrl, entry);
      setAttempt(value => value + 1);
    },
  };
}
