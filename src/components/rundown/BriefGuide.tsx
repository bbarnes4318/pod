"use client";

// The approved Executive Producer brief, at the top of the research/topic
// picking: what the episode is for and the angle it takes. Renders nothing when
// there is no brief. Evidence notes and segment objectives are shown on the
// topic cards and rundown rows themselves (TopicRundownPicker / RundownTray).

import React from "react";
import type { BriefRundownGuide } from "@/lib/studio/executiveBrief";

export default function BriefGoalBanner({ guide, onOpen }: { guide: BriefRundownGuide | null; onOpen?: () => void }) {
  if (!guide || (!guide.objective && !guide.angle && !guide.thesis)) return null;
  return (
    <section className="studioCard mb-3 briefGoal" aria-label="Production brief" data-testid="rundown-brief">
      <div className="fieldLabel">Your production brief</div>
      {guide.objective && <p className="briefGoalObjective" data-testid="rundown-brief-objective">“{guide.objective}”</p>}
      {guide.angle && <p className="stageHint m-0"><strong>Angle:</strong> {guide.angle}</p>}
      {guide.thesis && <p className="stageHint m-0"><strong>Thesis:</strong> {guide.thesis}</p>}
      {onOpen && <button type="button" className="advLink" onClick={onOpen}>Review or change the brief</button>}
    </section>
  );
}
