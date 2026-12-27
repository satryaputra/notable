// Minimal fail-closed Worker for the Phase 1 private preview proof of concept.
// Serves a single static smoke probe only on the exact configured stable
// Preview host, after Cloudflare Access has authenticated the request.
// It exposes no application, static assets, bindings, environment values or
// request headers, and never follows or issues redirects.

export const PROBE_PATH = "/__preview_probe";
export const PROBE_BODY = "notable-preview-private-probe/1\n";
export const ROBOTS_TAG = "noindex, nofollow";
export const STABLE_HOST_PATTERN = /^pr-[1-9][0-9]*\.notable-preview\.satryaputra\.com$/;

export function isAllowedStableHost(host) {
  return typeof host === "string" && STABLE_HOST_PATTERN.test(host);
}

function baseHeaders() {
  return {
    "content-type": "text/plain; charset=utf-8",
    "x-robots-tag": ROBOTS_TAG,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
}

function deny(status, message) {
  return new Response(`${message}\n`, { status, headers: baseHeaders() });
}

export default {
  async fetch(request, env, ctx) {
    const allowedHost = env?.PREVIEW_ALLOWED_HOST;
    if (!isAllowedStableHost(allowedHost)) {
      return deny(403, "forbidden");
    }

    let url;
    try {
      url = new URL(request.url);
    } catch {
      return deny(403, "forbidden");
    }

    // HTTPS on the exact canonical stable host only: rejects plain HTTP,
    // version-specific Preview URLs, the production domain, workers.dev,
    // lookalikes and port variants.
    if (url.protocol !== "https:" || url.host !== allowedHost) {
      return deny(403, "forbidden");
    }

    // Prevent Host-header spoofing from disagreeing with the routed URL.
    const hostHeader = request.headers.get("host");
    if (hostHeader !== null && hostHeader !== allowedHost) {
      return deny(403, "forbidden");
    }

    // Fail closed when Cloudflare Access did not authenticate this invocation.
    if (!ctx?.access) {
      return deny(403, "access required");
    }

    if (url.pathname !== PROBE_PATH || url.search !== "" || url.hash !== "") {
      return deny(404, "not found");
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return deny(403, "forbidden");
    }

    return new Response(request.method === "HEAD" ? null : PROBE_BODY, {
      status: 200,
      headers: baseHeaders(),
    });
  },
};
