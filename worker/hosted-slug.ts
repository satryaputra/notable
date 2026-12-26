// Publication slugs are readable addresses, never credentials. Titles
// produce a slug on first publication; collisions take numbered suffixes.

export const HOSTED_SLUG_MAX = 80;
export const HOSTED_SLUG_FALLBACK = "note";

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type HostedSlugValidation =
  | { ok: true; slug: string }
  | { ok: false; reason: "invalid"; message: string };

function isAscii(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 127) return false;
  }
  return true;
}

export function slugFromTitle(title: string, fallback = HOSTED_SLUG_FALLBACK): string {
  const ascii = isAscii(title) ? title : title.replace(/[^\x20-\x7E]/g, " ");
  const collapsed = ascii
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  const trimmed = collapsed.slice(0, HOSTED_SLUG_MAX).replace(/-+$/g, "");
  return trimmed.length > 0 ? trimmed : fallback;
}

export function validateHostedSlug(raw: string): HostedSlugValidation {
  const slug = raw.trim();
  if (
    slug.length < 1 ||
    slug.length > HOSTED_SLUG_MAX ||
    !isAscii(slug) ||
    !SLUG_PATTERN.test(slug)
  ) {
    return {
      ok: false,
      reason: "invalid",
      message: "Use letters, numbers, or single hyphens.",
    };
  }
  return { ok: true, slug };
}

export function nextAvailableSlug(base: string, taken: ReadonlySet<string>): string {
  const parsed = validateHostedSlug(base);
  const stem = parsed.ok ? parsed.slug : HOSTED_SLUG_FALLBACK;
  if (!taken.has(stem)) return stem;
  for (let n = 2; n < 10_000; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${stem.slice(0, Math.max(1, HOSTED_SLUG_MAX - suffix.length)).replace(/-+$/g, "")}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error("could not allocate a unique slug");
}
