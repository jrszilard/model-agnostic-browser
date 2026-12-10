import type { Observation, ActionResult, HandoffEvent, TabInfo } from '@ai-in-browser/protocol';

const COMPACT_MAX_OPTS = 12;
const COMPACT_DIGEST_CAP = 500;

/** Lean JSON the AI can act on: refs + roles + names + any <select> options. */
export function formatObservation(o: Observation): string {
  const elements = o.elements.map((e) => ({
    ref: e.ref,
    role: e.role,
    name: e.name,
    ...(e.widget ? { widget: e.widget } : {}),
    ...(e.value ? { value: e.value } : {}),
    ...(e.options ? { options: e.options } : {}),
    ...(e.required ? { required: true } : {}),
  }));
  return JSON.stringify(
    {
      observationId: o.observationId,
      url: o.url,
      title: o.title,
      captchaPresent: o.captchaPresent,
      elements,
      textDigest: o.textDigest,
    },
    null,
    2,
  );
}

/**
 * Ultra-compact line-oriented observation (~10-15x fewer tokens than pretty JSON).
 * Omits empty nameless links, caps long <select> previews (select returns full
 * availableOptions on no_match), and trims textDigest.
 */
export function formatObservationCompact(o: Observation): string {
  const lines: string[] = [
    `obs: ${o.observationId} | ${o.title} | ${o.url}${o.captchaPresent ? ' | CAPTCHA=true' : ''}`,
  ];
  let skipped = 0;
  for (const e of o.elements) {
    if (e.role === 'link' && !e.name && !e.value && !e.widget) {
      skipped++;
      continue;
    }
    const parts = [`${e.ref} ${e.role}`];
    if (e.name) parts.push(JSON.stringify(e.name.slice(0, 80)));
    if (e.widget) parts.push(`[${e.widget}]`);
    if (e.required) parts.push('*req');
    if (e.value) parts.push(`val=${JSON.stringify(e.value.slice(0, 60))}`);
    if (e.options && e.options.length > 0) {
      const shown = e.options.slice(0, COMPACT_MAX_OPTS).join(' | ');
      const extra = e.options.length > COMPACT_MAX_OPTS ? ` (+${e.options.length - COMPACT_MAX_OPTS} more)` : '';
      parts.push(`opts=[${shown}${extra}]`);
    }
    lines.push(parts.join(' '));
  }
  if (skipped > 0) lines.push(`(${skipped} unlabeled decorative links omitted)`);
  if (o.textDigest) lines.push(`text: ${o.textDigest.slice(0, COMPACT_DIGEST_CAP)}`);
  return lines.join('\n');
}

/** Readable summary of an action outcome + the post-action page (when executed). */
export function formatResult(r: ActionResult): string {
  const lines = [`status: ${r.status}`, `risk: ${r.decision.risk}`, `reason: ${r.decision.reason}`];
  if (r.approvedBy) lines.push(`approvedBy: ${r.approvedBy}`);
  if (r.error) lines.push(`error: ${r.error}`);
  if (r.availableOptions) lines.push(`availableOptions: ${r.availableOptions.join(', ')}`);
  let text = lines.join('\n');
  if (r.observation) text += `\n\n--- page after action ---\n${formatObservation(r.observation)}`;
  return text;
}

/** Compact action outcome + compact post-action observation (saves ~10x tokens/turn). */
export function formatResultCompact(r: ActionResult): string {
  const lines = [`status: ${r.status} | risk: ${r.decision.risk} (${r.decision.reason})`];
  if (r.approvedBy) lines.push(`approvedBy: ${r.approvedBy}`);
  if (r.error) lines.push(`error: ${r.error}`);
  if (r.availableOptions) lines.push(`availableOptions: ${r.availableOptions.join(', ')}`);
  if (r.observation) {
    lines.push('--- page ---');
    lines.push(formatObservationCompact(r.observation));
  }
  return lines.join('\n');
}

export function formatTabs(tabs: TabInfo[]): string {
  if (tabs.length === 0) return 'No scriptable http/https tabs open.';
  return tabs
    .map((t) => `#${t.tabId}${t.bound ? ' [ATTACHED]' : ''}${t.active ? ' (active)' : ''} — ${t.title || '(untitled)'} — ${t.url}`)
    .join('\n');
}

/** One-line handoff summary (outcome + reason) for the await_human tool result. */
export function formatHandoff(h: HandoffEvent): string {
  return `handoff outcome: ${h.outcome}\nreason: ${h.reason}`;
}
