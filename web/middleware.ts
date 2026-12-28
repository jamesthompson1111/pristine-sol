// OFAC geoblock — Vercel Edge Middleware.
// Blocks sanctioned jurisdictions using Vercel's IP geolocation headers.
// Everything else passes straight through. The blocked page is localized
// from the visitor's Accept-Language header (English fallback).

const BLOCKED_COUNTRIES = new Set(["CU", "IR", "KP", "SY", "RU", "BY"]);
// Ukraine subdivisions under Russian occupation (ISO codes as reported by
// x-vercel-ip-country-region): 43 Crimea, 40 Sevastopol, 14 Donetsk, 09 Luhansk.
const BLOCKED_UA_REGIONS = new Set(["43", "40", "14", "09"]);

const TEXTS = {
  "en": {
    "title": "Not available in your region — Pristine",
    "h": "Pristine isn't available in your region.",
    "p": "Access from this location is restricted."
  },
  "es": {
    "title": "No disponible en tu región — Pristine",
    "h": "Pristine no está disponible en tu región.",
    "p": "El acceso desde esta ubicación está restringido."
  },
  "pt": {
    "title": "Não disponível na sua região — Pristine",
    "h": "A Pristine não está disponível na sua região.",
    "p": "O acesso a partir deste local é restrito."
  },
  "fr": {
    "title": "Non disponible dans votre région — Pristine",
    "h": "Pristine n'est pas disponible dans votre région.",
    "p": "L'accès depuis cet endroit est restreint."
  },
  "de": {
    "title": "In deiner Region nicht verfügbar — Pristine",
    "h": "Pristine ist in deiner Region nicht verfügbar.",
    "p": "Der Zugriff von diesem Standort ist eingeschränkt."
  },
  "it": {
    "title": "Non disponibile nella tua regione — Pristine",
    "h": "Pristine non è disponibile nella tua regione.",
    "p": "L'accesso da questa località è limitato."
  },
  "nl": {
    "title": "Niet beschikbaar in jouw regio — Pristine",
    "h": "Pristine is niet beschikbaar in jouw regio.",
    "p": "Toegang vanaf deze locatie is beperkt."
  },
  "pl": {
    "title": "Niedostępne w Twoim regionie — Pristine",
    "h": "Pristine nie jest dostępne w Twoim regionie.",
    "p": "Dostęp z tej lokalizacji jest ograniczony."
  },
  "ru": {
    "title": "Недоступно в вашем регионе — Pristine",
    "h": "Pristine недоступен в вашем регионе.",
    "p": "Доступ из этого места ограничен."
  },
  "uk": {
    "title": "Недоступно у вашому регіоні — Pristine",
    "h": "Pristine недоступний у вашому регіоні.",
    "p": "Доступ із цього місця обмежено."
  },
  "tr": {
    "title": "Bölgenizde mevcut değil — Pristine",
    "h": "Pristine bölgenizde mevcut değil.",
    "p": "Bu konumdan erişim kısıtlıdır."
  },
  "ar": {
    "title": "غير متاح في منطقتك — Pristine",
    "h": "Pristine غير متاح في منطقتك.",
    "p": "الوصول من هذا الموقع مقيّد."
  },
  "fa": {
    "title": "در منطقه شما در دسترس نیست — Pristine",
    "h": "Pristine در منطقه شما در دسترس نیست.",
    "p": "دسترسی از این مکان محدود است."
  },
  "ur": {
    "title": "آپ کے علاقے میں دستیاب نہیں — Pristine",
    "h": "Pristine آپ کے علاقے میں دستیاب نہیں ہے۔",
    "p": "اس مقام سے رسائی محدود ہے۔"
  },
  "hi": {
    "title": "आपके क्षेत्र में उपलब्ध नहीं — Pristine",
    "h": "Pristine आपके क्षेत्र में उपलब्ध नहीं है।",
    "p": "इस स्थान से पहुंच प्रतिबंधित है।"
  },
  "bn": {
    "title": "আপনার অঞ্চলে উপলব্ধ নয় — Pristine",
    "h": "Pristine আপনার অঞ্চলে উপলব্ধ নয়।",
    "p": "এই অবস্থান থেকে অ্যাক্সেস সীমাবদ্ধ।"
  },
  "zh-CN": {
    "title": "在你所在的地区不可用 — Pristine",
    "h": "Pristine 在你所在的地区不可用。",
    "p": "来自此地点的访问受到限制。"
  },
  "zh-TW": {
    "title": "你的地區無法使用 — Pristine",
    "h": "Pristine 在你的地區無法使用。",
    "p": "此地點的存取受到限制。"
  },
  "ja": {
    "title": "あなたの地域では利用できません — Pristine",
    "h": "Pristine はあなたの地域では利用できません。",
    "p": "この場所からのアクセスは制限されています。"
  },
  "ko": {
    "title": "당신의 지역에서 이용할 수 없음 — Pristine",
    "h": "Pristine은 당신의 지역에서 이용할 수 없습니다.",
    "p": "이 위치에서의 접근은 제한됩니다."
  },
  "vi": {
    "title": "Không khả dụng ở khu vực của bạn — Pristine",
    "h": "Pristine không khả dụng ở khu vực của bạn.",
    "p": "Truy cập từ vị trí này bị hạn chế."
  },
  "th": {
    "title": "ไม่พร้อมให้บริการในภูมิภาคของคุณ — Pristine",
    "h": "Pristine ไม่พร้อมให้บริการในภูมิภาคของคุณ",
    "p": "การเข้าถึงจากสถานที่นี้ถูกจำกัด"
  },
  "id": {
    "title": "Tidak tersedia di wilayah Anda — Pristine",
    "h": "Pristine tidak tersedia di wilayah Anda.",
    "p": "Akses dari lokasi ini dibatasi."
  },
  "fil": {
    "title": "Hindi available sa iyong rehiyon — Pristine",
    "h": "Hindi available ang Pristine sa iyong rehiyon.",
    "p": "Pinaghihigpitan ang pag-access mula sa lokasyong ito."
  }
};

