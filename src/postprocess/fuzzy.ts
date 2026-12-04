import type { ModelOption } from './types.js';

function isWordBoundary(text: string, index: number): boolean {
  if (index === 0) {
    return true;
  }
  const prev = text[index - 1] ?? '';
  return (
    prev === '-' || prev === '_' || prev === '/' || prev === '.' || prev === ':' || prev === ' '
  );
}

function scoreCandidate(candidate: string, query: string): number {
  const target = candidate.toLowerCase();
  if (target === query) {
    return 10_000;
  }
  if (target.startsWith(query)) {
    return 5_000 - (target.length - query.length);
  }
  const subIdx = target.indexOf(query);
  if (subIdx >= 0) {
    const boundaryBonus = isWordBoundary(target, subIdx) ? 400 : 0;
    return 2_500 + boundaryBonus - subIdx * 4 - (target.length - query.length);
  }

  // Fuzzy subsequence match
  let qIdx = 0;
  let score = 0;
  let consecutive = 0;
  let firstMatch = -1;

  for (let tIdx = 0; tIdx < target.length && qIdx < query.length; tIdx++) {
    if (target[tIdx] === query[qIdx]) {
      if (firstMatch < 0) {
        firstMatch = tIdx;
      }
      consecutive++;
      score += 10 + consecutive * 6;
      if (isWordBoundary(target, tIdx)) {
        score += 18;
      }
      qIdx++;
    } else {
      consecutive = 0;
    }
  }

  if (qIdx < query.length) {
    return -1;
  }

  return 500 + score - firstMatch * 2 - (target.length - query.length);
}

export function filterModels(
  models: readonly ModelOption[],
  query: string,
  limit = Number.POSITIVE_INFINITY,
): { items: ModelOption[]; totalMatches: number } {
  const effectiveLimit = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : models.length;
  const normalizedQuery = query.trim().toLowerCase();

  if (normalizedQuery.length === 0) {
    return {
      items: models.slice(0, effectiveLimit),
      totalMatches: models.length,
    };
  }

  const scored: Array<{ model: ModelOption; score: number }> = [];
  for (const model of models) {
    const idScore = scoreCandidate(model.id, normalizedQuery);
    const labelScore = model.label ? scoreCandidate(model.label, normalizedQuery) - 50 : -1;
    const best = Math.max(idScore, labelScore);
    if (best >= 0) {
      scored.push({ model, score: best });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return a.model.id.localeCompare(b.model.id);
  });

  return {
    items: scored.slice(0, effectiveLimit).map((entry) => entry.model),
    totalMatches: scored.length,
  };
}
