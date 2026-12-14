/** HEAD metadata used to tell whether a Skillsui-managed download changed. */
export async function fetchHttpMeta(
  url: string
): Promise<{ etag: string | null; lastModified: string | null }> {
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(15_000),
      headers: { 'User-Agent': 'skillsui/0.1' },
    });
    if (!response.ok) return { etag: null, lastModified: null };
    return {
      etag: response.headers.get('etag'),
      lastModified: response.headers.get('last-modified'),
    };
  } catch {
    return { etag: null, lastModified: null };
  }
}
