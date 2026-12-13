// ./plugin/src/network_policy.ts

export function local_host(host: string): boolean {
  host = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1") {
    return true;
  }
  if (/^f[cd][0-9a-f]{2}:/.test(host)) {
    return true;
  }
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) {
    return false;
  }
  const [a, b] = parts.map(Number);

  return a === 127 || a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168;
}


export function check_transport(value: string): URL {
  const url = new URL(value);
  if (url.username || url.password || !["http:", "https:"].includes(url.protocol)) {
    throw new Error("Invalid server address");
  }
  if (url.protocol !== "https:" && !local_host(url.hostname)) {
    throw new Error("HTTPS is required for public servers.");
  }

  return url;
}
