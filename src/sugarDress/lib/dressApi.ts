/** Public dress calls go through FastAPI, which proxies to the Vite handlers. */
export const DRESS_API = "/api/dress-api";

export function dressUrl(path: string): string {
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${DRESS_API}${suffix}`;
}

function dressApiHeaders(init?: RequestInit): Headers {
  const headers = new Headers(init?.headers)
  const token = import.meta.env.VITE_DRESS_API_TOKEN?.trim()
  if (token && !headers.has('X-Dress-Api-Token')) {
    headers.set('X-Dress-Api-Token', token)
  }
  return headers
}

export async function dressFetch(path: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(dressUrl(path), {
      ...init,
      headers: dressApiHeaders(init),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/failed to fetch|networkerror|load failed/i.test(message)) {
      throw new Error(
        "Dress API unreachable. Keep the API on :8090 and npm run dev on :5080 running, then try again.",
      );
    }
    throw err instanceof Error ? err : new Error(message);
  }
}
