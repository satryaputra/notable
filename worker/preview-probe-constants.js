// Runtime-neutral constants shared by the private preview Worker and the Node
// smoke probe. Plain ESM data only: no Worker globals, Node builtins or I/O.

export const PREVIEW_BASE_DOMAIN = "notable-preview.satryaputra.com";
export const STABLE_HOST_PATTERN = /^pr-[1-9][0-9]*\.notable-preview\.satryaputra\.com$/;
export const PROBE_PATH = "/__preview_probe";
export const PROBE_BODY = "notable-preview-private-probe/1\n";
export const ROBOTS_TAG = "noindex, nofollow";
