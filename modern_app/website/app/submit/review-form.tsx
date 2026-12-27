'use client';

import { useState } from 'react';
import { DIMENSIONS } from '../../../reviews/categories';
import { DIMENSION_LABELS, DIMENSION_BLURBS, OUTCOME_LABELS } from '../../labels';
import { submitReviewAction } from '../../actions';
import { initialScores, tapDimension, ratedCountLabel, RECOMMEND_PILLS, outcomePills, SUBMIT_NOTE, type DimensionScores } from '../../rating-form';

// RR-32: the interactive half of the review form — one-tap rating rows and pill
// toggles replace the five N/A dropdowns and the recommend/outcome selects.
// Everything static (the target card, the hint) stays in the server page, and
// the submitted FormData keeps exactly the field names and values
// submitReviewAction has always read: the hidden inputs carry the old names,
// so store validation, rate limits and the moderation queue are untouched.
// Tapping a pill simply selects it; the neutral answer (Skip / Prefer not to
// say) is itself a pill, so no clear gesture is needed.
export default function ReviewForm({ kind, targetKey, targetId, outcomes, maxMonth }: {
  kind: 'recruiter' | 'firm';
  targetKey: string;
  targetId: number;
  outcomes: readonly string[]; // passed from the server: the store owns the enum, and its module touches the database
  maxMonth: string;           // YYYY-MM, the latest month the date field accepts
}) {
  const [scores, setScores] = useState<DimensionScores>(initialScores);
  const [recommend, setRecommend] = useState('');
  const [outcome, setOutcome] = useState('');
  return <form action={submitReviewAction}>
    <input type="hidden" name="kind" value={kind}/>
    <input type="hidden" name="key" value={targetKey}/>
    <input type="hidden" name="targetId" value={targetId}/>
    <div className="field">
      <label htmlFor="rating">Overall experience (required)</label>
      <select id="rating" name="rating" required defaultValue="5">
        {[5, 4, 3, 2, 1].map(value => <option key={value} value={value}>{value} — {['Poor', 'Below average', 'Average', 'Good', 'Excellent'][value - 1]}</option>)}
      </select>
    </div>
    <div className="field">
      <label htmlFor="occurredAt">When did it happen?</label>
      {/* A month picker submits YYYY-MM; the action layer maps it to the month's
          first day, and the store validates the result as a real date. */}
      <input id="occurredAt" name="occurredAt" type="month" max={maxMonth}/>
    </div>
    <div className="field">
      <span className="field-label" id="recommend-label">Would you recommend them?</span>
      <div className="pill-row" role="group" aria-labelledby="recommend-label">
        {RECOMMEND_PILLS.map(pill => <button key={pill.label} type="button" className="pill"
          aria-pressed={recommend === pill.value} onClick={() => setRecommend(pill.value)}>{pill.label}</button>)}
      </div>
      <input type="hidden" name="wouldRecommend" value={recommend}/>
    </div>
    <div className="field">
      <span className="field-label" id="outcome-label">Outcome</span>
      <div className="pill-row" role="group" aria-labelledby="outcome-label">
        {outcomePills(outcomes, OUTCOME_LABELS).map(pill => <button key={pill.label} type="button" className="pill"
          aria-pressed={outcome === pill.value} onClick={() => setOutcome(pill.value)}>{pill.label}</button>)}
      </div>
      <input type="hidden" name="outcome" value={outcome}/>
    </div>
    <div className="rating-header">
      <span className="eyebrow muted">Categories — score at least one</span>
      <span className="rating-counter">{ratedCountLabel(scores)}</span>
    </div>
    <div className="rating-rows">
      {DIMENSIONS.map(dimension => <div className="rating-row" key={dimension}>
        <div className="rating-copy">
          <span className="rating-title">{DIMENSION_LABELS[dimension]}</span>
          <span className="rating-help">{DIMENSION_BLURBS[dimension]}</span>
        </div>
        <div className="rate-buttons" role="group" aria-label={DIMENSION_LABELS[dimension]}>
          {[1, 2, 3, 4, 5].map(value => <button key={value} type="button" className="rate-button"
            aria-pressed={scores[dimension] === String(value)}
            onClick={() => setScores(previous => tapDimension(previous, dimension, String(value)))}>{value}</button>)}
        </div>
        <input type="hidden" name={`dimension_${dimension}`} value={scores[dimension]}/>
      </div>)}
    </div>
    <div className="submit-bar">
      <button className="button-primary" type="submit">Share review →</button>
      <p className="submit-note">{SUBMIT_NOTE}</p>
    </div>
  </form>;
}
