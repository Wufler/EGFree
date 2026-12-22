export function fetchEgData(path: string) {
  const key = process.env.EGDATA_API_KEY?.trim();
  if (!key) throw new Error("Missing EGDATA_API_KEY");
  return fetch(`https://api.egdata.app/v1/${path}`, {
    headers: { "X-API-Key": key },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
}
