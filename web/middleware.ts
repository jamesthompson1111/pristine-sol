// OFAC geoblock — Vercel Edge Middleware.
// Blocks sanctioned jurisdictions using Vercel's IP geolocation headers.
// Everything else passes straight through.

const BLOCKED_COUNTRIES = new Set(["CU", "IR", "KP", "SY", "RU", "BY"]);
// Ukraine subdivisions under Russian occupation (ISO codes as reported by
// x-vercel-ip-country-region): 43 Crimea, 40 Sevastopol, 14 Donetsk, 09 Luhansk.
const BLOCKED_UA_REGIONS = new Set(["43", "40", "14", "09"]);

const BLOCKED_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Not available in your region — Pristine</title>
<style>
  body { margin: 0; background: #0a0a0b; color: #f2f0eb; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; font-size: 17px; line-height: 1.6; -webkit-font-smoothing: antialiased; }
  main { max-width: 880px; margin: 0 auto; padding: 96px 24px; }
  h1 { font-size: 28px; font-weight: 600; }
  p { color: #9a978f; max-width: 640px; }
</style>
</head>
<body>
<main>
  <h1>Pristine isn't available in your region.</h1>
  <p>Access from this location is restricted.</p>
</main>
</body>
</html>`;

export const config = {
  matcher: "/:path*",
};

export default function middleware(request: Request) {
  const country = request.headers.get("x-vercel-ip-country") || "";
  const region = request.headers.get("x-vercel-ip-country-region") || "";
  const blocked =
    BLOCKED_COUNTRIES.has(country) ||
    (country === "UA" && BLOCKED_UA_REGIONS.has(region));
  if (blocked) {
    return new Response(BLOCKED_PAGE, {
      status: 451,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
  return new Response(null, { headers: { "x-middleware-next": "1" } });
}
