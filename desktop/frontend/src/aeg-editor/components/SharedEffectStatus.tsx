import { useMemo } from "react";
import { sharedEffectSkips } from "../lib/assBuild.ts";
import { docStore } from "../store/docStore.ts";

/** One visible status surface for temporary shared-ASS Effect fallbacks in both editor modes. */
export function SharedEffectStatus() {
  const version = docStore.use(state => state.version);
  const document = docStore.use(state => state.assDocument);
  const skips = useMemo(() => sharedEffectSkips(), [version, document]);
  if (!skips.length) return null;
  return <section className="shared-effect-status" role="status" aria-live="polite">
    <strong>{skips.length} 个 Effects 绑定未应用</strong>
    <ul>{skips.slice(0, 6).map((skip, index) => <li key={skip.eventId ?? `${skip.trackId}:${skip.lang}:${index}`}>
      <span>{skip.trackName} · {skip.lang === "ja" ? "原文" : "译文"}</span>
      <small>{skip.reason}</small>
    </li>)}</ul>
    {skips.length > 6 && <small>另有 {skips.length - 6} 个绑定保留了源 ASS 行。</small>}
  </section>;
}
