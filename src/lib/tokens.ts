/** CSS-token helpers for chrome that must not hard-code hex. */

/** Single fallback when an agent has no accent — replaces duplicated #8b95a7. */
export const KEEL_AGENT_FALLBACK = "var(--keel-agent-fallback)";

/** Resolve an agent accent to a CSS value (catalogue hex or fallback token). */
export function agentAccent(accent: string | null | undefined): string {
  const value = accent?.trim();
  return value ? value : KEEL_AGENT_FALLBACK;
}

/**
 * The fold curve, `--keel-ease-fold`, for motion run from script: the Web
 * Animations API takes an easing string and cannot read a `var()`. The test
 * beside this holds it to the CSS token, so the two cannot drift apart.
 */
export const EASE_FOLD = "cubic-bezier(0.32, 0.72, 0, 1)";