function pickLang(header) {
  if (!header) return "en";
  const tags = header.split(",").map((s) => s.split(";")[0].trim()).filter(Boolean);
  for (const tag of tags) {
    const lc = tag.toLowerCase();
    if (TEXTS[tag]) return tag;
    if (lc.startsWith("zh")) return /tw|hk|mo|hant/.test(lc) ? "zh-TW" : "zh-CN";
    const base = lc.split("-")[0];
    for (const code of Object.keys(TEXTS)) {
      if (code.toLowerCase() === base) return code;
    }
  }
  return "en";
}

function blockedPage(lang) {
  const tx = TEXTS[lang] || TEXTS.en;
  const dir = lang === "ar" || lang === "fa" || lang === "ur" ? "rtl" : "ltr";
  return `<!DOCTYPE html>
<html lang="${lang}" dir="${dir}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${tx.title}</title>
<style>
  body { margin: 0; background: #0a0a0b; color: #f2f0eb; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; font-size: 17px; line-height: 1.6; -webkit-font-smoothing: antialiased; }
  main { max-width: 880px; margin: 0 auto; padding: 96px 24px; }
  h1 { font-size: 28px; font-weight: 600; }
  p { color: #9a978f; max-width: 640px; }
</style>
</head>
<body>
<main>
  <h1>${tx.h}</h1>
  <p>${tx.p}</p>
</main>
</body>
</html>`;
}

export const config = {
  matcher: "/:path*",
};

export default function middleware(request) {
  const country = request.headers.get("x-vercel-ip-country") || "";
  const region = request.headers.get("x-vercel-ip-country-region") || "";
  const blocked =
    BLOCKED_COUNTRIES.has(country) ||
    (country === "UA" && BLOCKED_UA_REGIONS.has(region));
  if (blocked) {
    return new Response(blockedPage(pickLang(request.headers.get("accept-language"))), {
      status: 451,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
  return new Response(null, { headers: { "x-middleware-next": "1" } });
}
